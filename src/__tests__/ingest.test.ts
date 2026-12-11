import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AiClient, type JsonCompletionOptions } from "../ai-client.js";
import { loadConfig } from "../config.js";
import { startHttpServer } from "../mcp-server.js";
import { MemoryStore } from "../store.js";

class MockAiClient extends AiClient {
  public calls: JsonCompletionOptions[] = [];

  constructor(
    cfg: ReturnType<typeof loadConfig>,
    private readonly handler: (opts: JsonCompletionOptions) => Promise<unknown>
  ) {
    super(cfg);
  }

  override get hasLlm(): boolean {
    return true;
  }

  override get hasEmbedding(): boolean {
    return false;
  }

  override async completeJson<T>(opts: JsonCompletionOptions): Promise<T> {
    this.calls.push(opts);
    return (await this.handler(opts)) as T;
  }
}

async function withTestServer(
  options: {
    authToken?: string;
    handler?: (opts: JsonCompletionOptions) => Promise<unknown>;
  },
  fn: (ctx: {
    baseUrl: string;
    cfg: ReturnType<typeof loadConfig>;
    store: MemoryStore;
    ai: MockAiClient;
  }) => Promise<void>
): Promise<void> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmem-ingest-test-"));
  const cfg = loadConfig(tmp);
  cfg.dataDir = path.join(tmp, "data");
  cfg.stateDir = path.join(tmp, "state");
  cfg.promptsDir = path.resolve(process.cwd(), "prompts");
  cfg.host = "127.0.0.1";
  cfg.port = 0;
  cfg.authToken = options.authToken ?? "";

  const ai = new MockAiClient(
    cfg,
    options.handler ?? (async () => ({ skip: true, reason: "default" }))
  );
  const store = new MemoryStore(cfg, ai);
  const server = await startHttpServer(cfg, store, ai);

  try {
    const addr = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    await fn({ baseUrl, cfg, store, ai });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test("POST /api/ingest-transcript enforces Bearer auth and payload validation", async () => {
  await withTestServer({ authToken: "test-secret" }, async ({ baseUrl, ai }) => {
    const unauth = await fetch(`${baseUrl}/api/ingest-transcript`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        machine: "desktop-host-a",
        source: "codex",
        sessionId: "s1",
        transcript: "[USER]\nhello",
      }),
    });
    assert.equal(unauth.status, 401);

    const wrongToken = await fetch(`${baseUrl}/api/ingest-transcript`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer wrong",
      },
      body: JSON.stringify({
        machine: "desktop-host-a",
        source: "codex",
        sessionId: "s1",
        transcript: "[USER]\nhello",
      }),
    });
    assert.equal(wrongToken.status, 401);

    const badJson = await fetch(`${baseUrl}/api/ingest-transcript`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer test-secret",
      },
      body: "{not-json",
    });
    assert.equal(badJson.status, 400);

    const missingFields = await fetch(`${baseUrl}/api/ingest-transcript`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer test-secret",
      },
      body: JSON.stringify({ machine: "desktop-host-a" }),
    });
    assert.equal(missingFields.status, 400);

    const badDate = await fetch(`${baseUrl}/api/ingest-transcript`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer test-secret",
      },
      body: JSON.stringify({
        machine: "desktop-host-a",
        source: "codex",
        sessionId: "s1",
        date: "2026/11/24",
        transcript: "[USER]\nhello",
      }),
    });
    assert.equal(badDate.status, 400);
    assert.equal(ai.calls.length, 0);
  });
});

