import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  AiClient,
  extractJsonObject,
  isDailyQuotaError,
  nextPacificMidnightMs,
} from "../ai-client.js";
import { loadConfig } from "../config.js";

function withTempProject(
  envContent: string,
  fn: (dir: string) => Promise<void> | void
): Promise<void> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmem-ai-test-"));
  fs.writeFileSync(path.join(tmp, ".env"), envContent, "utf8");
  return Promise.resolve(fn(tmp)).finally(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });
}

function makeGeminiUrlInfo(url: string): { model: string; key: string; action: string } {
  const parsed = new URL(url);
  const match = parsed.pathname.match(/\/models\/([^:]+):([a-zA-Z0-9_]+)$/);
  return {
    model: match ? decodeURIComponent(match[1]) : "",
    action: match ? match[2] : "",
    key: parsed.searchParams.get("key") ?? "",
  };
}

test("loadConfig reads paid fallback settings and inherits EMBEDDING_PAID_API_KEY for gemini", async () => {
  await withTempProject(
    [
      "LLM_PROVIDER=gemini",
      "LLM_API_KEY=free-key-123",
      "LLM_MODEL=gemini-4-hydrogen",
      "LLM_FALLBACK_MODEL=gemini-3.8-flash",
      "LLM_PAID_API_KEY=paid-key-456",
      "LLM_PAID_MODEL=gemini-3.5-flash-lite",
      "LLM_PAID_FALLBACK_MODEL=gemini-3.8-flash",
      "EMBEDDING_PROVIDER=gemini",
      "EMBEDDING_API_KEY=free-emb-key",
      "EMBEDDING_MODEL=gemini-embedding-2",
    ].join("\n"),
    (dir) => {
      const cfg = loadConfig(dir);
      assert.equal(cfg.llm.apiKey, "free-key-123");
      assert.equal(cfg.llm.paidApiKey, "paid-key-456");
      assert.equal(cfg.llm.paidModel, "gemini-3.5-flash-lite");
      assert.equal(cfg.llm.paidFallbackModel, "gemini-3.8-flash");
      assert.equal(cfg.embedding.apiKey, "free-emb-key");
      assert.equal(cfg.embedding.paidApiKey, "paid-key-456");
    }
  );

  await withTempProject(
    [
      "LLM_PROVIDER=gemini",
      "LLM_API_KEY=free-key-123",
      "LLM_PAID_API_KEY=paid-key-456",
      "EMBEDDING_PROVIDER=gemini",
      "EMBEDDING_PAID_API_KEY=custom-paid-emb-key",
    ].join("\n"),
    (dir) => {
      const cfg = loadConfig(dir);
      assert.equal(cfg.embedding.paidApiKey, "custom-paid-emb-key");
    }
  );
});

test("nextPacificMidnightMs computes PST (winter) and PDT (summer) midnight + 2m accurately", () => {
  // 2026-11-25 14:30:00+08:00 == 2026-11-25 06:30:00Z == 2026-11-24 22:30:00 PST (UTC-8)
  const pstNow = Date.parse("2026-11-25T06:30:00.000Z");
  const pstReset = nextPacificMidnightMs(pstNow);
  assert.equal(new Date(pstReset).toISOString(), "2026-11-25T08:02:00.000Z");

  // 2026-07-15 10:00:00Z == 2026-07-15 03:00:00 PDT (UTC-7)
  const pdtNow = Date.parse("2026-07-15T10:00:00.000Z");
  const pdtReset = nextPacificMidnightMs(pdtNow);
  assert.equal(new Date(pdtReset).toISOString(), "2026-07-16T07:02:00.000Z");

  assert.equal(
    isDailyQuotaError(429, '{"error":{"message":"GenerateRequestsPerDayPerProjectPerModel-FreeTier"}}'),
    true
  );
  assert.equal(isDailyQuotaError(429, '{"error":{"message":"RPM exceeded"}}'), false);
  assert.equal(isDailyQuotaError(503, "PerDay"), false);
});

