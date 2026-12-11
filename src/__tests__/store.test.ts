import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  buildTurnBatches,
  DEFAULT_MAX_TRANSCRIPT_CHARS,
  DEFAULT_MAX_TURN_CHARS,
  formatTurnForCollector,
  hasSkipMarkerInTurns,
  ingestTranscript,
  parseAntigravityTranscript,
  parseCodexRollout,
  redactSecrets,
  runCollectorOnce,
  startsWithSkipMarker,
} from "../collector.js";
import { AiClient, type JsonCompletionOptions } from "../ai-client.js";
import { loadConfig } from "../config.js";
import {
  ensureSourcesPreserved,
  extractDailyLinks,
  runConsolidator,
} from "../consolidator.js";
import {
  formatLocalDate,
  formatLocalIsoTimestamp,
  parseMarkdownFile,
  parseUpdatedAt,
  serializeMarkdownNote,
  shiftCalendarDate,
  tokenizeForFts,
} from "../markdown.js";
import { appendChangelog } from "../notifier.js";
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

test("tokenizeForFts splits Chinese bigrams and ASCII identifiers", () => {
  const tokens = tokenizeForFts("用户画像 FE_FW_Observatory 观星台");
  assert.ok(tokens.includes("用户"));
  assert.ok(tokens.includes("画像"));
  assert.ok(tokens.includes("fe_fw_observatory"));
  assert.ok(tokens.includes("观星"));
});

test("MemoryStore supports tiered digest-first search and snippet capping", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmem-test-"));
  const cfg = loadConfig(tmp);
  cfg.dataDir = path.join(tmp, "data");
  cfg.stateDir = path.join(tmp, "state");
  cfg.search.maxSnippetChars = 120;

  const store = new MemoryStore(cfg);
  try {
    await store.upsertDigestNote({
      relPath: "digest/personal/profile.md",
      name: "用户核心画像",
      description: "北京英语教师，使用 Windows 与 Alienware。",
      kind: "profile",
      tags: ["用户画像", "英语教学"],
      body: "常驻北京，承担 B2 课程教研，熟悉 InDesign 与 Trilium。",
    });

    await store.writeDailyNote({
      slug: "long-noise",
      name: "很长的日常记录",
      description: "包含很多次用户二字的长日志",
      tags: ["test"],
      body: "用户 ".repeat(200) + "这是一段超长的日常流水账，不应盖过顶层画像。",
      date: "2026-11-24",
    });

    const digestIdx = store.getDigestIndex();
    assert.equal(digestIdx.length, 1);
    assert.equal(digestIdx[0].path, "digest/personal/profile.md");

    const hits = await store.search("用户画像", { scope: "digest", limit: 2 });
    assert.ok(hits.length >= 1);
    assert.equal(hits[0].path, "digest/personal/profile.md");
    assert.ok(hits[0].snippet.length <= 130);

    // Path traversal protection
    assert.throws(() => store.readNote("../secret.md"));
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Collector parsers and secret redaction work cleanly", () => {
  const agy = parseAntigravityTranscript(
    JSON.stringify({
      type: "USER_INPUT",
      content: "<USER_REQUEST>\n测试 Antigravity 提取\n</USER_REQUEST>",
    }) +
      "\n" +
      JSON.stringify({ type: "PLANNER_RESPONSE", content: "已收到" })
  );
  assert.equal(agy.length, 2);
  assert.equal(agy[0].text, "测试 Antigravity 提取");

  const codex = parseCodexRollout(
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Codex 测试消息" }],
      },
    })
  );
  assert.equal(codex.length, 1);
  assert.equal(codex[0].text, "Codex 测试消息");

  const redacted = redactSecrets("my key is AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz1234");
  assert.ok(!redacted.includes("AIzaSy"));
  assert.ok(redacted.includes("[REDACTED]"));
});