test("POST /api/ingest-transcript handles skip markers and dryRun accurately", async () => {
  await withTestServer(
    {
      handler: async () => ({ skip: true, reason: "llm-called" }),
    },
    async ({ baseUrl, ai, cfg }) => {
      // First user turn contains #skip -> skipped without calling LLM
      const skipRes = await fetch(`${baseUrl}/api/ingest-transcript`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          machine: "desktop-host-a",
          source: "codex",
          sessionId: "s-skip",
          transcript: "[USER]\n#skip 临时排查\n\n[ASSISTANT]\n好的",
        }),
      });
      assert.equal(skipRes.status, 200);
      assert.deepEqual(await skipRes.json(), {
        ok: true,
        written: false,
        skipped: true,
        reason: "skip-marker",
      });
      assert.equal(ai.calls.length, 0);

      // Assistant mentions #skip -> must still call LLM (no false positive)
      const assistantMentionRes = await fetch(
        `${baseUrl}/api/ingest-transcript`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            machine: "desktop-host-a",
            source: "codex",
            sessionId: "s-assistant-skip",
            transcript:
              "[USER]\n解释一下机制\n\n[ASSISTANT]\n可以用 #skip 跳过",
          }),
        }
      );
      assert.equal(assistantMentionRes.status, 200);
      assert.deepEqual(await assistantMentionRes.json(), {
        ok: true,
        written: false,
        skipped: true,
        reason: "llm-called",
      });
      assert.equal(ai.calls.length, 1);

      // dryRun -> skipped without calling LLM or writing files
      const dryRes = await fetch(`${baseUrl}/api/ingest-transcript`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          machine: "desktop-host-a",
          source: "codex",
          sessionId: "s-dry",
          date: "2026-11-24",
          transcript: "[USER]\n需要总结的测试对话\n\n[ASSISTANT]\n已确认方案",
          dryRun: true,
        }),
      });
      assert.equal(dryRes.status, 200);
      assert.deepEqual(await dryRes.json(), {
        ok: true,
        written: false,
        skipped: true,
        reason: "dry-run",
      });
      assert.equal(ai.calls.length, 1);
      assert.equal(fs.existsSync(path.join(cfg.dataDir, "daily")), false);

      // Later user turn starting with #drop -> skipped without calling LLM
      const lateDropRes = await fetch(`${baseUrl}/api/ingest-transcript`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          machine: "desktop-host-a",
          source: "codex",
          sessionId: "s-late-drop",
          transcript:
            "[USER]\n试探性讨论一下方案\n\n[ASSISTANT]\n可以试试 A 或 B\n\n[USER]\n  #drop 没啥产出，算了",
        }),
      });
      assert.equal(lateDropRes.status, 200);
      assert.deepEqual(await lateDropRes.json(), {
        ok: true,
        written: false,
        skipped: true,
        reason: "skip-marker",
      });
      assert.equal(ai.calls.length, 1);

      // Mid-sentence #drop or #dropdown -> must still call LLM (no false positive)
      const midSentenceRes = await fetch(`${baseUrl}/api/ingest-transcript`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          machine: "desktop-host-a",
          source: "codex",
          sessionId: "s-mid-drop",
          transcript:
            "[USER]\n怎么设计 #drop 规则以及 #dropdown 组件\n\n[ASSISTANT]\n建议只在行首匹配",
        }),
      });
      assert.equal(midSentenceRes.status, 200);
      assert.deepEqual(await midSentenceRes.json(), {
        ok: true,
        written: false,
        skipped: true,
        reason: "llm-called",
      });
      assert.equal(ai.calls.length, 2);
    }
  );
});

