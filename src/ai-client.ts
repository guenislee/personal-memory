import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "./config.js";

export interface JsonCompletionOptions {
  systemPrompt: string;
  userPrompt: string;
  temperature?: number;
  jsonParseRetries?: number;
}

export interface AiClientOptions {
  fetchFn?: typeof fetch;
  nowFn?: () => number;
  sleepFn?: (ms: number) => Promise<void>;
  llmTimeoutMs?: number;
  embedTimeoutMs?: number;
}

type RouteTier = "free" | "paid";
type RouteKind = "llm" | "embedding";

const TRANSIENT_UNAVAILABLE_COOLDOWN_MS = 10 * 60_000;
const TRANSIENT_NETWORK_COOLDOWN_MS = 5 * 60_000;
const TRANSIENT_RATE_LIMIT_COOLDOWN_MS = 65_000;
const DEFAULT_LLM_TIMEOUT_MS = 120_000;
const DEFAULT_EMBED_TIMEOUT_MS = 30_000;

interface ApiRoute {
  kind: RouteKind;
  tier: RouteTier;
  model: string;
  apiKey: string;
  baseUrl: string;
}

interface CooldownEntry {
  cooldownUntilMs: number;
  cooldownUntilIso: string;
  reason: string;
}

interface AiQuotaState {
  cooldowns: Record<string, CooldownEntry>;
}

class ApiRouteError extends Error {
  readonly status?: number;
  readonly isDailyQuota: boolean;
  readonly isNetworkError: boolean;
  readonly shouldFallback: boolean;

  constructor(
    message: string,
    opts: {
      status?: number;
      isDailyQuota: boolean;
      isNetworkError?: boolean;
      shouldFallback: boolean;
    }
  ) {
    super(message);
    this.name = "ApiRouteError";
    this.status = opts.status;
    this.isDailyQuota = opts.isDailyQuota;
    this.isNetworkError = Boolean(opts.isNetworkError);
    this.shouldFallback = opts.shouldFallback;
  }
}

export function isDailyQuotaError(status: number, bodyText: string): boolean {
  return status === 429 && /PerDay|per_day|RequestsPerDay|daily/i.test(bodyText);
}

function getTimeZoneParts(
  ms: number,
  timeZone: string
): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
} {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const map: Record<string, number> = {};
  for (const part of formatter.formatToParts(new Date(ms))) {
    if (part.type !== "literal") {
      map[part.type] = Number(part.value);
    }
  }
  return {
    year: map.year,
    month: map.month,
    day: map.day,
    hour: map.hour === 24 ? 0 : map.hour,
    minute: map.minute,
    second: map.second,
  };
}

export function nextPacificMidnightMs(nowMs: number): number {
  const tz = "America/Los_Angeles";
  const localNow = getTimeZoneParts(nowMs, tz);
  const tomorrowUtcRef = new Date(
    Date.UTC(localNow.year, localNow.month - 1, localNow.day + 1, 0, 0, 0)
  );
  const targetYear = tomorrowUtcRef.getUTCFullYear();
  const targetMonth = tomorrowUtcRef.getUTCMonth() + 1;
  const targetDay = tomorrowUtcRef.getUTCDate();
  const targetWallMs = Date.UTC(targetYear, targetMonth - 1, targetDay, 0, 0, 0);

  let guessMs = Date.UTC(targetYear, targetMonth - 1, targetDay, 8, 0, 0);
  for (let i = 0; i < 2; i++) {
    const observed = getTimeZoneParts(guessMs, tz);
    const observedWallMs = Date.UTC(
      observed.year,
      observed.month - 1,
      observed.day,
      observed.hour,
      observed.minute,
      observed.second
    );
    const delta = targetWallMs - observedWallMs;
    if (delta === 0) break;
    guessMs += delta;
  }

  // Add a 2-minute safety buffer past midnight Pacific Time.
  return guessMs + 120_000;
}

function routeStateKey(route: ApiRoute): string {
  const keyHash = crypto
    .createHash("sha256")
    .update(route.apiKey)
    .digest("hex")
    .slice(0, 8);
  return `${route.kind}:${route.tier}:${route.model}:${keyHash}`;
}

function isFallbackHttpStatus(status: number): boolean {
  return (
    status === 429 ||
    status >= 500 ||
    status === 401 ||
    status === 403 ||
    status === 404
  );
}

function isRetryableHttpStatus(status: number): boolean {
  return (
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504
  );
}