test("completeJson falls back in order free:primary -> free:fallback -> paid:primary -> paid:fallback", async () => {
  await withTempProject(
    [
      "LLM_PROVIDER=gemini",
      "LLM_API_KEY=free-secret-key",
      "LLM_MODEL=gemini-4-hydrogen",
      "LLM_FALLBACK_MODEL=gemini-3.8-flash",
      "LLM_PAID_API_KEY=paid-secret-key",
      "LLM_PAID_MODEL=gemini-4-hydrogen",
      "LLM_PAID_FALLBACK_MODEL=gemini-3.8-flash",
    ].join("\n"),
    async (dir) => {
      const cfg = loadConfig(dir);
      const calls: Array<{ model: string; key: string }> = [];
      const mockFetch: typeof fetch = async (input) => {
        const info = makeGeminiUrlInfo(String(input));
        calls.push({ model: info.model, key: info.key });

        if (info.key === "free-secret-key" && info.model === "gemini-4-hydrogen") {
          return new Response("busy", { status: 503 });
        }
        if (info.key === "free-secret-key" && info.model === "gemini-3.8-flash") {
          return new Response("rpm limit", { status: 429 });
        }
        if (info.key === "paid-secret-key" && info.model === "gemini-4-hydrogen") {
          return new Response("paid primary busy", { status: 503 });
        }
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: JSON.stringify({ ok: true, used: info.model }) }] } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      };

      const ai = new AiClient(cfg, {
        fetchFn: mockFetch,
        sleepFn: async () => {
          throw new Error("LLM fallback must not sleep/retry");
        },
      });
      const res = await ai.completeJson<{ ok: boolean; used: string }>({
        systemPrompt: "sys",
        userPrompt: "usr",
      });

      assert.deepEqual(res, { ok: true, used: "gemini-3.8-flash" });
      assert.deepEqual(calls, [
        { model: "gemini-4-hydrogen", key: "free-secret-key" },
        { model: "gemini-3.8-flash", key: "free-secret-key" },
        { model: "gemini-4-hydrogen", key: "paid-secret-key" },
        { model: "gemini-3.8-flash", key: "paid-secret-key" },
      ]);
    }
  );
});