test("POST /api/ingest-transcript retracts exclusive single-session daily note on mid-conversation #drop but preserves merged multi-session notes", async () => {
  await withTestServer(
    {
      handler: async (opts) => {
        if (opts.userPrompt.includes("先写一篇草稿")) {
          return {
            skip: false,
            slug: "retract-target",
            name: "待撤回草稿",
            description: "单会话临时草稿",
            tags: ["draft"],
            body: "RetractTokenAlpha 单会话初始草稿内容。",
          };
        }
        return {
          skip: false,
          slug: "shared-note",
          name: "双会话共享笔记",
          description: "两个会话合并后的笔记",
          tags: ["shared"],
          body: "SharedTokenBeta 多会话合并正文。",
        };
      },
    },
    async ({ baseUrl, cfg, store }) => {
      // 1. Write exclusive note for s-retract
      const createRes = await fetch(`${baseUrl}/api/ingest-transcript`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          machine: "desktop-host-a",
          source: "codex",
          sessionId: "s-retract",
          date: "2026-11-26",
          transcript: "[USER]\n先写一篇草稿\n\n[ASSISTANT]\n好",
        }),
      });
      assert.equal(createRes.status, 200);
      const createdJson = (await createRes.json()) as { path: string };
      assert.equal(createdJson.path, "daily/2026-11-26/retract-target.md");
      assert.ok(
        fs.existsSync(
          path.join(cfg.dataDir, "daily/2026-11-26/retract-target.md")
        )
      );

      // 2. Subsequent #drop from s-retract retracts the exclusive note and removes it from search index
      const dropRes = await fetch(`${baseUrl}/api/ingest-transcript`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          machine: "desktop-host-a",
          source: "codex",
          sessionId: "s-retract",
          date: "2026-11-26",
          transcript: "[USER]\n#drop 这次作废\n\n[ASSISTANT]\n好的",
        }),
      });
      assert.equal(dropRes.status, 200);
      assert.deepEqual(await dropRes.json(), {
        ok: true,
        written: false,
        skipped: true,
        reason: "skip-marker",
        retractedPath: "daily/2026-11-26/retract-target.md",
      });
      assert.equal(
        fs.existsSync(
          path.join(cfg.dataDir, "daily/2026-11-26/retract-target.md")
        ),
        false
      );
      const afterRetractHits = await store.search("RetractTokenAlpha", {
        scope: "daily",
      });
      assert.equal(afterRetractHits.length, 0);

      // 3. Shared note merged across s-a and s-b must NOT be deleted when s-a later sends #drop
      const sharedPath = await store.writeDailyNote({
        slug: "shared-note",
        name: "双会话共享笔记",
        description: "包含 s-a 与 s-b",
        tags: ["shared"],
        body: "SharedTokenBeta 多会话合并正文。",
        date: "2026-11-26",
        source: "remote:desktop-host-a:codex",
        extraFrontmatter: {
          session_id: "s-a, s-b",
        },
      });
      assert.equal(sharedPath, "daily/2026-11-26/shared-note.md");

      const sharedDropRes = await fetch(`${baseUrl}/api/ingest-transcript`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          machine: "desktop-host-a",
          source: "codex",
          sessionId: "s-a",
          date: "2026-11-26",
          transcript: "[USER]\n#drop 不再继续\n\n[ASSISTANT]\n好的",
        }),
      });
      assert.equal(sharedDropRes.status, 200);
      assert.deepEqual(await sharedDropRes.json(), {
        ok: true,
        written: false,
        skipped: true,
        reason: "skip-marker",
      });
      assert.ok(
        fs.existsSync(path.join(cfg.dataDir, "daily/2026-11-26/shared-note.md"))
      );
    }
  );
});

test("POST /api/ingest-transcript redacts secrets, writes daily note, and indexes for search", async () => {
  await withTestServer(
    {
      handler: async () => ({
        skip: false,
        slug: "desktop-sync-test",
        name: "台式机接入测试",
        description: "测试远程对话入库",
        tags: ["personal-memory"],
        body: "台式机 desktop-host-a 接入验证成功。",
      }),
    },
    async ({ baseUrl, ai, cfg, store }) => {
      const res = await fetch(`${baseUrl}/api/ingest-transcript`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          machine: "desktop-host-a",
          source: "codex",
          sessionId: "sess-001",
          date: "2026-11-24",
          title: "接入测试",
          transcript:
            "[USER]\n请帮我验证密钥 AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz1234 是否已打码\n\n[ASSISTANT]\n收到",
        }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.deepEqual(body, {
        ok: true,
        written: true,
        path: "daily/2026-11-24/desktop-sync-test.md",
        skipped: false,
      });

      assert.equal(ai.calls.length, 1);
      assert.ok(ai.calls[0].userPrompt.includes("[REDACTED]"));
      assert.ok(!ai.calls[0].userPrompt.includes("AIzaSy"));

      const savedAbs = path.join(
        cfg.dataDir,
        "daily/2026-11-24/desktop-sync-test.md"
      );
      assert.ok(fs.existsSync(savedAbs));
      const raw = fs.readFileSync(savedAbs, "utf8");
      assert.ok(raw.includes("source: remote:desktop-host-a:codex"));
      assert.ok(raw.includes("machine: desktop-host-a"));
      assert.ok(raw.includes("session_id: sess-001"));

      const hits = await store.search("desktop-host-a", { scope: "daily" });
      assert.ok(hits.length >= 1);
      assert.equal(hits[0].path, "daily/2026-11-24/desktop-sync-test.md");
    }
  );
});