function deduplicateRoutes(routes: ApiRoute[]): ApiRoute[] {
  const seen = new Set<string>();
  const out: ApiRoute[] = [];
  for (const r of routes) {
    const key = `${r.apiKey}\0${r.baseUrl.replace(/\/+$/, "")}\0${r.model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

export class AiClient {
  private readonly fetchFn: typeof fetch;
  private readonly nowFn: () => number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly llmTimeoutMs: number;
  private readonly embedTimeoutMs: number;
  private readonly loggedCooldownSkips = new Map<string, number>();

  constructor(
    private readonly cfg: AppConfig,
    options?: AiClientOptions
  ) {
    this.fetchFn = options?.fetchFn ?? globalThis.fetch;
    this.nowFn = options?.nowFn ?? (() => Date.now());
    this.sleepFn =
      options?.sleepFn ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.llmTimeoutMs = options?.llmTimeoutMs ?? DEFAULT_LLM_TIMEOUT_MS;
    this.embedTimeoutMs = options?.embedTimeoutMs ?? DEFAULT_EMBED_TIMEOUT_MS;
  }

  get hasLlm(): boolean {
    return Boolean(this.cfg.llm.apiKey || this.cfg.llm.paidApiKey);
  }

  get hasEmbedding(): boolean {
    return (
      this.cfg.embedding.provider !== "none" &&
      Boolean(this.cfg.embedding.apiKey || this.cfg.embedding.paidApiKey)
    );
  }

  private get quotaStatePath(): string {
    return path.join(this.cfg.stateDir, "ai-quota-state.json");
  }

  private loadQuotaState(nowMs: number): AiQuotaState {
    try {
      if (!fs.existsSync(this.quotaStatePath)) return { cooldowns: {} };
      const parsed = JSON.parse(
        fs.readFileSync(this.quotaStatePath, "utf8")
      ) as Partial<AiQuotaState>;
      const rawCooldowns =
        parsed && typeof parsed.cooldowns === "object" && parsed.cooldowns
          ? parsed.cooldowns
          : {};
      const pruned: Record<string, CooldownEntry> = {};
      for (const [k, entry] of Object.entries(rawCooldowns)) {
        if (
          entry &&
          typeof entry.cooldownUntilMs === "number" &&
          entry.cooldownUntilMs > nowMs
        ) {
          pruned[k] = entry;
        }
      }
      return { cooldowns: pruned };
    } catch {
      return { cooldowns: {} };
    }
  }

  private saveQuotaState(state: AiQuotaState): void {
    try {
      fs.mkdirSync(this.cfg.stateDir, { recursive: true });
      const suffix = `${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
      const tmpPath = `${this.quotaStatePath}.${suffix}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), "utf8");
      fs.renameSync(tmpPath, this.quotaStatePath);
    } catch {
      // Never let quota state persistence break API requests.
    }
  }

  private recordCooldown(
    route: ApiRoute,
    untilMs: number,
    reason: string,
    nowMs: number
  ): string {
    const state = this.loadQuotaState(nowMs);
    const key = routeStateKey(route);
    const existing = state.cooldowns[key];
    if (existing && existing.cooldownUntilMs >= untilMs) {
      return existing.cooldownUntilIso;
    }
    const untilIso = new Date(untilMs).toISOString();
    state.cooldowns[key] = {
      cooldownUntilMs: untilMs,
      cooldownUntilIso: untilIso,
      reason,
    };
    this.saveQuotaState(state);
    return untilIso;
  }

  private recordErrorCooldown(
    route: ApiRoute,
    err: ApiRouteError,
    nowMs: number
  ): { cooldownIso: string; label: string } | undefined {
    if (err.isDailyQuota) {
      return {
        cooldownIso: this.recordCooldown(
          route,
          nextPacificMidnightMs(nowMs),
          "daily-quota",
          nowMs
        ),
        label: "hit daily quota",
      };
    }
    if (err.status === 429) {
      return {
        cooldownIso: this.recordCooldown(
          route,
          nowMs + TRANSIENT_RATE_LIMIT_COOLDOWN_MS,
          "rate-limit",
          nowMs
        ),
        label: "hit rate limit (429)",
      };
    }
    if (err.status === 502 || err.status === 503 || err.status === 504) {
      return {
        cooldownIso: this.recordCooldown(
          route,
          nowMs + TRANSIENT_UNAVAILABLE_COOLDOWN_MS,
          "service-unavailable",
          nowMs
        ),
        label: `unavailable (${err.status})`,
      };
    }
    if (err.isNetworkError) {
      return {
        cooldownIso: this.recordCooldown(
          route,
          nowMs + TRANSIENT_NETWORK_COOLDOWN_MS,
          "network-error",
          nowMs
        ),
        label: "unavailable (network error)",
      };
    }
    return undefined;
  }

  private handleRouteError(
    kindLabel: string,
    route: ApiRoute,
    nextRoute: ApiRoute | undefined,
    err: unknown
  ): boolean {
    if (!(err instanceof ApiRouteError)) return false;
    const cooldown = this.recordErrorCooldown(route, err, this.nowFn());
    if (nextRoute && err.shouldFallback) {
      const reason = cooldown
        ? `${cooldown.label}, cooling down until ${cooldown.cooldownIso}`
        : `unavailable (${err.status ?? "network error"})`;
      console.warn(
        `[personal-memory] ${kindLabel} route ${route.tier}:${route.model} ${reason}; falling back to ${nextRoute.tier}:${nextRoute.model}`
      );
      return true;
    }
    return false;
  }

  private buildLlmRoutes(): ApiRoute[] {
    const routes: ApiRoute[] = [];
    if (this.cfg.llm.apiKey) {
      routes.push({
        kind: "llm",
        tier: "free",
        model: this.cfg.llm.model,
        apiKey: this.cfg.llm.apiKey,
        baseUrl: this.cfg.llm.baseUrl,
      });
      if (
        this.cfg.llm.fallbackModel &&
        this.cfg.llm.fallbackModel !== this.cfg.llm.model
      ) {
        routes.push({
          kind: "llm",
          tier: "free",
          model: this.cfg.llm.fallbackModel,
          apiKey: this.cfg.llm.apiKey,
          baseUrl: this.cfg.llm.baseUrl,
        });
      }
    }

    if (this.cfg.llm.paidApiKey) {
      const paidModel = this.cfg.llm.paidModel || this.cfg.llm.model;
      routes.push({
        kind: "llm",
        tier: "paid",
        model: paidModel,
        apiKey: this.cfg.llm.paidApiKey,
        baseUrl: this.cfg.llm.paidBaseUrl || this.cfg.llm.baseUrl,
      });
      if (
        this.cfg.llm.paidFallbackModel &&
        this.cfg.llm.paidFallbackModel !== paidModel
      ) {
        routes.push({
          kind: "llm",
          tier: "paid",
          model: this.cfg.llm.paidFallbackModel,
          apiKey: this.cfg.llm.paidApiKey,
          baseUrl: this.cfg.llm.paidBaseUrl || this.cfg.llm.baseUrl,
        });
      }
    }

    return deduplicateRoutes(routes);
  }

  private buildEmbeddingRoutes(): ApiRoute[] {
    const routes: ApiRoute[] = [];
    if (this.cfg.embedding.apiKey) {
      routes.push({
        kind: "embedding",
        tier: "free",
        model: this.cfg.embedding.model,
        apiKey: this.cfg.embedding.apiKey,
        baseUrl: this.cfg.embedding.baseUrl,
      });
    }
    if (this.cfg.embedding.paidApiKey) {
      routes.push({
        kind: "embedding",
        tier: "paid",
        model: this.cfg.embedding.model,
        apiKey: this.cfg.embedding.paidApiKey,
        baseUrl: this.cfg.embedding.paidBaseUrl || this.cfg.embedding.baseUrl,
      });
    }
    return deduplicateRoutes(routes);
  }

  private selectActiveRoutes(routes: ApiRoute[], kindLabel: string): ApiRoute[] {
    const nowMs = this.nowFn();
    const state = this.loadQuotaState(nowMs);
    const active: ApiRoute[] = [];

    for (const r of routes) {
      const key = routeStateKey(r);
      const entry = state.cooldowns[key];
      if (entry && entry.cooldownUntilMs > nowMs) {
        if (this.loggedCooldownSkips.get(key) !== entry.cooldownUntilMs) {
          this.loggedCooldownSkips.set(key, entry.cooldownUntilMs);
          console.warn(
            `[personal-memory] Skipping cooled-down ${kindLabel} route ${r.tier}:${r.model} (until ${entry.cooldownUntilIso})`
          );
        }
        continue;
      }
      this.loggedCooldownSkips.delete(key);
      active.push(r);
    }

    if (active.length > 0) return active;
    if (routes.length === 0) return [];
    const last = routes[routes.length - 1];
    console.warn(
      `[personal-memory] All ${kindLabel} routes are in cooldown; trying ${last.tier}:${last.model} as last resort`
    );
    return [last];
  }

  private async fetchWithRetry(
    url: string,
    init: RequestInit,
    opts: { maxRetries: number; maxWaitSec: number; timeoutMs?: number }
  ): Promise<{ res: Response; bodyText?: string; isDailyQuota: boolean }> {
    for (let attempt = 0; attempt <= opts.maxRetries; attempt++) {
      let res: Response;
      try {
        const requestInit =
          opts.timeoutMs && opts.timeoutMs > 0 && !init.signal
            ? { ...init, signal: AbortSignal.timeout(opts.timeoutMs) }
            : init;
        res = await this.fetchFn(url, requestInit);
      } catch (err) {
        if (attempt < opts.maxRetries) {
          await this.sleepFn(2000);
          continue;
        }
        const msg = err instanceof Error ? err.message : String(err);
        throw new ApiRouteError(`Network request failed: ${msg}`, {
          isDailyQuota: false,
          isNetworkError: true,
          shouldFallback: true,
        });
      }

      if (res.ok) {
        return { res, isDailyQuota: false };
      }

      const bodyText = await res.text();
      if (isDailyQuotaError(res.status, bodyText)) {
        return { res, bodyText, isDailyQuota: true };
      }

      if (isRetryableHttpStatus(res.status) && attempt < opts.maxRetries) {
        const delayMatch = bodyText.match(/"retryDelay"\s*:\s*"(\d+)s"/);
        const rawWaitSec = delayMatch
          ? Number(delayMatch[1]) + 2
          : 4 * (attempt + 1);
        const waitSec = Math.min(opts.maxWaitSec, rawWaitSec);
        await this.sleepFn(waitSec * 1000);
        continue;
      }

      return { res, bodyText, isDailyQuota: false };
    }

    throw new ApiRouteError("Unexpected retry loop exit", {
      isDailyQuota: false,
      shouldFallback: true,
    });
  }

  private async callEmbedRoute(
    route: ApiRoute,
    clipped: string,
    hasNextRoute: boolean
  ): Promise<Float32Array | null> {
    const retryOpts = hasNextRoute
      ? { maxRetries: 1, maxWaitSec: 5, timeoutMs: this.embedTimeoutMs }
      : { maxRetries: 2, maxWaitSec: 15, timeoutMs: this.embedTimeoutMs };
    const base = route.baseUrl.replace(/\/+$/, "");

    if (this.cfg.embedding.provider === "gemini") {
      const url = `${base}/models/${encodeURIComponent(route.model)}:embedContent?key=${encodeURIComponent(route.apiKey)}`;
      const { res, bodyText, isDailyQuota } = await this.fetchWithRetry(
        url,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            content: { parts: [{ text: clipped }] },
          }),
        },
        retryOpts
      );
      if (!res.ok) {
        throw new ApiRouteError(
          `Gemini embedding (${route.tier}:${route.model}) failed (${res.status}): ${bodyText ?? ""}`,
          {
            status: res.status,
            isDailyQuota,
            shouldFallback: isFallbackHttpStatus(res.status),
          }
        );
      }
      const data = (await res.json()) as { embedding?: { values?: number[] } };
      const values = data.embedding?.values;
      if (!Array.isArray(values) || values.length === 0) return null;
      return Float32Array.from(values);
    }

    // OpenAI-compatible (/embeddings)
    const { res, bodyText, isDailyQuota } = await this.fetchWithRetry(
      `${base}/embeddings`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${route.apiKey}`,
        },
        body: JSON.stringify({
          model: route.model,
          input: clipped,
        }),
      },
      retryOpts
    );
    if (!res.ok) {
      throw new ApiRouteError(
        `Embedding API (${route.tier}:${route.model}) failed (${res.status}): ${bodyText ?? ""}`,
        {
          status: res.status,
          isDailyQuota,
          shouldFallback: isFallbackHttpStatus(res.status),
        }
      );
    }
    const data = (await res.json()) as { data?: Array<{ embedding?: number[] }> };
    const values = data.data?.[0]?.embedding;
    if (!Array.isArray(values) || values.length === 0) return null;
    return Float32Array.from(values);
  }

  async embed(text: string): Promise<Float32Array | null> {
    if (!this.hasEmbedding) return null;
    const clipped = text.slice(0, 2500);
    const routes = this.selectActiveRoutes(
      this.buildEmbeddingRoutes(),
      "embedding"
    );

    for (let i = 0; i < routes.length; i++) {
      const route = routes[i];
      const hasNextRoute = i < routes.length - 1;
      try {
        return await this.callEmbedRoute(route, clipped, hasNextRoute);
      } catch (err) {
        if (this.handleRouteError("Embedding", route, routes[i + 1], err)) {
          continue;
        }
        throw err;
      }
    }

    return null;
  }

  private async callLlmRoute(
    route: ApiRoute,
    opts: JsonCompletionOptions
  ): Promise<string> {
    const retryOpts = {
      maxRetries: 0,
      maxWaitSec: 0,
      timeoutMs: this.llmTimeoutMs,
    };
    const base = route.baseUrl.replace(/\/+$/, "");

    if (this.cfg.llm.provider === "gemini") {
      const url = `${base}/models/${encodeURIComponent(route.model)}:generateContent?key=${encodeURIComponent(route.apiKey)}`;
      const { res, bodyText, isDailyQuota } = await this.fetchWithRetry(
        url,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: opts.systemPrompt }] },
            contents: [{ role: "user", parts: [{ text: opts.userPrompt }] }],
            generationConfig: {
              temperature: opts.temperature ?? 0.2,
              responseMimeType: "application/json",
            },
          }),
        },
        retryOpts
      );
      if (!res.ok) {
        throw new ApiRouteError(
          `Gemini LLM (${route.tier}:${route.model}) failed (${res.status}): ${bodyText ?? ""}`,
          {
            status: res.status,
            isDailyQuota,
            shouldFallback: isFallbackHttpStatus(res.status),
          }
        );
      }
      const data = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      return data.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
    }

    const { res, bodyText, isDailyQuota } = await this.fetchWithRetry(
      `${base}/chat/completions`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${route.apiKey}`,
        },
        body: JSON.stringify({
          model: route.model,
          temperature: opts.temperature ?? 0.2,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: opts.systemPrompt },
            { role: "user", content: opts.userPrompt },
          ],
        }),
      },
      retryOpts
    );
    if (!res.ok) {
      throw new ApiRouteError(
        `OpenAI-compatible LLM (${route.tier}:${route.model}) failed (${res.status}): ${bodyText ?? ""}`,
        {
          status: res.status,
          isDailyQuota,
          shouldFallback: isFallbackHttpStatus(res.status),
        }
      );
    }
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    return data.choices?.[0]?.message?.content ?? "";
  }

  async completeJson<T>(opts: JsonCompletionOptions): Promise<T> {
    if (!this.hasLlm) {
      throw new Error("LLM_API_KEY or LLM_PAID_API_KEY is not configured in .env");
    }

    const maxJsonRetries = Math.max(0, opts.jsonParseRetries ?? 0);
    const routes = this.selectActiveRoutes(this.buildLlmRoutes(), "LLM");
    for (let i = 0; i < routes.length; i++) {
      const route = routes[i];
      for (let parseAttempt = 0; parseAttempt <= maxJsonRetries; parseAttempt++) {
        let rawText: string;
        try {
          rawText = await this.callLlmRoute(route, opts);
        } catch (err) {
          if (this.handleRouteError("LLM", route, routes[i + 1], err)) {
            break;
          }
          throw err;
        }

        // Do not fall back to paid tier when a 200 OK response fails JSON parsing.
        try {
          return extractJsonObject<T>(rawText);
        } catch (parseErr) {
          if (parseAttempt < maxJsonRetries) {
            const msg = parseErr instanceof Error ? parseErr.message : String(parseErr);
            console.warn(
              `[personal-memory] LLM route ${route.tier}:${route.model} returned invalid JSON (rawLen=${rawText.length}, ${msg}); retrying same route (${parseAttempt + 1}/${maxJsonRetries})`
            );
            continue;
          }
          throw parseErr;
        }
      }
    }

    throw new Error("No LLM routes available");
  }
}

export function extractJsonObject<T>(raw: string): T {
  const trimmed = raw.trim();
  try {
    return JSON.parse(trimmed) as T;
  } catch (directErr) {
    const outerFence = trimmed.match(/^```(?:json)?\s*([\s\S]*)\s*```$/i);
    if (outerFence) {
      try {
        return JSON.parse(outerFence[1].trim()) as T;
      } catch {
        // Fall through to braced slice fallback
      }
    }

    const first = trimmed.indexOf("{");
    const last = trimmed.lastIndexOf("}");
    if (first !== -1 && last > first) {
      try {
        return JSON.parse(trimmed.slice(first, last + 1)) as T;
      } catch {
        // Rethrow original error below
      }
    }

    throw directErr;
  }
}