test("daily quota fails fast without retry, persists hashed cooldown state, and expires after Pacific midnight", async () => {
  await withTempProject(
    [
      "LLM_PROVIDER=gemini",
      "LLM_API_KEY=free-secret-key-xyz",
      "LLM_MODEL=gemini-4-hydrogen",
      "LLM_FALLBACK_MODEL=gemini-3.8-flash",
      "LLM_PAID_API_KEY=paid-secret-key-abc",
      "LLM_PAID_MODEL=gemini-3.5-flash-lite",
      "LLM_PAID_FALLBACK_MODEL=",
    ].join("\n"),
    async (dir) => {
      const cfg = loadConfig(dir);
      let nowMs = Date.parse("2026-11-25T06:30:00.000Z"); // 22:30 PST Nov 24
      const calls: Array<{ model: string; key: string }> = [];

      const mockFetch: typeof fetch = async (input) => {
        const info = makeGeminiUrlInfo(String(input));
        calls.push({ model: info.model, key: info.key });

        if (info.key === "free-secret-key-xyz" && nowMs < Date.parse("2026-11-25T08:02:00.000Z")) {
          return new Response(
            JSON.stringify({
              error: {
                code: 429,
                message: "Quota exceeded for quota metric 'GenerateRequestsPerDayPerProjectPerModel-FreeTier'",
              },
            }),
            { status: 429 }
          );
        }

        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: JSON.stringify({ key: info.key, model: info.model }) }] } }],
          }),
          { status: 200 }
        );
      };

      const ai1 = new AiClient(cfg, {
        fetchFn: mockFetch,
        nowFn: () => nowMs,
        sleepFn: async () => {
          throw new Error("Daily quota error must not sleep/retry");
        },
      });

      const first = await ai1.completeJson<{ key: string; model: string }>({
        systemPrompt: "s",
        userPrompt: "u",
      });
      assert.deepEqual(first, {
        key: "paid-secret-key-abc",
        model: "gemini-3.5-flash-lite",
      });
      // Each free route is tried exactly once (0 retries on daily quota).
      assert.deepEqual(calls, [
        { model: "gemini-4-hydrogen", key: "free-secret-key-xyz" },
        { model: "gemini-3.8-flash", key: "free-secret-key-xyz" },
        { model: "gemini-3.5-flash-lite", key: "paid-secret-key-abc" },
      ]);

      const statePath = path.join(cfg.stateDir, "ai-quota-state.json");
      assert.equal(fs.existsSync(statePath), true);
      const rawState = fs.readFileSync(statePath, "utf8");
      assert.equal(rawState.includes("free-secret-key-xyz"), false);
      assert.equal(rawState.includes("paid-secret-key-abc"), false);

      // A fresh AiClient instance before Pacific midnight skips both cooled-down free routes.
      calls.length = 0;
      const ai2 = new AiClient(cfg, {
        fetchFn: mockFetch,
        nowFn: () => nowMs,
        sleepFn: async () => {},
      });
      const second = await ai2.completeJson<{ key: string; model: string }>({
        systemPrompt: "s",
        userPrompt: "u",
      });
      assert.deepEqual(second, {
        key: "paid-secret-key-abc",
        model: "gemini-3.5-flash-lite",
      });
      assert.deepEqual(calls, [
        { model: "gemini-3.5-flash-lite", key: "paid-secret-key-abc" },
      ]);

      // After 00:02 PST (08:02Z), cooldown expires and free primary is used again.
      nowMs = Date.parse("2026-11-25T08:03:00.000Z");
      calls.length = 0;
      const ai3 = new AiClient(cfg, {
        fetchFn: mockFetch,
        nowFn: () => nowMs,
        sleepFn: async () => {},
      });
      const third = await ai3.completeJson<{ key: string; model: string }>({
        systemPrompt: "s",
        userPrompt: "u",
      });
      assert.deepEqual(third, {
        key: "free-secret-key-xyz",
        model: "gemini-4-hydrogen",
      });
      assert.deepEqual(calls, [
        { model: "gemini-4-hydrogen", key: "free-secret-key-xyz" },
      ]);
    }
  );
});

test("embed falls back from free key to paid key with same model and respects cooldown", async () => {
  await withTempProject(
    [
      "LLM_PROVIDER=gemini",
      "LLM_API_KEY=free-key",
      "LLM_PAID_API_KEY=paid-key",
      "EMBEDDING_PROVIDER=gemini",
      "EMBEDDING_MODEL=gemini-embedding-2",
    ].join("\n"),
    async (dir) => {
      const cfg = loadConfig(dir);
      const nowMs = Date.parse("2026-11-25T06:30:00.000Z");
      const calls: Array<{ model: string; key: string }> = [];

      const mockFetch: typeof fetch = async (input) => {
        const info = makeGeminiUrlInfo(String(input));
        calls.push({ model: info.model, key: info.key });
        if (info.key === "free-key") {
          return new Response("EmbedRequestsPerDay exceeded", { status: 429 });
        }
        return new Response(
          JSON.stringify({ embedding: { values: [0.1, 0.2, 0.3] } }),
          { status: 200 }
        );
      };

      const ai1 = new AiClient(cfg, {
        fetchFn: mockFetch,
        nowFn: () => nowMs,
        sleepFn: async () => {},
      });
      const vec1 = await ai1.embed("hello memory");
      assert.ok(vec1);
      assert.equal(vec1.length, 3);
      assert.deepEqual(calls, [
        { model: "gemini-embedding-2", key: "free-key" },
        { model: "gemini-embedding-2", key: "paid-key" },
      ]);

      calls.length = 0;
      const ai2 = new AiClient(cfg, {
        fetchFn: mockFetch,
        nowFn: () => nowMs,
        sleepFn: async () => {},
      });
      const vec2 = await ai2.embed("second query");
      assert.ok(vec2);
      assert.deepEqual(calls, [{ model: "gemini-embedding-2", key: "paid-key" }]);
    }
  );
});