test("POST /api/ingest-transcript handles LLM skip without writing files", async () => {
  await withTestServer(
    {
      handler: async () => ({ skip: true, reason: "纯寒暄" }),
    },
    async ({ baseUrl, cfg }) => {
      const res = await fetch(`${baseUrl}/api/ingest-transcript`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          machine: "desktop-host-a",
          source: "antigravity",
          sessionId: "sess-skip-llm",
          date: "2026-11-24",
          transcript: "[USER]\n你好\n\n[ASSISTANT]\n你好",
        }),
      });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), {
        ok: true,
        written: false,
        skipped: true,
        reason: "纯寒暄",
      });
      assert.equal(fs.existsSync(path.join(cfg.dataDir, "daily")), false);
    }
  );
});

test("POST /api/ingest-transcript serializes concurrent calls and recovers stale lockfiles", async () => {
  let inFlight = 0;
  let maxInFlight = 0;

  await withTestServer(
    {
      handler: async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 80));
        inFlight--;
        return { skip: true, reason: "ok" };
      },
    },
    async ({ baseUrl, cfg }) => {
      // 1. Concurrent calls must execute strictly one at a time
      const payload = (sid: string) =>
        JSON.stringify({
          machine: "desktop-host-a",
          source: "codex",
          sessionId: sid,
          transcript: `[USER]\n请求 ${sid}\n\n[ASSISTANT]\n收到`,
        });

      const [res1, res2] = await Promise.all([
        fetch(`${baseUrl}/api/ingest-transcript`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: payload("concurrent-1"),
        }),
        fetch(`${baseUrl}/api/ingest-transcript`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: payload("concurrent-2"),
        }),
      ]);
      assert.equal(res1.status, 200);
      assert.equal(res2.status, 200);
      assert.equal(maxInFlight, 1);

      // 2. Stale lockfile from a dead PID must be reclaimed automatically
      fs.mkdirSync(cfg.stateDir, { recursive: true });
      const lockPath = path.join(cfg.stateDir, "ingest.lock");
      fs.writeFileSync(
        lockPath,
        JSON.stringify({
          pid: 999999,
          owner: "dead-proc",
          token: "dead-token",
          createdAt: Date.now(),
        }),
        "utf8"
      );

      const staleRes = await fetch(`${baseUrl}/api/ingest-transcript`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload("after-stale-lock"),
      });
      assert.equal(staleRes.status, 200);
      assert.equal(fs.existsSync(lockPath), false);
    }
  );
});