test("MemoryStore lists daily notes by date and validates targeted relPath writes", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmem-daily-test-"));
  const cfg = loadConfig(tmp);
  cfg.dataDir = path.join(tmp, "data");
  cfg.stateDir = path.join(tmp, "state");

  const store = new MemoryStore(cfg);
  try {
    const written = await store.writeDailyNote({
      slug: "topic-a",
      name: "初始标题",
      description: "初始摘要",
      tags: ["tag1"],
      body: "初始正文",
      date: "2026-11-24",
      source: "collector:antigravity",
    });
    assert.equal(written, "daily/2026-11-24/topic-a.md");

    const updated = await store.writeDailyNote({
      relPath: written,
      slug: "ignored-slug",
      name: "更新标题",
      description: "更新摘要",
      tags: ["tag1", "tag2"],
      body: "合并后正文",
      date: "2026-11-24",
      source: "collector:antigravity",
    });
    assert.equal(updated, "daily/2026-11-24/topic-a.md");

    const notes = store.listDailyNotesByDate("2026-11-24");
    assert.equal(notes.length, 1);
    assert.equal(notes[0].name, "更新标题");
    assert.equal(notes[0].body, "合并后正文");
    assert.equal(notes[0].source, "collector:antigravity");

    await assert.rejects(() =>
      store.writeDailyNote({
        relPath: "digest/personal/bad.md",
        slug: "bad",
        name: "bad",
        description: "bad",
        body: "bad",
      })
    );
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("runCollectorOnce merges follow-up turns from the same session into its existing daily note", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmem-same-sess-"));
  const agyDir = path.join(tmp, "agy");
  const sessionDir = path.join(agyDir, "sess-1", ".system_generated", "logs");
  fs.mkdirSync(sessionDir, { recursive: true });
  const transcriptPath = path.join(sessionDir, "transcript.jsonl");

  const cfg = loadConfig(tmp);
  cfg.dataDir = path.join(tmp, "data");
  cfg.stateDir = path.join(tmp, "state");
  cfg.promptsDir = path.resolve(process.cwd(), "prompts");
  cfg.collector.idleMinutes = 5;
  cfg.collector.sources.antigravity = { enabled: true, dir: agyDir };
  cfg.collector.sources.codex = { enabled: false, dir: path.join(tmp, "codex") };
  cfg.collector.sources.dsh = { enabled: false, dir: path.join(tmp, "dsh") };

  let callIdx = 0;
  const ai = new MockAiClient(cfg, async () => {
    callIdx++;
    if (callIdx === 1) {
      return {
        skip: false,
        merge_into: null,
        slug: "quota-check",
        name: "额度刷新尝试",
        description: "记录几种刷新额度的方法",
        tags: ["antigravity"],
        body: "尝试使用 /usage 刷新额度。",
      };
    }
    return {
      skip: false,
      merge_into: `daily/${expectedDate}/quota-check.md`,
      slug: "quota-check-v2",
      name: "额度刷新排查结论",
      description: "测试后确认常规刷新方法无效，准备观望后续更新",
      tags: ["antigravity", "排障"],
      body: "已测试 /usage 等方法均未解决显示滞后，暂不继续折腾。",
    };
  });

  const t1Ms = Date.now() - 20 * 60_000;
  const t2Ms = Date.now() - 10 * 60_000;
  const expectedDate = formatLocalDate(new Date(t2Ms));

  const store = new MemoryStore(cfg, ai);
  try {
    const turn1 =
      JSON.stringify({
        type: "USER_INPUT",
        created_at: new Date(t1Ms).toISOString(),
        content: "<USER_REQUEST>\n额度显示滞后怎么办\n</USER_REQUEST>",
      }) +
      "\n" +
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        created_at: new Date(t1Ms).toISOString(),
        content: "可以试试 /usage 强制刷新。",
      });
    fs.writeFileSync(transcriptPath, turn1 + "\n", "utf8");
    fs.utimesSync(transcriptPath, new Date(t1Ms), new Date(t1Ms));

    const res1 = await runCollectorOnce(cfg, store, ai);
    assert.deepEqual(res1.extractedNotes, [`daily/${expectedDate}/quota-check.md`]);

    const turn2 =
      JSON.stringify({
        type: "USER_INPUT",
        created_at: new Date(t2Ms).toISOString(),
        content: "<USER_REQUEST>\n试了没用，先观望吧\n</USER_REQUEST>",
      }) +
      "\n" +
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        created_at: new Date(t2Ms).toISOString(),
        content: "好的，那先观望官方更新。",
      });
    fs.appendFileSync(transcriptPath, turn2 + "\n", "utf8");
    fs.utimesSync(transcriptPath, new Date(t2Ms), new Date(t2Ms));

    const res2 = await runCollectorOnce(cfg, store, ai);
    assert.deepEqual(res2.extractedNotes, [`daily/${expectedDate}/quota-check.md`]);
    assert.equal(ai.calls.length, 2);
    assert.ok(ai.calls[1].userPrompt.includes("本会话今日已生成的笔记"));
    assert.ok(ai.calls[1].userPrompt.includes("尝试使用 /usage 刷新额度。"));
    assert.ok(ai.calls[1].userPrompt.includes("本会话前情提要"));
    assert.ok(ai.calls[1].userPrompt.includes("额度显示滞后怎么办"));

    const dayNotes = store.listDailyNotesByDate(expectedDate);
    assert.equal(dayNotes.length, 1);
    assert.equal(dayNotes[0].name, "额度刷新排查结论");
    assert.equal(
      dayNotes[0].body,
      "已测试 /usage 等方法均未解决显示滞后，暂不继续折腾。"
    );
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("runCollectorOnce merges same-topic notes across sessions and falls back on invalid merge_into", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmem-topic-merge-"));
  const agyDir = path.join(tmp, "agy");
  const codexDir = path.join(tmp, "codex");
  fs.mkdirSync(path.join(agyDir, "s1", ".system_generated", "logs"), {
    recursive: true,
  });
  fs.mkdirSync(codexDir, { recursive: true });

  const agyTranscript = path.join(
    agyDir,
    "s1",
    ".system_generated",
    "logs",
    "transcript.jsonl"
  );
  const codexRollout = path.join(codexDir, "rollout-1.jsonl");
  const codexOther = path.join(codexDir, "rollout-2.jsonl");

  const cfg = loadConfig(tmp);
  cfg.dataDir = path.join(tmp, "data");
  cfg.stateDir = path.join(tmp, "state");
  cfg.promptsDir = path.resolve(process.cwd(), "prompts");
  cfg.collector.idleMinutes = 5;
  cfg.collector.sources.antigravity = { enabled: true, dir: agyDir };
  cfg.collector.sources.codex = { enabled: true, dir: codexDir };
  cfg.collector.sources.dsh = { enabled: false, dir: path.join(tmp, "dsh") };

  const fixedMs = Date.now() - 15 * 60_000;
  const expectedDate = formatLocalDate(new Date(fixedMs));

  const ai = new MockAiClient(cfg, async (opts) => {
    if (opts.userPrompt.includes("来源工具：antigravity")) {
      return {
        skip: false,
        merge_into: null,
        slug: "mcp-setup",
        name: "MCP 配置记录",
        description: "初始化 personal-memory MCP 服务",
        tags: ["mcp"],
        body: "完成了 Antigravity 的 MCP 接入。",
      };
    }
    if (opts.userPrompt.includes("补充 Codex 端配置")) {
      assert.ok(opts.userPrompt.includes("今日已有其他笔记"));
      assert.ok(opts.userPrompt.includes(`daily/${expectedDate}/mcp-setup.md`));
      return {
        skip: false,
        merge_into: `daily/${expectedDate}/mcp-setup.md`,
        slug: "codex-mcp",
        name: "MCP 多端配置记录",
        description: "汇总 Antigravity 与 Codex 的 MCP 接入配置",
        tags: ["mcp", "codex"],
        body: "完成了 Antigravity 与 Codex 两端的 MCP 接入。",
      };
    }
    return {
      skip: false,
      merge_into: `daily/${expectedDate}/non-existent.md`,
      slug: "fallback-note",
      name: "独立主题",
      description: "测试无效 merge_into 回退新建",
      tags: ["codex"],
      body: "验证无效目标路径时按 slug 新建文件。",
    };
  });

  const store = new MemoryStore(cfg, ai);
  try {
    fs.writeFileSync(
      agyTranscript,
      JSON.stringify({
        type: "USER_INPUT",
        created_at: new Date(fixedMs).toISOString(),
        content: "<USER_REQUEST>\n配置 Antigravity MCP\n</USER_REQUEST>",
      }) +
        "\n" +
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: new Date(fixedMs).toISOString(),
          content: "已完成接入。",
        }) +
        "\n",
      "utf8"
    );
    fs.utimesSync(agyTranscript, new Date(fixedMs), new Date(fixedMs));

    fs.writeFileSync(
      codexRollout,
      JSON.stringify({
        type: "response_item",
        timestamp: new Date(fixedMs).toISOString(),
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "补充 Codex 端配置" }],
        },
      }) +
        "\n" +
        JSON.stringify({
          type: "response_item",
          timestamp: new Date(fixedMs).toISOString(),
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "已合并两端的配置。" }],
          },
        }) +
        "\n",
      "utf8"
    );
    fs.utimesSync(codexRollout, new Date(fixedMs), new Date(fixedMs));

    fs.writeFileSync(
      codexOther,
      JSON.stringify({
        type: "response_item",
        timestamp: new Date(fixedMs).toISOString(),
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "另一个独立任务" }],
        },
      }) +
        "\n" +
        JSON.stringify({
          type: "response_item",
          timestamp: new Date(fixedMs).toISOString(),
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "已记录独立任务。" }],
          },
        }) +
        "\n",
      "utf8"
    );
    fs.utimesSync(codexOther, new Date(fixedMs), new Date(fixedMs));

    const summary = await runCollectorOnce(cfg, store, ai);
    assert.equal(summary.extractedNotes.length, 3);

    const dayNotes = store.listDailyNotesByDate(expectedDate);
    assert.equal(dayNotes.length, 2);

    const merged = dayNotes.find(
      (n) => n.relPath === `daily/${expectedDate}/mcp-setup.md`
    );
    assert.ok(merged);
    assert.equal(merged.source, "collector:antigravity, collector:codex");
    assert.equal(merged.body, "完成了 Antigravity 与 Codex 两端的 MCP 接入。");

    const fallback = dayNotes.find(
      (n) => n.relPath === `daily/${expectedDate}/fallback-note.md`
    );
    assert.ok(fallback);
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("parseUpdatedAt and parseMarkdownFile prioritize valid updated_at over newer mtimeMs and fall back when invalid", () => {
  const formatted = formatLocalIsoTimestamp(new Date("2026-11-25T00:05:00+08:00"));
  assert.match(
    formatted,
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/
  );
  assert.equal(parseUpdatedAt("not-a-date"), undefined);
  assert.equal(parseUpdatedAt("2026-02-31T00:00:00+08:00"), undefined);
  assert.equal(parseUpdatedAt("2026-11-25T25:00:00+08:00"), undefined);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmem-updated-parse-"));
  const dataDir = path.join(tmp, "data");
  const digestDir = path.join(dataDir, "digest", "personal");
  fs.mkdirSync(digestDir, { recursive: true });

  try {
    // 1. Valid older updated_at must win over a newer filesystem mtimeMs
    const olderIso = "2025-01-15T10:30:00+08:00";
    const olderMs = Date.parse(olderIso);
    const newerMtime = new Date("2026-11-25T00:00:00+08:00");
    const withValidPath = path.join(digestDir, "with-valid.md");
    fs.writeFileSync(
      withValidPath,
      `---\nname: 历史记录\ndescription: 带合法更新时间\nupdated_at: ${olderIso}\n---\n\n正文内容\n`,
      "utf8"
    );
    fs.utimesSync(withValidPath, newerMtime, newerMtime);

    const parsedValid = parseMarkdownFile(withValidPath, dataDir);
    assert.equal(parsedValid.updatedAt, olderIso);
    assert.equal(parsedValid.updatedAtMs, olderMs);
    assert.ok(parsedValid.mtimeMs > parsedValid.updatedAtMs);

    // 2. Missing updated_at falls back to mtimeMs
    const missingMtime = new Date("2026-10-01T08:00:00+08:00");
    const missingPath = path.join(digestDir, "missing.md");
    fs.writeFileSync(
      missingPath,
      "---\nname: 缺失字段\ndescription: 无 updated_at\n---\n\n正文内容\n",
      "utf8"
    );
    fs.utimesSync(missingPath, missingMtime, missingMtime);

    const parsedMissing = parseMarkdownFile(missingPath, dataDir);
    assert.equal(Math.trunc(parsedMissing.updatedAtMs), missingMtime.getTime());
    assert.equal(
      parsedMissing.updatedAt,
      formatLocalIsoTimestamp(missingMtime)
    );

    // 3. Invalid updated_at falls back to mtimeMs
    const invalidMtime = new Date("2026-10-02T09:15:00+08:00");
    const invalidPath = path.join(digestDir, "invalid.md");
    fs.writeFileSync(
      invalidPath,
      "---\nname: 非法字段\ndescription: 格式错误\nupdated_at: 2026-02-31T12:00:00+08:00\n---\n\n正文内容\n",
      "utf8"
    );
    fs.utimesSync(invalidPath, invalidMtime, invalidMtime);

    const parsedInvalid = parseMarkdownFile(invalidPath, dataDir);
    assert.equal(Math.trunc(parsedInvalid.updatedAtMs), invalidMtime.getTime());
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Write paths refresh updated_at, preserve extraFrontmatter, and keep reindex read-only with legacy DB migration", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmem-write-paths-"));
  const cfg = loadConfig(tmp);
  cfg.dataDir = path.join(tmp, "data");
  cfg.stateDir = path.join(tmp, "state");
  cfg.promptsDir = path.resolve(process.cwd(), "prompts");

  fs.mkdirSync(path.join(cfg.dataDir, "digest", "personal"), {
    recursive: true,
  });
  fs.mkdirSync(path.join(cfg.dataDir, "daily", "2026-11-20"), {
    recursive: true,
  });

  // Historical file without updated_at must stay unmodified during reindex
  const legacyDailyAbs = path.join(
    cfg.dataDir,
    "daily",
    "2026-11-20",
    "legacy-note.md"
  );
  const legacyRaw =
    "---\nname: 历史日志\ndescription: 无 updated_at\nmemory_tags:\n  - legacy\n---\n\n历史正文\n";
  fs.writeFileSync(legacyDailyAbs, legacyRaw, "utf8");
  const legacyTime = new Date("2026-11-20T14:20:00+08:00");
  fs.utimesSync(legacyDailyAbs, legacyTime, legacyTime);

  // Simulate legacy SQLite schema without updated_at / updated_at_ms and an existing embedding blob
  fs.mkdirSync(cfg.stateDir, { recursive: true });
  const dbPath = path.join(cfg.stateDir, "index.sqlite");
  const legacyDb = new DatabaseSync(dbPath);
  legacyDb.exec(`
    CREATE TABLE docs (
      path TEXT PRIMARY KEY,
      layer TEXT NOT NULL,
      category TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      kind TEXT NOT NULL,
      tags_json TEXT NOT NULL,
      body TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      mtime_ms REAL NOT NULL,
      embedding BLOB,
      embedding_model TEXT
    );
    CREATE VIRTUAL TABLE docs_fts USING fts5(path UNINDEXED, layer UNINDEXED, tokens);
  `);
  const parsedLegacy = parseMarkdownFile(legacyDailyAbs, cfg.dataDir);
  const fakeVec = new Float32Array([0.1, 0.2, 0.3, 0.4]);
  legacyDb
    .prepare(
      "INSERT INTO docs (path, layer, category, name, description, kind, tags_json, body, sha256, mtime_ms, embedding, embedding_model) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    )
    .run(
      parsedLegacy.relPath,
      parsedLegacy.layer,
      parsedLegacy.category,
      parsedLegacy.name,
      parsedLegacy.description,
      parsedLegacy.kind,
      JSON.stringify(parsedLegacy.tags),
      parsedLegacy.body,
      parsedLegacy.sha256,
      parsedLegacy.mtimeMs,
      new Uint8Array(fakeVec.buffer),
      cfg.embedding.model
    );
  legacyDb.close();

  const ai = new MockAiClient(cfg, async (opts) => {
    if (opts.userPrompt.includes("## 编辑任务")) {
      return {
        changed: true,
        changeSummary: "合并测试",
        name: "项目摘要",
        description: "整理后的项目摘要",
        kind: "project-convention",
        tags: ["project"],
        body: "2026-11-24 进度：完成第一阶段改造。\n\n## Sources\n- [[daily/2026-11-24/topic-a.md]]",
      };
    }
    return {
      summary: "合并测试",
      tasks: [
        {
          mode: "update",
          targetPath: "digest/personal/project-notes.md",
          sourceDailyPaths: ["daily/2026-11-24/topic-a.md"],
          reason: "合并日常进度",
        },
      ],
    };
  });

  const store = new MemoryStore(cfg, ai);
  try {
    // Reindex must migrate columns, preserve existing embedding, and keep historical file untouched
    const reindexStats = await store.reindex({ withEmbeddings: false });
    assert.equal(reindexStats.totalFiles, 1);
    assert.equal(reindexStats.embeddedFiles, 1);
    assert.equal(fs.readFileSync(legacyDailyAbs, "utf8"), legacyRaw);

    const listedLegacy = store.listAllNotes();
    assert.equal(listedLegacy.length, 1);
    assert.equal(Math.trunc(listedLegacy[0].updatedAtMs), legacyTime.getTime());

    // writeDailyNote writes updated_at and preserves existing extraFrontmatter on update
    const dailyRel = "daily/2026-11-24/topic-a.md";
    const dailyAbs = path.join(cfg.dataDir, dailyRel);
    fs.mkdirSync(path.dirname(dailyAbs), { recursive: true });
    fs.writeFileSync(
      dailyAbs,
      "---\nname: 初始\ndescription: 初始\nmemory_tags:\n  - a\nsource_conversation: '[[session/1.jsonl]]'\ncustom_flag: keep-me\nupdated_at: 2026-11-24T08:00:00+08:00\n---\n\n旧正文\n",
      "utf8"
    );

    const recentIso = formatLocalIsoTimestamp(new Date(Date.now() - 60 * 60 * 1000));
    await store.writeDailyNote({
      relPath: dailyRel,
      slug: "topic-a",
      name: "更新标题",
      description: "更新摘要",
      tags: ["a", "b"],
      body: "新正文",
      date: "2026-11-24",
      source: "collector:codex",
      updatedAt: recentIso,
    });

    const dailyParsed = store.readNote(dailyRel)!;
    assert.equal(dailyParsed.updatedAt, recentIso);
    assert.ok(dailyParsed.raw.includes("source_conversation:"));
    assert.ok(dailyParsed.raw.includes("custom_flag: keep-me"));

    // upsertDigestNote and runConsolidator refresh updated_at while preserving extraFrontmatter
    const digestAbs = path.join(
      cfg.dataDir,
      "digest",
      "personal",
      "project-notes.md"
    );
    fs.writeFileSync(
      digestAbs,
      "---\nname: 项目摘要\ndescription: 旧摘要\nkind: project-convention\nmemory_tags:\n  - project\nowner: demo-user\nupdated_at: 2026-11-20T09:00:00+08:00\n---\n\n旧内容\n",
      "utf8"
    );

    const consRes = await runConsolidator(cfg, store, ai, { sinceDays: 3 });
    assert.deepEqual(consRes.changedPaths, ["digest/personal/project-notes.md"]);
    const digestAfterCons = store.readNote("digest/personal/project-notes.md")!;
    assert.match(
      digestAfterCons.updatedAt,
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/
    );
    assert.notEqual(digestAfterCons.updatedAt, "2026-11-20T09:00:00+08:00");
    assert.ok(digestAfterCons.raw.includes("owner: demo-user"));

    // saveRawNote skips unchanged content (CRLF vs LF) and refreshes updated_at when changed
    const rawBefore = digestAfterCons.raw;
    const oldMtime = new Date("2026-11-21T10:00:00+08:00");
    fs.utimesSync(digestAbs, oldMtime, oldMtime);

    await store.saveRawNote(
      "digest/personal/project-notes.md",
      rawBefore.replace(/\n/g, "\r\n")
    );
    assert.equal(fs.readFileSync(digestAbs, "utf8"), rawBefore);
    assert.equal(
      Math.trunc(fs.statSync(digestAbs).mtimeMs),
      oldMtime.getTime()
    );

    const editedRaw = rawBefore.replace("完成第一阶段改造", "完成第二阶段改造");
    await store.saveRawNote("digest/personal/project-notes.md", editedRaw, {
      updatedAt: "2026-11-25T00:05:00+08:00",
    });
    const digestAfterSave = store.readNote("digest/personal/project-notes.md")!;
    assert.equal(digestAfterSave.updatedAt, "2026-11-25T00:05:00+08:00");
    assert.ok(digestAfterSave.raw.includes("owner: demo-user"));
    assert.ok(digestAfterSave.body.includes("完成第二阶段改造"));
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Digest taxonomy validates four categories, excludes archive from index/search/consolidator, and keeps archive readable", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmem-taxonomy-test-"));
  const cfg = loadConfig(tmp);
  cfg.dataDir = path.join(tmp, "data");
  cfg.stateDir = path.join(tmp, "state");
  cfg.promptsDir = path.resolve(process.cwd(), "prompts");

  const ai = new MockAiClient(cfg, async (opts) => {
    if (opts.userPrompt.includes("## 编辑任务")) {
      return {
        changed: true,
        changeSummary: "更新 Evolve 实操文档",
        name: "Evolve 实操",
        description: "活跃项目文档",
        kind: "project-convention",
        tags: ["evolve"],
        body: "2026-11-25 更新：新增实操细节。\n\n## Sources\n- [[daily/2026-11-25/evolve-note.md]]",
      };
    }
    return {
      summary: "测试整理跳过归档与旧分类",
      tasks: [
        {
          mode: "update",
          targetPath: "digest/archive/legacy-reme.md",
          sourceDailyPaths: [],
          reason: "不应覆写归档",
        },
        {
          mode: "create",
          targetPath: "digest/procedure/legacy-proc.md",
          sourceDailyPaths: [],
          reason: "旧分类应跳过",
        },
        {
          mode: "update",
          targetPath: "digest/projects/evolve-ops.md",
          sourceDailyPaths: [`daily/${formatLocalDate()}/evolve-note.md`],
          reason: "合并实操进展",
        },
      ],
    };
  });

  const store = new MemoryStore(cfg, ai);
  try {
    // Accepts all 4 valid categories
    await store.upsertDigestNote({
      relPath: "digest/personal/profile.md",
      name: "个人画像",
      description: "跨项目画像",
      body: "通用偏好与全局背景。",
    });
    await store.upsertDigestNote({
      relPath: "digest/projects/evolve-ops.md",
      name: "Evolve 实操",
      description: "活跃项目文档",
      body: "Evolve 项目规范。",
    });
    await store.upsertDigestNote({
      relPath: "digest/reference/quota-scope.md",
      name: "额度参考",
      description: "外部平台规则",
      body: "5 小时刷新周期。",
    });
    await store.upsertDigestNote({
      relPath: "digest/archive/legacy-reme.md",
      name: "旧版 ReMe 归档",
      description: "已停用的历史系统 ReMe2333Marker",
      tags: ["archive", "reme"],
      body: "ReMe2333Marker 历史记录与旧版配置。",
    });

    // Rejects legacy procedure / wiki and invalid nested paths
    for (const badPath of [
      "digest/procedure/old.md",
      "digest/wiki/old.md",
      "digest/projects/nested/sub.md",
      "digest/other/x.md",
    ]) {
      await assert.rejects(() =>
        store.upsertDigestNote({
          relPath: badPath,
          name: "bad",
          description: "bad",
          body: "bad",
        })
      );
    }

    // memory_index / getDigestIndex excludes archive
    const digestIdx = store.getDigestIndex();
    assert.deepEqual(
      digestIdx.map((d) => d.path).sort(),
      [
        "digest/personal/profile.md",
        "digest/projects/evolve-ops.md",
        "digest/reference/quota-scope.md",
      ]
    );

    // memory_search excludes archive in both scope="digest" and scope="all"
    const hitsDigest = await store.search("ReMe2333Marker", { scope: "digest" });
    assert.equal(hitsDigest.length, 0);
    const hitsAll = await store.search("ReMe2333Marker", { scope: "all" });
    assert.equal(hitsAll.length, 0);

    // Active notes still searchable
    const activeHits = await store.search("额度参考", { scope: "all" });
    assert.ok(activeHits.some((h) => h.path === "digest/reference/quota-scope.md"));

    // memory_read / listAllNotes / saveRawNote still work for archive
    const archivedNote = store.readNote("digest/archive/legacy-reme.md");
    assert.ok(archivedNote);
    assert.ok(archivedNote.body.includes("ReMe2333Marker"));
    const allListed = store.listAllNotes();
    assert.ok(allListed.some((n) => n.path === "digest/archive/legacy-reme.md"));

    await store.saveRawNote(
      "digest/archive/legacy-reme.md",
      archivedNote.raw.replace("历史记录与旧版配置。", "历史记录与旧版配置（补充备注）。")
    );
    assert.ok(
      store
        .readNote("digest/archive/legacy-reme.md")!
        .body.includes("补充备注")
    );

    // Consolidator only sees active categories in prompt and ignores archive/legacy ops
    const evolveDailyRel = await store.writeDailyNote({
      slug: "evolve-note",
      name: "Evolve 测试日志",
      description: "测试合并",
      body: "记录一条项目进展。",
      date: formatLocalDate(),
    });
    const consRes = await runConsolidator(cfg, store, ai, { sinceDays: 2 });
    assert.equal(ai.calls.length, 2);
    assert.ok(!ai.calls[0].userPrompt.includes("digest/archive/legacy-reme.md"));
    assert.ok(ai.calls[0].userPrompt.includes("digest/projects/evolve-ops.md"));
    assert.deepEqual(consRes.changedPaths, ["digest/projects/evolve-ops.md"]);
    assert.ok(
      store
        .readNote("digest/projects/evolve-ops.md")!
        .body.includes("2026-11-25 更新")
    );
    assert.ok(
      !store
        .readNote("digest/archive/legacy-reme.md")!
        .body.includes("blocked")
    );
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("formatLocalDate, shiftCalendarDate, and runCollectorOnce use local calendar date after midnight", async () => {
  // Verify local calendar helpers across midnight and month boundaries
  const localMidnight = new Date(2026, 10, 25, 0, 24, 16);
  assert.equal(formatLocalDate(localMidnight), "2026-11-25");
  if (localMidnight.getTimezoneOffset() === -480) {
    assert.equal(localMidnight.toISOString().slice(0, 10), "2026-11-24");
  }
  assert.equal(shiftCalendarDate("2026-11-25", -1), "2026-11-24");
  assert.equal(shiftCalendarDate("2026-03-01", -1), "2026-02-28");
  assert.equal(shiftCalendarDate("2026-01-01", -1), "2025-12-31");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmem-local-date-"));
  const agyDir = path.join(tmp, "agy");
  const sessionDir = path.join(agyDir, "sess-midnight", ".system_generated", "logs");
  fs.mkdirSync(sessionDir, { recursive: true });
  const transcriptPath = path.join(sessionDir, "transcript.jsonl");

  const cfg = loadConfig(tmp);
  cfg.dataDir = path.join(tmp, "data");
  cfg.stateDir = path.join(tmp, "state");
  cfg.promptsDir = path.resolve(process.cwd(), "prompts");
  cfg.collector.idleMinutes = 5;
  cfg.collector.sources.antigravity = { enabled: true, dir: agyDir };
  cfg.collector.sources.codex = { enabled: false, dir: path.join(tmp, "codex") };
  cfg.collector.sources.dsh = { enabled: false, dir: path.join(tmp, "dsh") };

  // Yesterday at 00:24:16 local time (always >5m ago, <30d ago, and before 08:00 local)
  const now = new Date();
  const afterMidnightLocal = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() - 1,
    0,
    24,
    16
  );
  const expectedDate = formatLocalDate(afterMidnightLocal);

  const ai = new MockAiClient(cfg, async () => ({
    skip: false,
    merge_into: null,
    slug: "midnight-local-note",
    name: "凌晨本地日期测试",
    description: "验证 00:24 本地日期落入当天目录",
    tags: ["timezone"],
    body: "确认按本地时区写入。",
  }));

  const store = new MemoryStore(cfg, ai);
  try {
    const content =
      JSON.stringify({
        type: "USER_INPUT",
        created_at: afterMidnightLocal.toISOString(),
        content: "<USER_REQUEST>\n凌晨记录测试\n</USER_REQUEST>",
      }) +
      "\n" +
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        created_at: afterMidnightLocal.toISOString(),
        content: "已记录。",
      }) +
      "\n";
    fs.writeFileSync(transcriptPath, content, "utf8");
    fs.utimesSync(transcriptPath, afterMidnightLocal, afterMidnightLocal);

    const summary = await runCollectorOnce(cfg, store, ai);
    assert.deepEqual(summary.extractedNotes, [
      `daily/${expectedDate}/midnight-local-note.md`,
    ]);
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ingestTranscript includes yesterday merge candidates during 00:00-04:00 and restricts to today after 04:00", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmem-cross-midnight-"));
  const cfg = loadConfig(tmp);
  cfg.dataDir = path.join(tmp, "data");
  cfg.stateDir = path.join(tmp, "state");
  cfg.promptsDir = path.resolve(process.cwd(), "prompts");

  const ai = new MockAiClient(cfg, async (opts) => {
    if (opts.userPrompt.includes("凌晨一点半继续补充")) {
      assert.ok(opts.userPrompt.includes("daily/2026-11-24/topic-cross.md"));
      assert.ok(opts.userPrompt.includes("含昨日跨零点候选"));
      return {
        skip: false,
        merge_into: "daily/2026-11-24/topic-cross.md",
        slug: "ignored-new-slug",
        name: "跨零点合并后标题",
        description: "合并前一天与凌晨一点半记录",
        tags: ["cross-day", "5090"],
        body: "完整合并正文：涵盖 11-24 设计讨论与 11-25 01:30 补充实测。",
      };
    }
    // After 04:00: yesterday note must not appear in prompt
    assert.ok(!opts.userPrompt.includes("daily/2026-11-24/topic-cross.md"));
    return {
      skip: false,
      merge_into: "daily/2026-11-24/topic-cross.md",
      slug: "morning-separate-note",
      name: "凌晨四点后独立笔记",
      description: "04:00 后不再合入前一天",
      tags: ["morning"],
      body: "04:05 后新建当天笔记，不回写前一天。",
    };
  });

  const store = new MemoryStore(cfg, ai);
  try {
    const yesterdayRel = await store.writeDailyNote({
      slug: "topic-cross",
      name: "跨零点初始笔记",
      description: "23:40 讨论",
      tags: ["cross-day"],
      body: "11-24 23:40 初始正文。",
      date: "2026-11-24",
      source: "remote:desktop-host-a:antigravity",
      updatedAt: "2026-11-24T23:40:00+08:00",
      extraFrontmatter: {
        machine: "desktop-host-a",
        session_id: "sess-aurora-1",
        custom_preserve: "yes",
      },
    });
    assert.equal(yesterdayRel, "daily/2026-11-24/topic-cross.md");

    // 1. At 01:30 local time, ingestTranscript sees yesterday's note and merges in place
    const lateNightNow = new Date(2026, 10, 25, 1, 30, 0);
    const lateRes = await ingestTranscript(
      cfg,
      store,
      ai,
      {
        source: "antigravity",
        machine: "laptop-host-b",
        sessionId: "sess-5090-1",
        transcript: "[USER]\n凌晨一点半继续补充同一主题的实测结果。\n[ASSISTANT]\n已记录。",
      },
      { now: lateNightNow }
    );
    assert.equal(lateRes.written, true);
    assert.equal(lateRes.path, "daily/2026-11-24/topic-cross.md");

    const mergedNote = store.readNote("daily/2026-11-24/topic-cross.md")!;
    assert.equal(mergedNote.name, "跨零点合并后标题");
    assert.ok(mergedNote.body.includes("11-25 01:30 补充实测"));
    assert.equal(
      mergedNote.source,
      "remote:desktop-host-a:antigravity, remote:laptop-host-b:antigravity"
    );
    assert.equal(mergedNote.machine, "desktop-host-a, laptop-host-b");
    assert.equal(mergedNote.sessionId, "sess-aurora-1, sess-5090-1");
    assert.ok(mergedNote.raw.includes("custom_preserve: yes"));
    assert.notEqual(mergedNote.updatedAt, "2026-11-24T23:40:00+08:00");
    assert.equal(store.listDailyNotesByDate("2026-11-25").length, 0);

    // 2. At 04:05 local time, yesterday's note is outside the lookback window
    const morningNow = new Date(2026, 10, 25, 4, 5, 0);
    const morningRes = await ingestTranscript(
      cfg,
      store,
      ai,
      {
        source: "antigravity",
        sessionId: "sess-morning",
        transcript: "[USER]\n早上四点零五分的新讨论。\n[ASSISTANT]\n好的。",
      },
      { now: morningNow }
    );
    assert.equal(morningRes.written, true);
    assert.equal(
      morningRes.path,
      "daily/2026-11-25/morning-separate-note.md"
    );
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("MemoryStore.search embeds query only once when digest search falls back to daily", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmem-embed-reuse-"));
  const cfg = loadConfig(tmp);
  cfg.dataDir = path.join(tmp, "data");
  cfg.stateDir = path.join(tmp, "state");

  class EmbedMockAiClient extends AiClient {
    public embedCalls: string[] = [];
    public embedHandler: (text: string) => Promise<Float32Array | null>;

    constructor(
      config: ReturnType<typeof loadConfig>,
      handler: (text: string) => Promise<Float32Array | null>
    ) {
      super(config);
      this.embedHandler = handler;
    }

    override get hasEmbedding(): boolean {
      return true;
    }

    override async embed(text: string): Promise<Float32Array | null> {
      this.embedCalls.push(text);
      return await this.embedHandler(text);
    }
  }

  const ai = new EmbedMockAiClient(cfg, async () => new Float32Array([1, 0, 0]));
  const store = new MemoryStore(cfg, ai);

  try {
    await store.upsertDigestNote({
      relPath: "digest/projects/vector-only.md",
      name: "向量测试摘要",
      description: "包含 共享关键词 的摘要笔记",
      kind: "project-convention",
      tags: ["vector"],
      body: "这里包含 共享关键词，但不包含查询词。",
    });

    await store.writeDailyNote({
      relPath: "daily/2026-11-25/vector-only-daily.md",
      slug: "vector-only-daily",
      name: "向量测试日志",
      description: "包含 共享关键词 的日常笔记",
      tags: ["vector"],
      body: "日常正文同样只有 共享关键词。",
      date: "2026-11-25",
    });

    ai.embedCalls = [];
    const vectorHits = await store.search("语义专属查询", {
      scope: "digest",
      limit: 2,
    });
    assert.deepEqual(ai.embedCalls, ["语义专属查询"]);
    assert.equal(vectorHits.length, 2);
    assert.equal(vectorHits[0].path, "digest/projects/vector-only.md");
    assert.equal(vectorHits[1].path, "daily/2026-11-25/vector-only-daily.md");

    ai.embedHandler = async () => {
      throw new Error("embed unavailable");
    };
    ai.embedCalls = [];
    const ftsHits = await store.search("共享关键词", {
      scope: "digest",
      limit: 2,
    });
    assert.equal(ai.embedCalls.length, 1);
    assert.equal(ftsHits.length, 2);
    assert.equal(ftsHits[0].path, "digest/projects/vector-only.md");
    assert.equal(ftsHits[1].path, "daily/2026-11-25/vector-only-daily.md");
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("loadConfig defaults to 15m idleMinutes and skip/drop markers; runCollectorOnce checks any user turn start and retracts exclusive drafts", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmem-drop-retract-"));
  const agyDir = path.join(tmp, "agy");
  const sessionDropDir = path.join(
    agyDir,
    "sess-drop",
    ".system_generated",
    "logs"
  );
  const sessionMidDir = path.join(
    agyDir,
    "sess-mid",
    ".system_generated",
    "logs"
  );
  const sessionSharedDir = path.join(
    agyDir,
    "sess-shared-1",
    ".system_generated",
    "logs"
  );
  fs.mkdirSync(sessionDropDir, { recursive: true });
  fs.mkdirSync(sessionMidDir, { recursive: true });
  fs.mkdirSync(sessionSharedDir, { recursive: true });

  const cfg = loadConfig(tmp);
  assert.equal(cfg.collector.idleMinutes, 15);
  assert.ok(cfg.collector.skipMarkers.includes("#drop"));
  assert.ok(cfg.collector.skipMarkers.includes("#作废"));
  assert.equal(startsWithSkipMarker("#dropdown test", cfg.collector.skipMarkers), false);
  assert.equal(startsWithSkipMarker("怎么看 #drop 规则", cfg.collector.skipMarkers), false);
  assert.equal(startsWithSkipMarker("  #DROP 算了", cfg.collector.skipMarkers), true);
  assert.equal(
    hasSkipMarkerInTurns(
      [
        { role: "user", text: "先聊聊" },
        { role: "assistant", text: "#drop 不应该触发" },
        { role: "user", text: "#作废 这次不算" },
      ],
      cfg.collector.skipMarkers
    ),
    true
  );

  cfg.dataDir = path.join(tmp, "data");
  cfg.stateDir = path.join(tmp, "state");
  cfg.promptsDir = path.resolve(process.cwd(), "prompts");
  cfg.collector.idleMinutes = 5;
  cfg.collector.sources.antigravity = { enabled: true, dir: agyDir };
  cfg.collector.sources.codex = { enabled: false, dir: path.join(tmp, "codex") };
  cfg.collector.sources.dsh = { enabled: false, dir: path.join(tmp, "dsh") };

  const ai = new MockAiClient(cfg, async (opts) => {
    if (opts.userPrompt.includes("中途提到")) {
      return {
        skip: false,
        merge_into: null,
        slug: "mid-mention-note",
        name: "行中提及不跳过",
        description: "验证正文行中出现口令不触发跳过",
        tags: ["collector"],
        body: "MidMentionToken 正文记录成功。",
      };
    }
    return {
      skip: false,
      merge_into: null,
      slug: "drop-candidate",
      name: "待撤回本地草稿",
      description: "第一阶段生成的草稿",
      tags: ["draft"],
      body: "LocalDropTokenAlpha 本地草稿正文。",
    };
  });

  const t1Ms = Date.now() - 25 * 60_000;
  const t2Ms = Date.now() - 10 * 60_000;
  const expectedDate = formatLocalDate(new Date(t1Ms));
  const dropTranscript = path.join(sessionDropDir, "transcript.jsonl");
  const midTranscript = path.join(sessionMidDir, "transcript.jsonl");
  const sharedTranscript = path.join(sessionSharedDir, "transcript.jsonl");

  const store = new MemoryStore(cfg, ai);
  try {
    // 1. Initial run writes exclusive note for sess-drop and keeps mid-sentence #drop/#skip turn
    const turn1 =
      JSON.stringify({
        type: "USER_INPUT",
        created_at: new Date(t1Ms).toISOString(),
        content: "<USER_REQUEST>\n试探性讨论本地草稿\n</USER_REQUEST>",
      }) +
      "\n" +
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        created_at: new Date(t1Ms).toISOString(),
        content: "先记录方案。",
      }) +
      "\n";
    fs.writeFileSync(dropTranscript, turn1, "utf8");
    fs.utimesSync(dropTranscript, new Date(t1Ms), new Date(t1Ms));

    const midTurn =
      JSON.stringify({
        type: "USER_INPUT",
        created_at: new Date(t1Ms).toISOString(),
        content: "<USER_REQUEST>\n中途提到 #skip 和 #drop 怎么处理\n</USER_REQUEST>",
      }) +
      "\n" +
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        created_at: new Date(t1Ms).toISOString(),
        content: "只在消息开头匹配。",
      }) +
      "\n";
    fs.writeFileSync(midTranscript, midTurn, "utf8");
    fs.utimesSync(midTranscript, new Date(t1Ms), new Date(t1Ms));

    const res1 = await runCollectorOnce(cfg, store, ai);
    assert.deepEqual(res1.retractedNotes, []);
    assert.ok(
      res1.extractedNotes.includes(`daily/${expectedDate}/drop-candidate.md`)
    );
    assert.ok(
      res1.extractedNotes.includes(`daily/${expectedDate}/mid-mention-note.md`)
    );
    const createdNote = store.readNote(
      `daily/${expectedDate}/drop-candidate.md`
    )!;
    assert.equal(createdNote.sessionId, "antigravity:sess-drop");

    // 2. Append user turn starting with #drop -> retracts exclusive note and clears lastNotePath
    const dropTurn =
      JSON.stringify({
        type: "USER_INPUT",
        created_at: new Date(t2Ms).toISOString(),
        content: "<USER_REQUEST>\n#drop 算了没产出\n</USER_REQUEST>",
      }) +
      "\n" +
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        created_at: new Date(t2Ms).toISOString(),
        content: "已作废。",
      }) +
      "\n";
    fs.appendFileSync(dropTranscript, dropTurn, "utf8");
    fs.utimesSync(dropTranscript, new Date(t2Ms), new Date(t2Ms));

    const callsBeforeDrop = ai.calls.length;
    const res2 = await runCollectorOnce(cfg, store, ai);
    assert.equal(ai.calls.length, callsBeforeDrop);
    assert.deepEqual(res2.retractedNotes, [
      `daily/${expectedDate}/drop-candidate.md`,
    ]);
    assert.equal(
      store.readNote(`daily/${expectedDate}/drop-candidate.md`),
      null
    );
    const searchAfterDrop = await store.search("LocalDropTokenAlpha", {
      scope: "daily",
    });
    assert.equal(searchAfterDrop.length, 0);

    const stateJson = JSON.parse(
      fs.readFileSync(path.join(cfg.stateDir, "collector-state.json"), "utf8")
    ) as { cursors: Record<string, { lastNotePath?: string }> };
    assert.equal(stateJson.cursors[dropTranscript]?.lastNotePath, undefined);

    // 3. Shared note merged across two sessions must NOT be deleted when one session drops
    await store.writeDailyNote({
      slug: "shared-local-note",
      name: "多会话共享本地笔记",
      description: "由两个会话共同写入",
      tags: ["shared"],
      body: "SharedLocalToken 正文。",
      date: expectedDate,
      source: "collector:antigravity",
      extraFrontmatter: {
        session_id: "antigravity:sess-shared-1, antigravity:sess-shared-2",
      },
    });
    const sharedTurns =
      JSON.stringify({
        type: "USER_INPUT",
        created_at: new Date(t1Ms).toISOString(),
        content: "<USER_REQUEST>\n先聊一部分\n</USER_REQUEST>",
      }) +
      "\n" +
      JSON.stringify({
        type: "USER_INPUT",
        created_at: new Date(t2Ms).toISOString(),
        content: "<USER_REQUEST>\n#drop 这段不算\n</USER_REQUEST>",
      }) +
      "\n";
    fs.writeFileSync(sharedTranscript, sharedTurns, "utf8");
    fs.utimesSync(sharedTranscript, new Date(t2Ms), new Date(t2Ms));

    const res3 = await runCollectorOnce(cfg, store, ai);
    assert.deepEqual(res3.retractedNotes, []);
    assert.ok(
      store.readNote(`daily/${expectedDate}/shared-local-note.md`) !== null
    );
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("collector budgets default to 48000/5000, preserve 3500-char turns and tails, and chunk multi-batch sessions resumability", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmem-batch-budget-"));
  const agyDir = path.join(tmp, "agy");
  const batchSessDir = path.join(agyDir, "sess-batch", ".system_generated", "logs");
  const resumeSessDir = path.join(agyDir, "sess-resume", ".system_generated", "logs");
  fs.mkdirSync(batchSessDir, { recursive: true });
  fs.mkdirSync(resumeSessDir, { recursive: true });

  // 1. Default config budgets
  const cfg = loadConfig(tmp);
  assert.equal(cfg.collector.maxTranscriptChars, DEFAULT_MAX_TRANSCRIPT_CHARS);
  assert.equal(cfg.collector.maxTurnChars, DEFAULT_MAX_TURN_CHARS);
  assert.equal(cfg.collector.maxTranscriptChars, 48000);
  assert.equal(cfg.collector.maxTurnChars, 5000);

  // 2. 3500-char turn stays intact under 5000-char turn cap, and exceeds-cap turn truncates cleanly
  const turn3500 = `HEAD_3500_${"a".repeat(3480)}_TAIL_3500`;
  const turn6000 = `HEAD_6000_${"b".repeat(5980)}_TAIL_6000`;
  const formatted3500 = formatTurnForCollector(
    { role: "assistant", text: turn3500 },
    cfg.collector.maxTurnChars
  );
  assert.ok(formatted3500.includes("TAIL_3500"));
  assert.equal(formatted3500.length, "[ASSISTANT]\n".length + turn3500.length);

  const formatted6000 = formatTurnForCollector(
    { role: "assistant", text: turn6000 },
    cfg.collector.maxTurnChars
  );
  assert.equal(formatted6000.length, "[ASSISTANT]\n".length + 5000);
  assert.ok(!formatted6000.includes("TAIL_6000"));

  const singleOversizedBatch = buildTurnBatches(
    [{ role: "assistant", text: turn6000 }],
    300,
    5000
  );
  assert.equal(singleOversizedBatch.length, 1);
  assert.equal(singleOversizedBatch[0].formatted.length, 300);

  cfg.dataDir = path.join(tmp, "data");
  cfg.stateDir = path.join(tmp, "state");
  cfg.promptsDir = path.resolve(process.cwd(), "prompts");
  cfg.collector.idleMinutes = 5;
  cfg.collector.sources.antigravity = { enabled: true, dir: agyDir };
  cfg.collector.sources.codex = { enabled: false, dir: path.join(tmp, "codex") };
  cfg.collector.sources.dsh = { enabled: false, dir: path.join(tmp, "dsh") };

  // 3. Direct ingestTranscript preserves the tail when exceeding maxTranscriptChars
  cfg.collector.maxTranscriptChars = 300;
  let directPrompt = "";
  const directAi = new MockAiClient(cfg, async (opts) => {
    directPrompt = opts.userPrompt;
    return { skip: true, reason: "checked" };
  });
  const store = new MemoryStore(cfg, directAi);

  try {
    const oversizedDirect = `[USER]\nEARLY_EXPLORATION_${"x".repeat(400)}\n\n[ASSISTANT]\nFINAL_DECISION_KEEP_TAIL`;
    await ingestTranscript(cfg, store, directAi, {
      source: "codex",
      sessionId: "direct-tail",
      transcript: oversizedDirect,
    });
    assert.ok(directPrompt.includes("FINAL_DECISION_KEEP_TAIL"));
    assert.ok(!directPrompt.includes("EARLY_EXPLORATION_"));

    // 4. runCollectorOnce chunks multi-turn transcripts into batches and merges into the same note
    cfg.collector.maxTranscriptChars = 400;
    cfg.collector.maxTurnChars = 180;
    const tMs = Date.now() - 20 * 60_000;
    const expectedDate = formatLocalDate(new Date(tMs));

    const mkTurnJson = (
      type: "USER_INPUT" | "PLANNER_RESPONSE",
      text: string,
      offsetMs = 0
    ) =>
      JSON.stringify({
        type,
        created_at: new Date(tMs + offsetMs).toISOString(),
        content:
          type === "USER_INPUT"
            ? `<USER_REQUEST>\n${text}\n</USER_REQUEST>`
            : text,
      });

    const batchTurnsRaw = [
      mkTurnJson("USER_INPUT", `BATCH1_U1 ${"u".repeat(120)}`, 0),
      mkTurnJson("PLANNER_RESPONSE", `BATCH1_A1 ${"a".repeat(120)}`, 1000),
      mkTurnJson("USER_INPUT", `BATCH2_U2 ${"u".repeat(120)}`, 2000),
      mkTurnJson("PLANNER_RESPONSE", `BATCH2_A2_FINAL ${"a".repeat(120)}`, 3000),
    ].join("\n") + "\n";

    const batchTranscriptPath = path.join(batchSessDir, "transcript.jsonl");
    fs.writeFileSync(batchTranscriptPath, batchTurnsRaw, "utf8");
    fs.utimesSync(batchTranscriptPath, new Date(tMs), new Date(tMs));
    const batchStat = fs.statSync(batchTranscriptPath);

    const batchPrompts: string[] = [];
    const batchAi = new MockAiClient(cfg, async (opts) => {
      batchPrompts.push(opts.userPrompt);
      if (batchPrompts.length === 1) {
        return {
          skip: false,
          merge_into: null,
          slug: "batch-merged-note",
          name: "分批汇总第一段",
          description: "第一批摘要",
          tags: ["collector"],
          body: "Batch1Token 第一批结论。",
        };
      }
      return {
        skip: false,
        merge_into: `daily/${expectedDate}/batch-merged-note.md`,
        slug: "batch-merged-note",
        name: "分批汇总完整版",
        description: "两批合并摘要",
        tags: ["collector"],
        body: "Batch1Token 第一批结论。\n\nBatch2Token 第二批完整收尾。",
      };
    });

    const batchRes = await runCollectorOnce(cfg, store, batchAi);
    assert.equal(batchPrompts.length, 2);
    assert.ok(batchPrompts[0].includes("BATCH1_U1"));
    assert.ok(!batchPrompts[0].includes("BATCH2_A2_FINAL"));
    assert.ok(batchPrompts[1].includes("BATCH2_A2_FINAL"));
    assert.ok(batchPrompts[1].includes("本会话前情提要"));
    assert.ok(batchPrompts[1].includes("BATCH1_A1"));
    assert.ok(
      batchPrompts[1].includes(
        `本会话今日已生成的笔记（路径：daily/${expectedDate}/batch-merged-note.md）`
      )
    );
    assert.deepEqual(batchRes.extractedNotes, [
      `daily/${expectedDate}/batch-merged-note.md`,
    ]);

    const mergedDoc = store.readNote(`daily/${expectedDate}/batch-merged-note.md`)!;
    assert.ok(mergedDoc.body.includes("Batch1Token"));
    assert.ok(mergedDoc.body.includes("Batch2Token"));

    const stateAfterBatch = JSON.parse(
      fs.readFileSync(path.join(cfg.stateDir, "collector-state.json"), "utf8")
    ) as {
      cursors: Record<
        string,
        { mtimeMs: number; processedTurns: number; lastNotePath?: string }
      >;
    };
    assert.equal(stateAfterBatch.cursors[batchTranscriptPath]?.processedTurns, 4);
    assert.equal(
      stateAfterBatch.cursors[batchTranscriptPath]?.mtimeMs,
      batchStat.mtimeMs
    );

    // 5. Partial batch failure saves batch 1 progress without marking file done, then resumes at batch 2
    const resumeTranscriptPath = path.join(resumeSessDir, "transcript.jsonl");
    const resumeTurnsRaw = [
      mkTurnJson("USER_INPUT", `RESUME1_U1 ${"x".repeat(120)}`, 0),
      mkTurnJson("PLANNER_RESPONSE", `RESUME1_A1 ${"y".repeat(120)}`, 1000),
      mkTurnJson("USER_INPUT", `RESUME2_U2 ${"z".repeat(120)}`, 2000),
      mkTurnJson("PLANNER_RESPONSE", `RESUME2_A2_TAIL ${"w".repeat(120)}`, 3000),
    ].join("\n") + "\n";
    fs.writeFileSync(resumeTranscriptPath, resumeTurnsRaw, "utf8");
    fs.utimesSync(resumeTranscriptPath, new Date(tMs), new Date(tMs));
    const resumeStat = fs.statSync(resumeTranscriptPath);

    let failAttempt = 0;
    const failOnSecondAi = new MockAiClient(cfg, async () => {
      failAttempt++;
      if (failAttempt === 1) {
        return {
          skip: false,
          merge_into: null,
          slug: "resume-note",
          name: "断点续采第一批",
          description: "第一批",
          tags: ["collector"],
          body: "ResumeBatch1 正文。",
        };
      }
      throw new Error("simulated batch 2 failure");
    });

    const partialRes = await runCollectorOnce(cfg, store, failOnSecondAi);
    assert.deepEqual(partialRes.extractedNotes, [
      `daily/${expectedDate}/resume-note.md`,
    ]);

    const stateAfterFail = JSON.parse(
      fs.readFileSync(path.join(cfg.stateDir, "collector-state.json"), "utf8")
    ) as {
      cursors: Record<
        string,
        { mtimeMs: number; processedTurns: number; lastNotePath?: string }
      >;
    };
    const failCursor = stateAfterFail.cursors[resumeTranscriptPath];
    assert.ok(failCursor);
    assert.ok(failCursor.processedTurns > 0 && failCursor.processedTurns < 4);
    assert.ok(failCursor.mtimeMs < resumeStat.mtimeMs);
    assert.equal(failCursor.lastNotePath, `daily/${expectedDate}/resume-note.md`);

    const resumeCalls: string[] = [];
    const succeedResumeAi = new MockAiClient(cfg, async (opts) => {
      resumeCalls.push(opts.userPrompt);
      return {
        skip: false,
        merge_into: `daily/${expectedDate}/resume-note.md`,
        slug: "resume-note",
        name: "断点续采合并完成",
        description: "完整合并",
        tags: ["collector"],
        body: "ResumeBatch1 正文。\n\nResumeBatch2 续采补齐。",
      };
    });

    const resumeRes = await runCollectorOnce(cfg, store, succeedResumeAi);
    assert.equal(resumeCalls.length, 1);
    const resumeNewSection = resumeCalls[0].split("## 新增对话片段")[1] ?? "";
    assert.ok(!resumeNewSection.includes("RESUME1_U1"));
    assert.ok(!resumeNewSection.includes("RESUME1_A1"));
    assert.ok(resumeNewSection.includes("RESUME2_A2_TAIL"));
    assert.ok(resumeCalls[0].includes("本会话前情提要"));
    assert.ok(resumeCalls[0].includes("RESUME1_A1"));
    assert.ok(
      resumeCalls[0].includes(
        `本会话今日已生成的笔记（路径：daily/${expectedDate}/resume-note.md）`
      )
    );
    assert.deepEqual(resumeRes.extractedNotes, [
      `daily/${expectedDate}/resume-note.md`,
    ]);

    const stateAfterResume = JSON.parse(
      fs.readFileSync(path.join(cfg.stateDir, "collector-state.json"), "utf8")
    ) as {
      cursors: Record<
        string,
        { mtimeMs: number; processedTurns: number; lastNotePath?: string }
      >;
    };
    assert.equal(stateAfterResume.cursors[resumeTranscriptPath]?.processedTurns, 4);
    assert.equal(
      stateAfterResume.cursors[resumeTranscriptPath]?.mtimeMs,
      resumeStat.mtimeMs
    );
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("project frontmatter round-trips, migrates legacy DB, and is preserved/updated via upsertDigestNote", async () => {
  const serialized = serializeMarkdownNote({
    name: "Evolve 归属测试",
    description: "验证 project 序列化",
    kind: "project-convention",
    project: "Evolve",
    tags: ["evolve"],
    body: "测试正文",
  });
  assert.ok(serialized.includes("project: Evolve"));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmem-project-field-"));
  const cfg = loadConfig(tmp);
  cfg.dataDir = path.join(tmp, "data");
  cfg.stateDir = path.join(tmp, "state");
  fs.mkdirSync(path.join(cfg.dataDir, "digest", "projects"), { recursive: true });
  fs.mkdirSync(cfg.stateDir, { recursive: true });

  const diskRel = "digest/projects/evolve-sample.md";
  const diskAbs = path.join(cfg.dataDir, diskRel);
  fs.writeFileSync(diskAbs, serialized, "utf8");

  const parsed = parseMarkdownFile(diskAbs, cfg.dataDir);
  assert.equal(parsed.project, "Evolve");

  // Seed legacy SQLite table without project column
  const dbPath = path.join(cfg.stateDir, "index.sqlite");
  const legacyDb = new DatabaseSync(dbPath);
  legacyDb.exec(`
    CREATE TABLE docs (
      path TEXT PRIMARY KEY,
      layer TEXT NOT NULL,
      category TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      kind TEXT NOT NULL,
      tags_json TEXT NOT NULL,
      body TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      mtime_ms REAL NOT NULL,
      updated_at TEXT NOT NULL DEFAULT '',
      updated_at_ms REAL NOT NULL DEFAULT 0,
      embedding BLOB,
      embedding_model TEXT
    );
    CREATE VIRTUAL TABLE docs_fts USING fts5(path UNINDEXED, layer UNINDEXED, tokens);
  `);
  legacyDb.close();

  const store = new MemoryStore(cfg);
  try {
    await store.reindex({ withEmbeddings: false });

    const idxBefore = store.getDigestIndex();
    assert.equal(idxBefore.length, 1);
    assert.equal(idxBefore[0].project, "Evolve");

    const listedBefore = store.listAllNotes();
    assert.equal(listedBefore[0].project, "Evolve");

    // Omitting project preserves existing project
    await store.upsertDigestNote({
      relPath: diskRel,
      name: "Evolve 归属测试更新",
      description: "省略 project 应保留原值",
      tags: ["evolve"],
      body: "更新后的正文",
    });
    assert.equal(store.readNote(diskRel)?.project, "Evolve");
    assert.equal(store.getDigestIndex()[0].project, "Evolve");

    // Explicitly updating project changes it
    await store.upsertDigestNote({
      relPath: diskRel,
      name: "Evolve 改组",
      description: "显式变更 project",
      project: "FE_FW",
      tags: ["fefw"],
      body: "变更后的正文",
    });
    assert.equal(store.readNote(diskRel)?.project, "FE_FW");
    assert.equal(store.listAllNotes()[0].project, "FE_FW");

    // Passing empty string clears project
    await store.upsertDigestNote({
      relPath: diskRel,
      name: "独立条目",
      description: "清空 project",
      project: "",
      tags: ["standalone"],
      body: "无归属正文",
    });
    assert.equal(store.readNote(diskRel)?.project, undefined);
    assert.equal(store.getDigestIndex()[0].project, "");
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("runConsolidator logs no-change runs to changelog.log without Files line unless dryRun", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmem-consolidate-log-"));
  const cfg = loadConfig(tmp);
  cfg.dataDir = path.join(tmp, "data");
  cfg.stateDir = path.join(tmp, "state");
  cfg.promptsDir = path.resolve(process.cwd(), "prompts");
  cfg.consolidator.autoGitCommit = false;
  cfg.consolidator.notifyOnChange = false;

  const ai = new MockAiClient(cfg, async () => ({
    summary: "无长期摘要变更",
    tasks: [],
  }));

  const store = new MemoryStore(cfg, ai);
  const changelogPath = path.join(cfg.stateDir, "changelog.log");
  try {
    // 1. No recent daily notes: dryRun skips logging, normal run writes no-change entry
    const dryEmpty = await runConsolidator(cfg, store, ai, { sinceDays: 2, dryRun: true });
    assert.deepEqual(dryEmpty.changedPaths, []);
    assert.equal(fs.existsSync(changelogPath), false);

    const resEmpty = await runConsolidator(cfg, store, ai, { sinceDays: 2 });
    assert.deepEqual(resEmpty.changedPaths, []);
    const logAfterEmpty = fs.readFileSync(changelogPath, "utf8");
    assert.match(logAfterEmpty, /Personal Memory 自动整理（无变更）/);
    assert.match(logAfterEmpty, /近 2 天没有新增 daily 笔记，无需整理。/);
    assert.ok(!logAfterEmpty.includes("Files:"));

    // 2. Recent daily note present, AI returns operations: []
    await store.writeDailyNote({
      slug: "no-op-note",
      name: "一次性排查",
      description: "无需沉淀长期摘要",
      tags: ["test"],
      body: "今日临时排查内容。",
      date: formatLocalDate(new Date()),
    });

    const dryScanned = await runConsolidator(cfg, store, ai, { sinceDays: 2, dryRun: true });
    assert.deepEqual(dryScanned.changedPaths, []);
    assert.equal(fs.readFileSync(changelogPath, "utf8"), logAfterEmpty);

    const resScanned = await runConsolidator(cfg, store, ai, { sinceDays: 2 });
    assert.deepEqual(resScanned.changedPaths, []);
    const logAfterScanned = fs.readFileSync(changelogPath, "utf8");
    const newChunk = logAfterScanned.slice(logAfterEmpty.length);
    assert.match(newChunk, /Personal Memory 自动整理（无变更）/);
    assert.match(newChunk, /无长期摘要变更（已扫描近 2 天共 1 篇 daily 笔记）/);
    assert.ok(!newChunk.includes("Files:"));
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Two-stage consolidator reads full existing doc, preserves ## Sources, blocks truncation, honors changed:false, calibrates living overviews, and commits git", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmem-v2-consolidator-"));
  const cfg = loadConfig(tmp);
  cfg.dataDir = path.join(tmp, "data");
  cfg.stateDir = path.join(tmp, "state");
  cfg.promptsDir = path.resolve(process.cwd(), "prompts");
  cfg.consolidator.autoGitCommit = true;
  cfg.consolidator.notifyOnChange = false;
  cfg.consolidator.livingOverviewPaths = ["digest/personal/user-profile-overview.md"];
  cfg.consolidator.overviewReviewDays = 7;

  // Initialize git repo inside dataDir
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  execFileSync("git", ["init"], { cwd: cfg.dataDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: cfg.dataDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@local"], { cwd: cfg.dataDir, stdio: "ignore" });

  // Unit check for extractDailyLinks / ensureSourcesPreserved
  const preserved = ensureSourcesPreserved(
    "正文内容\n\n## Sources\n- [[daily/2026-11-06/existing.md]]",
    ["daily/2026-11-06/existing.md", "daily/2026-12-08/new-note.md"]
  );
  assert.deepEqual(extractDailyLinks(preserved), [
    "daily/2026-11-06/existing.md",
    "daily/2026-12-08/new-note.md",
  ]);

  const today = formatLocalDate(new Date());
  const oldDailyRel = "daily/2026-11-04/old.md";
  const stage2Prompts: string[] = [];
  let scenario: "normal" | "truncate" | "noop" | "overview" = "normal";

  const ai = new MockAiClient(cfg, async (opts) => {
    if (!opts.userPrompt.includes("## 编辑任务")) {
      return {
        summary: "更新目标文档",
        tasks: [
          {
            mode: "update",
            targetPath: "digest/projects/planner.md",
            sourceDailyPaths: [`daily/${today}/planner-update.md`],
            reason: "融合新进展",
          },
        ],
      };
    }

    stage2Prompts.push(opts.userPrompt);

    if (scenario === "normal") {
      // Intentionally omit both existing old.md and matched daily to verify guardrail restores them
      return {
        changed: true,
        changeSummary: "融合双机端口与新求解器进展",
        name: "规划器规范",
        description: "保留旧布局并补充新求解器",
        kind: "project-convention",
        project: "FE_FW",
        tags: ["planner"],
        body:
          "## 双机布局\n" +
          "旧版端口 18769 与 18772 保留。".repeat(55) +
          "\n\n## 2026-12-08 更新\n新增求解器性能记录。\n\n## Sources\n",
      };
    }

    if (scenario === "truncate") {
      return {
        changed: true,
        changeSummary: "误截断正文",
        name: "规划器规范",
        description: "太短会被拦截",
        kind: "project-convention",
        project: "FE_FW",
        tags: ["planner"],
        body: "过短正文。",
      };
    }

    if (scenario === "noop") {
      return {
        changed: false,
        changeSummary: "现有内容已覆盖",
      };
    }

    // scenario === "overview": calibrate living overview without injecting unrelated daily links
    return {
      changed: true,
      changeSummary: "微调个人画像并加入新项目入口",
      name: "用户核心画像",
      description: "活总览已刷新",
      kind: "profile",
      tags: ["画像"],
      body:
        "2026-12-08 刷新：保留已有背景，并补充近期规划器与工具动态。\n\n" +
        "## Sources\n- [[daily/2026-11-04/profile.md]]",
    };
  });

  const store = new MemoryStore(cfg, ai);
  try {
    const longExistingBody =
      "## 双机布局\n" +
      "保留 OneDrive 路径与端口 18769/18772 的重要细节。".repeat(40) +
      "\n\n## Sources\n- [[daily/2026-11-04/old.md]]";

    await store.upsertDigestNote({
      relPath: "digest/projects/planner.md",
      name: "规划器规范",
      description: "初始说明",
      kind: "project-convention",
      project: "FE_FW",
      tags: ["planner"],
      body: longExistingBody,
      updatedAt: "2026-11-28T10:00:00+08:00",
    });

    await store.upsertDigestNote({
      relPath: "digest/personal/user-profile-overview.md",
      name: "用户核心画像",
      description: "活总览",
      kind: "profile",
      tags: ["画像"],
      body: "初始个人画像。\n\n## Sources\n- [[daily/2026-11-04/profile.md]]",
      updatedAt: "2026-11-25T00:00:00+08:00",
    });

    await store.writeDailyNote({
      relPath: `daily/${today}/planner-update.md`,
      slug: "planner-update",
      name: "规划器新进展",
      description: "新增求解器数据",
      body: "MARKER_NEW_SOLVER_FACT 求解器耗时降低。",
      date: today,
    });

    // 1. Normal run: Stage 2 receives full existing doc, restores omitted Sources, updates overview on initial schedule, commits git
    scenario = "normal";
    // Temporarily disable schedule for first run so we test planner.md cleanly first
    cfg.consolidator.overviewReviewDays = 0;
    const res1 = await runConsolidator(cfg, store, ai, { sinceDays: 2 });
    assert.deepEqual(res1.changedPaths, ["digest/projects/planner.md"]);
    assert.equal(res1.gitCommitted, true);
    assert.equal(stage2Prompts.length, 1);
    assert.ok(stage2Prompts[0].includes("保留 OneDrive 路径与端口 18769/18772"));
    assert.ok(stage2Prompts[0].includes("MARKER_NEW_SOLVER_FACT"));

    const after1 = store.readNote("digest/projects/planner.md")!;
    const links1 = extractDailyLinks(after1.body);
    assert.ok(links1.includes(oldDailyRel));
    assert.ok(links1.includes(`daily/${today}/planner-update.md`));

    // Verify git commit created in dataDir
    const logOut = execFileSync("git", ["log", "--oneline", "-n", "1"], {
      cwd: cfg.dataDir,
      encoding: "utf8",
    });
    assert.match(logOut, /memory\(digest\):/);

    // 2. Catastrophic truncation guardrail blocks tiny replacement
    scenario = "truncate";
    const beforeTruncate = store.readNote("digest/projects/planner.md")!;
    const res2 = await runConsolidator(cfg, store, ai, { sinceDays: 2 });
    assert.deepEqual(res2.changedPaths, []);
    const afterTruncate = store.readNote("digest/projects/planner.md")!;
    assert.equal(afterTruncate.body, beforeTruncate.body);

    // 3. Stage 2 changed: false no-op leaves file and updated_at untouched
    scenario = "noop";
    const res3 = await runConsolidator(cfg, store, ai, { sinceDays: 2 });
    assert.deepEqual(res3.changedPaths, []);
    assert.equal(
      store.readNote("digest/projects/planner.md")!.updatedAt,
      beforeTruncate.updatedAt
    );

    // 4. Living overview periodic calibration via reviewOverview: true
    // First have Stage 1 return tasks: [] so overviewReview injects living overview directly
    const overviewAi = new MockAiClient(cfg, async (opts) => {
      if (!opts.userPrompt.includes("## 编辑任务")) {
        return { summary: "无专项变更", tasks: [] };
      }
      assert.ok(opts.userPrompt.includes("是否为活总览文档：是 [活总览文档]"));
      assert.ok(opts.userPrompt.includes("近期更新的活跃 digest 摘要"));
      assert.ok(opts.userPrompt.includes("digest/projects/planner.md"));
      return {
        changed: true,
        changeSummary: "微调个人画像并同步近期项目摘要",
        name: "用户核心画像",
        description: "活总览已刷新",
        kind: "profile",
        tags: ["画像"],
        body:
          "2026-12-08 刷新：保留已有背景，并补充近期规划器进展。\n\n" +
          "## Sources\n- [[daily/2026-11-04/profile.md]]",
      };
    });

    cfg.consolidator.overviewReviewDays = 7;
    const res4 = await runConsolidator(cfg, store, overviewAi, {
      sinceDays: 2,
      reviewOverview: true,
    });
    assert.deepEqual(res4.changedPaths, [
      "digest/personal/user-profile-overview.md",
    ]);
    assert.equal(res4.gitCommitted, true);
    const overviewAfter = store.readNote(
      "digest/personal/user-profile-overview.md"
    )!;
    assert.deepEqual(extractDailyLinks(overviewAfter.body), [
      "daily/2026-11-04/profile.md",
    ]);
    const stateFile = path.join(cfg.stateDir, "consolidator-state.json");
    assert.equal(fs.existsSync(stateFile), true);
    const savedState = JSON.parse(fs.readFileSync(stateFile, "utf8")) as {
      lastOverviewReviewMs?: number;
    };
    assert.equal(typeof savedState.lastOverviewReviewMs, "number");
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("runConsolidator writes per-item changelog entries, multi-line git commits, and keeps appendChangelog backward compatible", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmem-changelog-items-"));
  const cfg = loadConfig(tmp);
  cfg.dataDir = path.join(tmp, "data");
  cfg.stateDir = path.join(tmp, "state");
  cfg.promptsDir = path.resolve(process.cwd(), "prompts");
  cfg.consolidator.autoGitCommit = true;
  cfg.consolidator.notifyOnChange = true;
  cfg.consolidator.overviewReviewDays = 0;

  fs.mkdirSync(cfg.dataDir, { recursive: true });
  execFileSync("git", ["init"], { cwd: cfg.dataDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: cfg.dataDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@local"], { cwd: cfg.dataDir, stdio: "ignore" });

  const today = formatLocalDate(new Date());
  const ai = new MockAiClient(cfg, async (opts) => {
    if (!opts.userPrompt.includes("## 编辑任务")) {
      return {
        summary: "批量更新两篇文档",
        tasks: [
          {
            mode: "create",
            targetPath: "digest/projects/alpha.md",
            sourceDailyPaths: [`daily/${today}/multi-topic.md`],
            reason: "新增 Alpha 进展",
          },
          {
            mode: "create",
            targetPath: "digest/projects/beta.md",
            sourceDailyPaths: [`daily/${today}/multi-topic.md`],
            reason: "新增 Beta 进展",
          },
        ],
      };
    }

    if (opts.userPrompt.includes("digest/projects/alpha.md")) {
      return {
        changed: true,
        changeSummary: "补充 Alpha 管线细节。",
        name: "Alpha 项目",
        description: "Alpha 摘要",
        kind: "project-convention",
        project: "Alpha",
        tags: ["alpha"],
        body: `Alpha 正文内容。\n\n## Sources\n- [[daily/${today}/multi-topic.md]]`,
      };
    }

    return {
      changed: true,
      changeSummary: "补充 Beta 调度配置；\n并记录端口约定。",
      name: "Beta 项目",
      description: "Beta 摘要",
      kind: "project-convention",
      project: "Beta",
      tags: ["beta"],
      body: `Beta 正文内容。\n\n## Sources\n- [[daily/${today}/multi-topic.md]]`,
    };
  });

  const store = new MemoryStore(cfg, ai);
  const prevCi = process.env.CI;
  process.env.CI = "1";
  try {
    await store.writeDailyNote({
      relPath: `daily/${today}/multi-topic.md`,
      slug: "multi-topic",
      name: "双项目进展",
      description: "Alpha 与 Beta 更新",
      body: "今天同时推进了 Alpha 管线和 Beta 调度。",
      date: today,
    });

    const res = await runConsolidator(cfg, store, ai, { sinceDays: 2 });
    assert.deepEqual(res.changedPaths, [
      "digest/projects/alpha.md",
      "digest/projects/beta.md",
    ]);
    assert.deepEqual(res.changes, [
      { path: "digest/projects/alpha.md", summary: "补充 Alpha 管线细节。" },
      { path: "digest/projects/beta.md", summary: "补充 Beta 调度配置；\n并记录端口约定。" },
    ]);
    assert.equal(res.summary, "补充 Alpha 管线细节；补充 Beta 调度配置；\n并记录端口约定");
    assert.ok(!res.summary.includes("。；"));
    assert.equal(res.gitCommitted, true);

    const changelogPath = path.join(cfg.stateDir, "changelog.log");
    const logContent = fs.readFileSync(changelogPath, "utf8");
    assert.match(logContent, /Personal Memory 长期摘要已更新/);
    assert.ok(logContent.includes("- digest/projects/alpha.md: 补充 Alpha 管线细节。"));
    assert.ok(logContent.includes("- digest/projects/beta.md: 补充 Beta 调度配置； 并记录端口约定。"));
    assert.ok(!logContent.includes("Files:"));

    const commitMsg = execFileSync("git", ["log", "-1", "--pretty=%B"], {
      cwd: cfg.dataDir,
      encoding: "utf8",
    });
    const [subjectLine, ...restLines] = commitMsg.trim().split(/\r?\n/);
    assert.equal(subjectLine, "memory(digest): 更新 2 篇长期摘要");
    const bodyText = restLines.join("\n");
    assert.ok(bodyText.includes("- digest/projects/alpha.md: 补充 Alpha 管线细节。"));
    assert.ok(bodyText.includes("- digest/projects/beta.md: 补充 Beta 调度配置；"));

    // Backward compatibility checks for appendChangelog without changes
    const legacyCfg = loadConfig(tmp);
    legacyCfg.stateDir = path.join(tmp, "legacy-state");
    appendChangelog(legacyCfg, "无变更标题", "无变更说明");
    appendChangelog(legacyCfg, "旧版变更标题", "旧版摘要", [
      "digest/projects/alpha.md",
      "digest/projects/beta.md",
    ]);
    const legacyLog = fs.readFileSync(
      path.join(legacyCfg.stateDir, "changelog.log"),
      "utf8"
    );
    assert.ok(legacyLog.includes("无变更说明\n\n"));
    assert.ok(
      legacyLog.includes(
        "旧版摘要\nFiles: digest/projects/alpha.md, digest/projects/beta.md"
      )
    );
  } finally {
    if (prevCi === undefined) {
      delete process.env.CI;
    } else {
      process.env.CI = prevCi;
    }
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("runConsolidator isolates Stage 2 task failures and logs Stage 1 / partial failures to changelog.log", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmem-consolidate-fail-"));
  const cfg = loadConfig(tmp);
  cfg.dataDir = path.join(tmp, "data");
  cfg.stateDir = path.join(tmp, "state");
  cfg.promptsDir = path.resolve(process.cwd(), "prompts");
  cfg.consolidator.autoGitCommit = true;
  cfg.consolidator.notifyOnChange = true;
  cfg.consolidator.overviewReviewDays = 0;

  fs.mkdirSync(cfg.dataDir, { recursive: true });
  execFileSync("git", ["init"], { cwd: cfg.dataDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: cfg.dataDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@local"], { cwd: cfg.dataDir, stdio: "ignore" });

  const today = formatLocalDate(new Date());
  const aiPartial = new MockAiClient(cfg, async (opts) => {
    if (!opts.userPrompt.includes("## 编辑任务")) {
      return {
        summary: "测试部分失败",
        tasks: [
          {
            mode: "create",
            targetPath: "digest/projects/good-doc.md",
            sourceDailyPaths: [`daily/${today}/mixed.md`],
            reason: "更新 good-doc",
          },
          {
            mode: "create",
            targetPath: "digest/projects/bad-doc.md",
            sourceDailyPaths: [`daily/${today}/mixed.md`],
            reason: "更新 bad-doc",
          },
        ],
      };
    }

    if (opts.userPrompt.includes("digest/projects/bad-doc.md")) {
      throw new SyntaxError("Unterminated string in JSON at position 646");
    }

    return {
      changed: true,
      changeSummary: "成功写入 good-doc。",
      name: "Good Doc",
      description: "Good summary",
      kind: "project-convention",
      project: "Good",
      tags: ["good"],
      body: `Good body.\n\n## Sources\n- [[daily/${today}/mixed.md]]`,
    };
  });

  const store = new MemoryStore(cfg, aiPartial);
  const prevCi = process.env.CI;
  process.env.CI = "1";
  try {
    await store.writeDailyNote({
      relPath: `daily/${today}/mixed.md`,
      slug: "mixed",
      name: "混合记录",
      description: "good + bad",
      body: "记录了一条正常内容和一条会触发异常的内容。",
      date: today,
    });

    const partialRes = await runConsolidator(cfg, store, aiPartial, { sinceDays: 2 });
    assert.deepEqual(partialRes.changedPaths, ["digest/projects/good-doc.md"]);
    assert.equal(partialRes.failedTasks.length, 1);
    assert.equal(partialRes.failedTasks[0].path, "digest/projects/bad-doc.md");
    assert.match(partialRes.failedTasks[0].error, /Unterminated string in JSON/);
    assert.equal(partialRes.gitCommitted, true);

    const changelogPath = path.join(cfg.stateDir, "changelog.log");
    const logAfterPartial = fs.readFileSync(changelogPath, "utf8");
    assert.match(logAfterPartial, /Personal Memory 长期摘要已更新（部分失败）/);
    assert.ok(logAfterPartial.includes("失败：digest/projects/bad-doc.md（Unterminated string in JSON at position 646）"));
    assert.ok(logAfterPartial.includes("- digest/projects/good-doc.md: 成功写入 good-doc。"));

    const aiStage1Fail = new MockAiClient(cfg, async () => {
      throw new SyntaxError("Unexpected end of JSON input");
    });
    await assert.rejects(() => runConsolidator(cfg, store, aiStage1Fail, { sinceDays: 2 }));
    const logAfterStage1 = fs.readFileSync(changelogPath, "utf8");
    assert.match(logAfterStage1, /Personal Memory 自动整理（失败）/);
    assert.ok(logAfterStage1.includes("第一阶段规划失败：Unexpected end of JSON input"));
  } finally {
    if (prevCi === undefined) {
      delete process.env.CI;
    } else {
      process.env.CI = prevCi;
    }
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