test("completeJson does not fall back to paid tier when 200 OK response contains invalid JSON", async () => {
  await withTempProject(
    [
      "LLM_PROVIDER=gemini",
      "LLM_API_KEY=free-key",
      "LLM_MODEL=gemini-4-hydrogen",
      "LLM_FALLBACK_MODEL=gemini-3.8-flash",
      "LLM_PAID_API_KEY=paid-key",
    ].join("\n"),
    async (dir) => {
      const cfg = loadConfig(dir);
      const calls: Array<{ model: string; key: string }> = [];
      const mockFetch: typeof fetch = async (input) => {
        const info = makeGeminiUrlInfo(String(input));
        calls.push({ model: info.model, key: info.key });
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: "not valid json {" }] } }],
          }),
          { status: 200 }
        );
      };

      const ai = new AiClient(cfg, {
        fetchFn: mockFetch,
        sleepFn: async () => {},
      });
      await assert.rejects(() =>
        ai.completeJson({ systemPrompt: "s", userPrompt: "u" })
      );
      assert.deepEqual(calls, [{ model: "gemini-4-hydrogen", key: "free-key" }]);
    }
  );
});

test("transient 503 cools down route for 10 minutes and skips it on subsequent calls until expiry", async () => {
  await withTempProject(
    [
      "LLM_PROVIDER=gemini",
      "LLM_API_KEY=free-secret-key",
      "LLM_MODEL=gemini-4-hydrogen",
      "LLM_FALLBACK_MODEL=gemini-3.8-flash",
    ].join("\n"),
    async (dir) => {
      const cfg = loadConfig(dir);
      let nowMs = Date.parse("2026-11-26T07:00:00.000Z");
      let primaryBusy = true;
      const calls: Array<{ model: string; key: string }> = [];

      const mockFetch: typeof fetch = async (input) => {
        const info = makeGeminiUrlInfo(String(input));
        calls.push({ model: info.model, key: info.key });
        if (info.model === "gemini-4-hydrogen" && primaryBusy) {
          return new Response("busy", { status: 503 });
        }
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: JSON.stringify({ model: info.model }) }] } }],
          }),
          { status: 200 }
        );
      };

      const noSleep = async () => {
        throw new Error("Transient 503 must not sleep/retry");
      };

      const ai1 = new AiClient(cfg, {
        fetchFn: mockFetch,
        nowFn: () => nowMs,
        sleepFn: noSleep,
      });
      const first = await ai1.completeJson<{ model: string }>({
        systemPrompt: "s",
        userPrompt: "u",
      });
      assert.deepEqual(first, { model: "gemini-3.8-flash" });
      assert.deepEqual(calls, [
        { model: "gemini-4-hydrogen", key: "free-secret-key" },
        { model: "gemini-3.8-flash", key: "free-secret-key" },
      ]);

      const statePath = path.join(cfg.stateDir, "ai-quota-state.json");
      assert.equal(fs.existsSync(statePath), true);
      const rawState = fs.readFileSync(statePath, "utf8");
      assert.equal(rawState.includes("free-secret-key"), false);
      const parsedState = JSON.parse(rawState) as {
        cooldowns: Record<string, { cooldownUntilMs: number; reason: string }>;
      };
      const entries = Object.values(parsedState.cooldowns);
      assert.equal(entries.length, 1);
      assert.equal(entries[0].reason, "service-unavailable");
      assert.equal(entries[0].cooldownUntilMs, nowMs + 10 * 60_000);

      // Six minutes later, free:gemini-4-hydrogen is still cooled down and skipped.
      nowMs += 6 * 60_000;
      primaryBusy = false;
      calls.length = 0;
      const ai2 = new AiClient(cfg, {
        fetchFn: mockFetch,
        nowFn: () => nowMs,
        sleepFn: noSleep,
      });
      const second = await ai2.completeJson<{ model: string }>({
        systemPrompt: "s",
        userPrompt: "u",
      });
      assert.deepEqual(second, { model: "gemini-3.8-flash" });
      assert.deepEqual(calls, [{ model: "gemini-3.8-flash", key: "free-secret-key" }]);

      // After 11 minutes total, the transient cooldown expires and primary is tried again.
      nowMs += 5 * 60_000;
      calls.length = 0;
      const ai3 = new AiClient(cfg, {
        fetchFn: mockFetch,
        nowFn: () => nowMs,
        sleepFn: noSleep,
      });
      const third = await ai3.completeJson<{ model: string }>({
        systemPrompt: "s",
        userPrompt: "u",
      });
      assert.deepEqual(third, { model: "gemini-4-hydrogen" });
      assert.deepEqual(calls, [{ model: "gemini-4-hydrogen", key: "free-secret-key" }]);
    }
  );
});