test("GET /api/tree exposes updatedAt/updatedAtMs and POST /api/note refreshes updated_at only on change", async () => {
  await withTestServer({}, async ({ baseUrl, cfg, store }) => {
    // Seed a historical file without updated_at and a file with an explicit older updated_at
    const legacyDir = path.join(cfg.dataDir, "daily", "2026-11-18");
    const digestDir = path.join(cfg.dataDir, "digest", "personal");
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.mkdirSync(digestDir, { recursive: true });

    const legacyAbs = path.join(legacyDir, "old-note.md");
    const legacyRaw =
      "---\nname: 历史无时间戳\ndescription: 应该回退到 mtimeMs\nmemory_tags:\n  - hist\n---\n\n旧内容\n";
    fs.writeFileSync(legacyAbs, legacyRaw, "utf8");
    const legacyMtime = new Date("2026-11-18T11:30:00+08:00");
    fs.utimesSync(legacyAbs, legacyMtime, legacyMtime);

    const explicitIso = "2025-06-01T09:00:00+08:00";
    const digestAbs = path.join(digestDir, "sample.md");
    const digestRaw = [
      "---",
      "name: 示例摘要",
      "description: 保留扩展字段",
      "kind: note",
      "memory_tags:",
      "  - sample",
      "source_conversation: '[[session/dialog/s1.jsonl]]'",
      "session_id: s1",
      `updated_at: ${explicitIso}`,
      "---",
      "",
      "原始内容",
      "",
    ].join("\n");
    fs.writeFileSync(digestAbs, digestRaw, "utf8");
    const newerMtime = new Date("2026-11-24T23:00:00+08:00");
    fs.utimesSync(digestAbs, newerMtime, newerMtime);

    await store.reindex({ withEmbeddings: false });

    const treeRes = await fetch(`${baseUrl}/api/tree`);
    assert.equal(treeRes.status, 200);
    const treeJson = (await treeRes.json()) as {
      notes: Array<{
        path: string;
        updatedAt: string;
        updatedAtMs: number;
      }>;
    };

    const legacyEntry = treeJson.notes.find(
      (n) => n.path === "daily/2026-11-18/old-note.md"
    );
    const digestEntry = treeJson.notes.find(
      (n) => n.path === "digest/personal/sample.md"
    );
    assert.ok(legacyEntry);
    assert.ok(digestEntry);
    assert.equal(Math.trunc(legacyEntry.updatedAtMs), legacyMtime.getTime());
    assert.equal(digestEntry.updatedAt, explicitIso);
    assert.equal(digestEntry.updatedAtMs, Date.parse(explicitIso));
    // Reindex must leave historical files untouched on disk
    assert.equal(fs.readFileSync(legacyAbs, "utf8"), legacyRaw);

    // Unchanged save via POST /api/note must not alter updated_at
    const noopRes = await fetch(`${baseUrl}/api/note`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        path: "digest/personal/sample.md",
        raw: digestRaw,
      }),
    });
    assert.equal(noopRes.status, 200);
    const noopJson = (await noopRes.json()) as {
      note: { updatedAt: string; raw: string };
    };
    assert.equal(noopJson.note.updatedAt, explicitIso);

    // Changed save via POST /api/note must refresh updated_at and keep extraFrontmatter
    const changedRes = await fetch(`${baseUrl}/api/note`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        path: "digest/personal/sample.md",
        raw: digestRaw.replace("原始内容", "修改后内容"),
      }),
    });
    assert.equal(changedRes.status, 200);
    const changedJson = (await changedRes.json()) as {
      note: { updatedAt: string; raw: string; body: string };
    };
    assert.notEqual(changedJson.note.updatedAt, explicitIso);
    assert.match(
      changedJson.note.updatedAt,
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/
    );
    assert.ok(changedJson.note.raw.includes("source_conversation:"));
    assert.ok(changedJson.note.raw.includes("session_id: s1"));
    assert.equal(changedJson.note.body, "修改后内容");
  });
});

async function callMcp(
  baseUrl: string,
  payload: Record<string, unknown>,
  sessionId?: string
): Promise<{ sessionId?: string; bodyText: string }> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (sessionId) headers["mcp-session-id"] = sessionId;

  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
  assert.equal(res.status, 200);
  const bodyText = await res.text();
  return {
    sessionId: res.headers.get("mcp-session-id") ?? sessionId,
    bodyText,
  };
}

function parseMcpJsonRpc(bodyText: string): {
  result?: { content?: Array<{ text: string }>; isError?: boolean };
  error?: { message?: string };
} {
  const trimmed = bodyText.trim();
  if (trimmed.startsWith("{")) {
    return JSON.parse(trimmed);
  }
  const dataLines = trimmed
    .split(/\r?\n/)
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).trim())
    .filter(Boolean);
  return JSON.parse(dataLines[dataLines.length - 1]);
}