test("last paid fallback route fails fast with 0 retries when all routes return 503", async () => {
  await withTempProject(
    [
      "LLM_PROVIDER=gemini",
      "LLM_API_KEY=free-key",
      "LLM_MODEL=gemini-4-hydrogen",
      "LLM_FALLBACK_MODEL=gemini-3.8-flash",
      "LLM_PAID_API_KEY=paid-key",
      "LLM_PAID_MODEL=gemini-4-hydrogen",
      "LLM_PAID_FALLBACK_MODEL=gemini-3.8-flash",
    ].join("\n"),
    async (dir) => {
      const cfg = loadConfig(dir);
      const calls: Array<{ model: string; key: string }> = [];
      const mockFetch: typeof fetch = async (input) => {
        const info = makeGeminiUrlInfo(String(input));
        calls.push({ model: info.model, key: info.key });
        return new Response("overloaded", { status: 503 });
      };

      const ai = new AiClient(cfg, {
        fetchFn: mockFetch,
        sleepFn: async () => {
          throw new Error("Last paid fallback must not sleep/retry");
        },
      });
      await assert.rejects(
        () => ai.completeJson({ systemPrompt: "s", userPrompt: "u" }),
        /503/
      );
      assert.deepEqual(calls, [
        { model: "gemini-4-hydrogen", key: "free-key" },
        { model: "gemini-3.8-flash", key: "free-key" },
        { model: "gemini-4-hydrogen", key: "paid-key" },
        { model: "gemini-3.8-flash", key: "paid-key" },
      ]);
    }
  );
});

test("transient 503 on daily-quota cooled-down route does not shorten daily-quota cooldown", async () => {
  await withTempProject(
    [
      "LLM_PROVIDER=gemini",
      "LLM_API_KEY=free-only-key",
      "LLM_MODEL=gemini-4-hydrogen",
      "LLM_FALLBACK_MODEL=",
    ].join("\n"),
    async (dir) => {
      const cfg = loadConfig(dir);
      const initialNowMs = Date.parse("2026-11-26T07:00:00.000Z");
      let nowMs = initialNowMs;
      let statusToReturn = 429;

      const mockFetch: typeof fetch = async () => {
        if (statusToReturn === 429) {
          return new Response(
            JSON.stringify({
              error: {
                code: 429,
                message: "GenerateRequestsPerDayPerProjectPerModel-FreeTier",
              },
            }),
            { status: 429 }
          );
        }
        return new Response("busy", { status: 503 });
      };

      const ai = new AiClient(cfg, {
        fetchFn: mockFetch,
        nowFn: () => nowMs,
        sleepFn: async () => {
          throw new Error("Must not sleep/retry");
        },
      });

      await assert.rejects(() => ai.completeJson({ systemPrompt: "s", userPrompt: "u" }));
      const expectedDailyUntilMs = nextPacificMidnightMs(initialNowMs);

      // Next call hits last-resort route and gets 503; daily-quota cooldown must remain intact.
      nowMs += 60_000;
      statusToReturn = 503;
      await assert.rejects(() => ai.completeJson({ systemPrompt: "s", userPrompt: "u" }));

      const statePath = path.join(cfg.stateDir, "ai-quota-state.json");
      const parsedState = JSON.parse(fs.readFileSync(statePath, "utf8")) as {
        cooldowns: Record<string, { cooldownUntilMs: number; reason: string }>;
      };
      const entries = Object.values(parsedState.cooldowns);
      assert.equal(entries.length, 1);
      assert.equal(entries[0].reason, "daily-quota");
      assert.equal(entries[0].cooldownUntilMs, expectedDailyUntilMs);
    }
  );
});