test("HTTP API and MCP endpoints enforce active-only index/search while keeping archive readable", async () => {
  await withTestServer({}, async ({ baseUrl, store }) => {
    await store.upsertDigestNote({
      relPath: "digest/projects/active-proj.md",
      name: "活跃项目",
      description: "正常索引",
      project: "TestProj",
      body: "ActiveTokenAlpha 项目正文。",
    });
    await store.upsertDigestNote({
      relPath: "digest/archive/retired-reme.md",
      name: "退役归档",
      description: "已停用",
      body: "ArchivedTokenBeta 历史归档正文。",
    });

    // /api/tree includes archive
    const treeRes = await fetch(`${baseUrl}/api/tree`);
    assert.equal(treeRes.status, 200);
    const treeJson = (await treeRes.json()) as {
      notes: Array<{ path: string; category: string; project: string }>;
    };
    const activeProjEntry = treeJson.notes.find(
      (n) => n.path === "digest/projects/active-proj.md"
    );
    assert.ok(activeProjEntry);
    assert.equal(activeProjEntry.project, "TestProj");
    assert.ok(treeJson.notes.some((n) => n.path === "digest/archive/retired-reme.md"));

    // /api/note reads archive
    const noteRes = await fetch(
      `${baseUrl}/api/note?path=${encodeURIComponent("digest/archive/retired-reme.md")}`
    );
    assert.equal(noteRes.status, 200);
    const noteJson = (await noteRes.json()) as { note: { body: string } };
    assert.ok(noteJson.note.body.includes("ArchivedTokenBeta"));

    // /api/search excludes archive
    const searchRes = await fetch(
      `${baseUrl}/api/search?q=ArchivedTokenBeta&scope=all`
    );
    assert.equal(searchRes.status, 200);
    const searchJson = (await searchRes.json()) as { hits: Array<{ path: string }> };
    assert.equal(searchJson.hits.length, 0);

    // MCP initialize + memory_index + memory_read + memory_update_digest
    const init = await callMcp(baseUrl, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      },
    });
    assert.ok(init.sessionId);

    const idxRes = await callMcp(
      baseUrl,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "memory_index", arguments: {} },
      },
      init.sessionId
    );
    const idxRpc = parseMcpJsonRpc(idxRes.bodyText);
    const idxText = idxRpc.result?.content?.[0]?.text ?? "";
    assert.ok(idxText.includes("[digest/projects/active-proj.md] (TestProj)"));
    assert.ok(!idxText.includes("digest/archive/retired-reme.md"));

    const readRes = await callMcp(
      baseUrl,
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "memory_read",
          arguments: { path: "digest/archive/retired-reme.md" },
        },
      },
      init.sessionId
    );
    const readRpc = parseMcpJsonRpc(readRes.bodyText);
    assert.ok((readRpc.result?.content?.[0]?.text ?? "").includes("ArchivedTokenBeta"));

    const badUpdateRes = await callMcp(
      baseUrl,
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "memory_update_digest",
          arguments: {
            path: "digest/procedure/legacy.md",
            name: "legacy",
            description: "legacy",
            body: "legacy",
          },
        },
      },
      init.sessionId
    );
    const badUpdateRpc = parseMcpJsonRpc(badUpdateRes.bodyText);
    assert.ok(badUpdateRpc.error || badUpdateRpc.result?.isError);

    const goodUpdateRes = await callMcp(
      baseUrl,
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "memory_update_digest",
          arguments: {
            path: "digest/reference/new-ref.md",
            name: "外部参考",
            description: "新建参考",
            body: "参考内容",
          },
        },
      },
      init.sessionId
    );
    const goodUpdateRpc = parseMcpJsonRpc(goodUpdateRes.bodyText);
    assert.ok(
      (goodUpdateRpc.result?.content?.[0]?.text ?? "").includes(
        "digest/reference/new-ref.md"
      )
    );
  });
});