test("embed retries once on transient error on free route without falling back to paid, and twice on final route", async () => {
  await withTempProject(
    [
      "LLM_PROVIDER=gemini",
      "LLM_API_KEY=free-key",
      "LLM_PAID_API_KEY=paid-key",
      "EMBEDDING_PROVIDER=gemini",
      "EMBEDDING_MODEL=gemini-embedding-2",
    ].join("\n"),
    async (dir) => {
      const cfg = loadConfig(dir);
      const calls: Array<{ key: string }> = [];
      let sleeps = 0;

      // Case 1: free route fails once with network error, then succeeds on retry (0 paid calls).
      let freeAttempt = 0;
      const aiFree = new AiClient(cfg, {
        fetchFn: async (input) => {
          const info = makeGeminiUrlInfo(String(input));
          calls.push({ key: info.key });
          if (info.key === "free-key") {
            freeAttempt++;
            if (freeAttempt === 1) {
              throw new Error("socket hang up");
            }
          }
          return new Response(
            JSON.stringify({ embedding: { values: [0.25, 0.5] } }),
            { status: 200 }
          );
        },
        sleepFn: async () => {
          sleeps++;
        },
      });
      const vecFree = await aiFree.embed("transient glitch");
      assert.deepEqual(Array.from(vecFree ?? []), [0.25, 0.5]);
      assert.deepEqual(calls, [{ key: "free-key" }, { key: "free-key" }]);
      assert.equal(sleeps, 1);

      // Case 2: free route stays 503 (2 attempts -> fails over to paid), paid final route retries twice and succeeds on 3rd attempt.
      calls.length = 0;
      sleeps = 0;
      let paidAttempt = 0;
      const aiPaid = new AiClient(cfg, {
        fetchFn: async (input) => {
          const info = makeGeminiUrlInfo(String(input));
          calls.push({ key: info.key });
          if (info.key === "free-key") {
            return new Response("busy", { status: 503 });
          }
          paidAttempt++;
          if (paidAttempt <= 2) {
            return new Response("paid busy", { status: 503 });
          }
          return new Response(
            JSON.stringify({ embedding: { values: [0.75, 0.5] } }),
            { status: 200 }
          );
        },
        sleepFn: async () => {
          sleeps++;
        },
      });
      const vecPaid = await aiPaid.embed("final route retry");
      assert.deepEqual(Array.from(vecPaid ?? []), [0.75, 0.5]);
      assert.deepEqual(calls, [
        { key: "free-key" },
        { key: "free-key" },
        { key: "paid-key" },
        { key: "paid-key" },
        { key: "paid-key" },
      ]);
      assert.equal(sleeps, 3);
    }
  );
});

test("extractJsonObject handles raw JSON and outer-fenced JSON containing inner markdown code fences", () => {
  const innerBody =
    "规范如下：\n\n```text\n16:9 slide layout\n```\n\n示例：\n\n```json\n{\"inner\": 1}\n```";
  const rawJson = JSON.stringify({
    changed: true,
    changeSummary: "包含内嵌代码块",
    body: innerBody,
  });

  const parsedRaw = extractJsonObject<{ changed: boolean; body: string }>(rawJson);
  assert.equal(parsedRaw.changed, true);
  assert.equal(parsedRaw.body, innerBody);

  const outerFenced = "```json\n" + rawJson + "\n```";
  const parsedOuter = extractJsonObject<{ changed: boolean; body: string }>(outerFenced);
  assert.equal(parsedOuter.changed, true);
  assert.equal(parsedOuter.body, innerBody);

  assert.throws(() => extractJsonObject("not valid json {"));
});

test("network errors and timeouts cool down route for 5 minutes and deduplicate skip logs per client", async () => {
  await withTempProject(
    [
      "LLM_PROVIDER=gemini",
      "LLM_API_KEY=free-net-key",
      "LLM_MODEL=gemini-4-hydrogen",
      "LLM_FALLBACK_MODEL=gemini-3.8-flash",
    ].join("\n"),
    async (dir) => {
      const cfg = loadConfig(dir);
      let nowMs = Date.parse("2026-12-09T02:00:00.000Z");
      let primaryShouldThrow = true;
      const calls: Array<{ model: string }> = [];

      const mockFetch: typeof fetch = async (input) => {
        const info = makeGeminiUrlInfo(String(input));
        calls.push({ model: info.model });
        if (info.model === "gemini-4-hydrogen" && primaryShouldThrow) {
          throw new Error("fetch failed");
        }
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: JSON.stringify({ model: info.model }) }] } }],
          }),
          { status: 200 }
        );
      };

      const ai = new AiClient(cfg, {
        fetchFn: mockFetch,
        nowFn: () => nowMs,
        sleepFn: async () => {
          throw new Error("LLM network error must not sleep/retry");
        },
      });

      const warnMessages: string[] = [];
      const origWarn = console.warn;
      console.warn = (...args: unknown[]) => {
        warnMessages.push(args.map(String).join(" "));
      };
      try {
        // First call fails on primary -> cools down for 5 minutes -> falls back to fallback model.
        const r1 = await ai.completeJson<{ model: string }>({ systemPrompt: "s", userPrompt: "u" });
        assert.deepEqual(r1, { model: "gemini-3.8-flash" });

        const statePath = path.join(cfg.stateDir, "ai-quota-state.json");
        const parsedState = JSON.parse(fs.readFileSync(statePath, "utf8")) as {
          cooldowns: Record<string, { cooldownUntilMs: number; reason: string }>;
        };
        const entries = Object.values(parsedState.cooldowns);
        assert.equal(entries.length, 1);
        assert.equal(entries[0].reason, "network-error");
        assert.equal(entries[0].cooldownUntilMs, nowMs + 5 * 60_000);

        // Next three calls within cooldown skip primary, and emit only ONE "Skipping cooled-down" warning.
        nowMs += 60_000;
        calls.length = 0;
        for (let i = 0; i < 3; i++) {
          const res = await ai.completeJson<{ model: string }>({ systemPrompt: "s", userPrompt: "u" });
          assert.deepEqual(res, { model: "gemini-3.8-flash" });
        }
        assert.deepEqual(calls, [
          { model: "gemini-3.8-flash" },
          { model: "gemini-3.8-flash" },
          { model: "gemini-3.8-flash" },
        ]);
        const skipWarnings = warnMessages.filter((m) => m.includes("Skipping cooled-down"));
        assert.equal(skipWarnings.length, 1);

        // After 5 minutes, cooldown expires and primary is retried and succeeds.
        nowMs += 5 * 60_000;
        primaryShouldThrow = false;
        calls.length = 0;
        const rAfter = await ai.completeJson<{ model: string }>({ systemPrompt: "s", userPrompt: "u" });
        assert.deepEqual(rAfter, { model: "gemini-4-hydrogen" });
        assert.deepEqual(calls, [{ model: "gemini-4-hydrogen" }]);
      } finally {
        console.warn = origWarn;
      }

      // Verify llmTimeoutMs aborts hanging fetch, falls back, and records network-error cooldown.
      fs.rmSync(path.join(cfg.stateDir, "ai-quota-state.json"), { force: true });
      const timeoutCalls: Array<{ model: string; hasSignal: boolean }> = [];
      const timeoutAi = new AiClient(cfg, {
        nowFn: () => nowMs,
        llmTimeoutMs: 25,
        sleepFn: async () => {},
        fetchFn: (input, init) => {
          const info = makeGeminiUrlInfo(String(input));
          timeoutCalls.push({ model: info.model, hasSignal: Boolean(init?.signal) });
          if (info.model === "gemini-4-hydrogen") {
            return new Promise<Response>((_resolve, reject) => {
              const sig = init?.signal;
              if (!sig) {
                reject(new Error("Missing abort signal"));
                return;
              }
              if (sig.aborted) {
                reject(sig.reason ?? new Error("Aborted"));
                return;
              }
              sig.addEventListener("abort", () => {
                reject(sig.reason ?? new Error("The operation was aborted due to timeout"));
              });
            });
          }
          return Promise.resolve(
            new Response(
              JSON.stringify({
                candidates: [{ content: { parts: [{ text: JSON.stringify({ model: info.model }) }] } }],
              }),
              { status: 200 }
            )
          );
        },
      });

      const rTimeout = await timeoutAi.completeJson<{ model: string }>({
        systemPrompt: "s",
        userPrompt: "u",
      });
      assert.deepEqual(rTimeout, { model: "gemini-3.8-flash" });
      assert.deepEqual(timeoutCalls, [
        { model: "gemini-4-hydrogen", hasSignal: true },
        { model: "gemini-3.8-flash", hasSignal: true },
      ]);
      const timeoutState = JSON.parse(
        fs.readFileSync(path.join(cfg.stateDir, "ai-quota-state.json"), "utf8")
      ) as { cooldowns: Record<string, { reason: string }> };
      assert.equal(Object.values(timeoutState.cooldowns)[0].reason, "network-error");
    }
  );
});

test("completeJson retries same route when jsonParseRetries > 0 without falling back to paid tier", async () => {
  await withTempProject(
    [
      "LLM_PROVIDER=gemini",
      "LLM_API_KEY=free-key",
      "LLM_MODEL=gemini-4-hydrogen",
      "LLM_FALLBACK_MODEL=gemini-3.8-flash",
      "LLM_PAID_API_KEY=paid-key",
    ].join("\n"),
    async (dir) => {
      const cfg = loadConfig(dir);
      const calls: Array<{ model: string; key: string }> = [];
      let attempt = 0;
      const aiRecover = new AiClient(cfg, {
        fetchFn: async (input) => {
          const info = makeGeminiUrlInfo(String(input));
          calls.push({ model: info.model, key: info.key });
          attempt++;
          const text =
            attempt === 1
              ? '{"broken": "unterminated'
              : JSON.stringify({ ok: true, attempt });
          return new Response(
            JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }),
            { status: 200 }
          );
        },
        sleepFn: async () => {},
      });

      const res = await aiRecover.completeJson<{ ok: boolean; attempt: number }>({
        systemPrompt: "s",
        userPrompt: "u",
        jsonParseRetries: 1,
      });
      assert.deepEqual(res, { ok: true, attempt: 2 });
      assert.deepEqual(calls, [
        { model: "gemini-4-hydrogen", key: "free-key" },
        { model: "gemini-4-hydrogen", key: "free-key" },
      ]);

      calls.length = 0;
      const aiAlwaysBroken = new AiClient(cfg, {
        fetchFn: async (input) => {
          const info = makeGeminiUrlInfo(String(input));
          calls.push({ model: info.model, key: info.key });
          return new Response(
            JSON.stringify({
              candidates: [{ content: { parts: [{ text: '{"broken": "still bad' }] } }],
            }),
            { status: 200 }
          );
        },
        sleepFn: async () => {},
      });

      await assert.rejects(() =>
        aiAlwaysBroken.completeJson({
          systemPrompt: "s",
          userPrompt: "u",
          jsonParseRetries: 1,
        })
      );
      assert.deepEqual(calls, [
        { model: "gemini-4-hydrogen", key: "free-key" },
        { model: "gemini-4-hydrogen", key: "free-key" },
      ]);
    }
  );
});
