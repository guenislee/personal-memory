import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import type { AiClient } from "./ai-client.js";
import type { AppConfig } from "./config.js";
import { withIngestLock } from "./ingest-lock.js";
import {
  formatLocalDate,
  normalizeRelPath,
  shiftCalendarDate,
  type ParsedNote,
} from "./markdown.js";
import type { MemoryStore } from "./store.js";

export interface ConversationTurn {
  role: "user" | "assistant";
  text: string;
  timestamp?: string;
  timestampMs?: number;
}

export const DEFAULT_MAX_TRANSCRIPT_CHARS = 48000;
export const DEFAULT_MAX_TURN_CHARS = 5000;

export interface TurnBatch {
  turns: ConversationTurn[];
  startIndex: number;
  endIndex: number;
  formatted: string;
}

function resolvePositiveInt(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

export function formatTurnForCollector(
  turn: ConversationTurn,
  maxTurnChars: number
): string {
  return `[${turn.role.toUpperCase()}]\n${turn.text.slice(0, maxTurnChars)}`;
}

export function buildTurnBatches(
  turns: ConversationTurn[],
  maxTranscriptChars: number,
  maxTurnChars: number
): TurnBatch[] {
  const budget = resolvePositiveInt(
    maxTranscriptChars,
    DEFAULT_MAX_TRANSCRIPT_CHARS
  );
  const turnBudget = resolvePositiveInt(maxTurnChars, DEFAULT_MAX_TURN_CHARS);
  const batches: TurnBatch[] = [];

  let batchTurns: ConversationTurn[] = [];
  let batchStart = 0;
  let currentFormatted = "";

  for (let i = 0; i < turns.length; i++) {
    let piece = formatTurnForCollector(turns[i], turnBudget);
    if (piece.length > budget) {
      piece = piece.slice(0, budget);
    }

    if (batchTurns.length === 0) {
      batchTurns = [turns[i]];
      batchStart = i;
      currentFormatted = piece;
      continue;
    }

    if (currentFormatted.length + 2 + piece.length <= budget) {
      batchTurns.push(turns[i]);
      currentFormatted += `\n\n${piece}`;
    } else {
      batches.push({
        turns: batchTurns,
        startIndex: batchStart,
        endIndex: i,
        formatted: currentFormatted,
      });
      batchTurns = [turns[i]];
      batchStart = i;
      currentFormatted = piece;
    }
  }

  if (batchTurns.length > 0) {
    batches.push({
      turns: batchTurns,
      startIndex: batchStart,
      endIndex: turns.length,
      formatted: currentFormatted,
    });
  }

  return batches;
}

function toTimestampMs(val: unknown): number | undefined {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string" && val.trim()) {
    const parsed = Date.parse(val);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

interface CollectorCursor {
  mtimeMs: number;
  processedTurns: number;
  lastNotePath?: string;
}

interface CollectorState {
  cursors: Record<string, CollectorCursor>;
}

interface ExtractDailyResult {
  skip: boolean;
  reason?: string;
  merge_into?: string | null;
  slug?: string;
  name?: string;
  description?: string;
  tags?: string[];
  body?: string;
}

function mergeCsvValues(
  existing: string | undefined,
  next: string | undefined
): string | undefined {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of [existing, next]) {
    if (!raw) continue;
    for (const part of raw.split(",")) {
      const trimmed = part.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
  }
  return out.length > 0 ? out.join(", ") : undefined;
}

const SECRET_PATTERNS: RegExp[] = [
  /\b(?:sk|AIza|ghp|gho|xoxb|xoxp|Bearer)[A-Za-z0-9_\-]{16,}\b/g,
  /(?:api[_-]?key|token|password|secret)\s*[:=]\s*["']?[A-Za-z0-9_\-\.]{12,}["']?/gi,
];

export function redactSecrets(text: string): string {
  let out = text;
  for (const pat of SECRET_PATTERNS) {
    out = out.replace(pat, "[REDACTED]");
  }
  return out;
}

function loadState(statePath: string): CollectorState {
  if (!fs.existsSync(statePath)) return { cursors: {} };
  try {
    return JSON.parse(fs.readFileSync(statePath, "utf8")) as CollectorState;
  } catch {
    return { cursors: {} };
  }
}

function saveState(statePath: string, state: CollectorState): void {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const tmpPath = `${statePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), "utf8");
  fs.renameSync(tmpPath, statePath);
}

function walkFiles(
  rootDir: string,
  matcher: (filePath: string) => boolean
): string[] {
  const out: string[] = [];
  if (!rootDir || !fs.existsSync(rootDir)) return out;
  const stack = [rootDir];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && matcher(full)) {
        out.push(full);
      }
    }
  }
  return out;
}

export function parseAntigravityTranscript(raw: string): ConversationTurn[] {
  const turns: ConversationTurn[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line) as {
        type?: string;
        content?: string;
        created_at?: string;
      };
      if (obj.type === "USER_INPUT" && typeof obj.content === "string") {
        const reqMatch = obj.content.match(
          /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/
        );
        const text = (reqMatch ? reqMatch[1] : obj.content).trim();
        if (text) {
          turns.push({
            role: "user",
            text,
            timestamp: obj.created_at,
            timestampMs: toTimestampMs(obj.created_at),
          });
        }
      } else if (
        obj.type === "PLANNER_RESPONSE" &&
        typeof obj.content === "string" &&
        obj.content.trim()
      ) {
        turns.push({
          role: "assistant",
          text: obj.content.trim(),
          timestamp: obj.created_at,
          timestampMs: toTimestampMs(obj.created_at),
        });
      }
    } catch {
      // skip malformed line
    }
  }
  return turns;
}

export function parseCodexRollout(raw: string): ConversationTurn[] {
  const turns: ConversationTurn[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line) as {
        type?: string;
        timestamp?: string;
        payload?: {
          type?: string;
          role?: string;
          content?: Array<{ type?: string; text?: string }>;
        };
      };
      if (obj.type !== "response_item" || obj.payload?.type !== "message") continue;
      const role = obj.payload.role;
      if (role !== "user" && role !== "assistant") continue;
      const text = (obj.payload.content ?? [])
        .map((c) => c.text ?? "")
        .join("\n")
        .trim();
      if (text) {
        turns.push({
          role,
          text,
          timestamp: obj.timestamp,
          timestampMs: toTimestampMs(obj.timestamp),
        });
      }
    } catch {
      // skip malformed line
    }
  }
  return turns;
}

function decompressConcatenatedZstd(buf: Buffer): string {
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
  const offsets: number[] = [];
  let pos = 0;
  while ((pos = buf.indexOf(magic, pos)) !== -1) {
    offsets.push(pos);
    pos += 4;
  }
  if (offsets.length === 0) return buf.toString("utf8");

  const parts: string[] = [];
  for (let i = 0; i < offsets.length; i++) {
    const end = offsets[i + 1] ?? buf.length;
    try {
      parts.push(
        zlib.zstdDecompressSync(buf.subarray(offsets[i], end)).toString("utf8")
      );
    } catch {
      // skip corrupted frame
    }
  }
  return parts.join("\n");
}

export function parseDshSessionFile(filePath: string): ConversationTurn[] {
  const buf = fs.readFileSync(filePath);
  const raw =
    buf.length >= 4 &&
    buf[0] === 0x28 &&
    buf[1] === 0xb5 &&
    buf[2] === 0x2f &&
    buf[3] === 0xfd
      ? decompressConcatenatedZstd(buf)
      : buf.toString("utf8");

  const turns: ConversationTurn[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line) as {
        type?: string;
        role?: string;
        time?: number;
        timestamp?: string | number;
        data?: {
          role?: string;
          content?: unknown;
          source?: { form?: string };
        };
        content?: unknown;
      };
      if (
        obj.type &&
        obj.type !== "user/message" &&
        obj.type !== "assistant/message"
      ) {
        continue;
      }
      if (obj.data?.source?.form === "instructions") continue;

      const role = obj.role ?? obj.data?.role;
      if (role !== "user" && role !== "assistant") continue;
      const content = obj.content ?? obj.data?.content;
      let text = "";
      if (typeof content === "string") {
        text = content.trim();
      } else if (Array.isArray(content)) {
        text = content
          .map((item) =>
            typeof item === "string"
              ? item
              : typeof (item as { text?: string })?.text === "string"
                ? (item as { text: string }).text
                : ""
          )
          .join("\n")
          .trim();
      }
      if (!text) continue;
      if (
        role === "user" &&
        (text.startsWith("<system-reminder>") ||
          text.startsWith("Current runtime context."))
      ) {
        continue;
      }

      const tsMs = toTimestampMs(obj.time ?? obj.timestamp);
      turns.push({
        role,
        text,
        timestamp: tsMs ? new Date(tsMs).toISOString() : undefined,
        timestampMs: tsMs,
      });
    } catch {
      // skip malformed line
    }
  }
  return turns;
}

export interface CollectSummary {
  scannedFiles: number;
  extractedNotes: string[];
  skippedSessions: number;
  retractedNotes: string[];
}

export interface IngestTranscriptInput {
  machine?: string;
  source: string;
  sessionId?: string;
  date?: string;
  title?: string;
  transcript: string;
  lastNotePath?: string;
  priorContext?: string;
  dryRun?: boolean;
}

export interface IngestTranscriptResult {
  ok: true;
  written: boolean;
  path?: string;
  skipped?: boolean;
  reason?: string;
  retractedPath?: string;
}

const DAILY_PATH_REGEX = /^daily\/\d{4}-\d{2}-\d{2}\/[^/]+\.md$/;

export function startsWithSkipMarker(
  text: string,
  skipMarkers: string[]
): boolean {
  const trimmed = text.trimStart();
  if (!trimmed || skipMarkers.length === 0) return false;
  const trimmedLower = trimmed.toLowerCase();
  for (const rawMarker of skipMarkers) {
    const marker = rawMarker.trim();
    if (!marker) continue;
    if (/[a-z0-9_]$/i.test(marker)) {
      if (trimmedLower.startsWith(marker.toLowerCase())) {
        const rest = trimmed.slice(marker.length);
        if (!/^[a-z0-9_-]/i.test(rest)) return true;
      }
    } else if (trimmed.startsWith(marker)) {
      return true;
    }
  }
  return false;
}

export function hasSkipMarkerInTurns(
  turns: ConversationTurn[],
  skipMarkers: string[]
): boolean {
  if (skipMarkers.length === 0) return false;
  return turns.some(
    (t) => t.role === "user" && startsWithSkipMarker(t.text, skipMarkers)
  );
}

export function hasSkipMarkerInTranscript(
  transcript: string,
  skipMarkers: string[]
): boolean {
  if (skipMarkers.length === 0) return false;
  const headerRegex =
    /(?:^|(?<=\r?\n))\[(USER|ASSISTANT)\][ \t]*(?:\r?\n|$)/gi;
  const headers: Array<{
    role: "user" | "assistant";
    matchStart: number;
    bodyStart: number;
  }> = [];
  let match: RegExpExecArray | null;
  while ((match = headerRegex.exec(transcript)) !== null) {
    headers.push({
      role: match[1].toLowerCase() === "user" ? "user" : "assistant",
      matchStart: match.index,
      bodyStart: match.index + match[0].length,
    });
  }
  if (headers.length === 0) {
    return startsWithSkipMarker(transcript, skipMarkers);
  }
  for (let i = 0; i < headers.length; i++) {
    if (headers[i].role !== "user") continue;
    const bodyEnd =
      i + 1 < headers.length ? headers[i + 1].matchStart : transcript.length;
    const body = transcript.slice(headers[i].bodyStart, bodyEnd);
    if (startsWithSkipMarker(body, skipMarkers)) {
      return true;
    }
  }
  return false;
}

export function deriveLocalSessionId(
  harness: "antigravity" | "codex" | "dsh",
  filePath: string
): string {
  const norm = filePath.replace(/\\/g, "/");
  if (harness === "antigravity") {
    const m = norm.match(
      /\/([^/]+)\/\.system_generated\/logs\/transcript\.jsonl$/i
    );
    return `antigravity:${m ? m[1] : path.basename(path.dirname(filePath))}`;
  }
  if (harness === "codex") {
    return `codex:${path.basename(filePath, path.extname(filePath))}`;
  }
  return `dsh:${path.basename(filePath).replace(/\.jsonl(?:\.zstd?)?$/i, "")}`;
}

function isExclusiveToSession(
  note: ParsedNote | null,
  sessionId: string
): note is ParsedNote {
  if (!note || note.layer !== "daily" || !DAILY_PATH_REGEX.test(note.relPath)) {
    return false;
  }
  const ids =
    note.sessionId
      ?.split(",")
      .map((s) => s.trim())
      .filter(Boolean) ?? [];
  return ids.length === 1 && ids[0] === sessionId;
}

async function retractExclusiveSessionDailyNote(
  cfg: AppConfig,
  store: MemoryStore,
  lockOwner: string,
  options: {
    sessionId?: string;
    lastNotePath?: string;
    date?: string;
    now?: Date;
    lockTimeoutMs?: number;
  }
): Promise<string | undefined> {
  const sessionId = options.sessionId?.trim();
  if (!sessionId) return undefined;

  let targetPath: string | undefined;
  if (options.lastNotePath) {
    const normLast = normalizeRelPath(options.lastNotePath);
    if (DAILY_PATH_REGEX.test(normLast)) {
      const note = store.readNote(normLast);
      if (isExclusiveToSession(note, sessionId)) {
        targetPath = note.relPath;
      }
    }
  }

  if (!targetPath) {
    const now = options.now ?? new Date();
    const localToday = formatLocalDate(now);
    const dateStr = options.date ?? localToday;
    const includeYesterday = now.getHours() < 4 && dateStr === localToday;
    const yesterdayStr = includeYesterday
      ? shiftCalendarDate(dateStr, -1)
      : undefined;
    const candidateNotes: ParsedNote[] = [
      ...store.listDailyNotesByDate(dateStr),
      ...(yesterdayStr ? store.listDailyNotesByDate(yesterdayStr) : []),
    ];
    const matched = candidateNotes.find((n) =>
      isExclusiveToSession(n, sessionId)
    );
    targetPath = matched?.relPath;
  }

  if (!targetPath) return undefined;

  return withIngestLock(
    cfg.stateDir,
    lockOwner,
    async () => {
      const latest = store.readNote(targetPath!);
      if (!isExclusiveToSession(latest, sessionId)) {
        return undefined;
      }
      const deleted = await store.deleteNote(targetPath!);
      return deleted ? targetPath : undefined;
    },
    { timeoutMs: options.lockTimeoutMs ?? 110_000 }
  );
}

export async function ingestTranscript(
  cfg: AppConfig,
  store: MemoryStore,
  ai: AiClient,
  input: IngestTranscriptInput,
  options?: { lockTimeoutMs?: number; skipMarkerCheck?: boolean; now?: Date }
): Promise<IngestTranscriptResult> {
  const lockOwner = input.machine
    ? `http:${input.machine}:${input.source}`
    : `collector:${input.source}`;

  if (
    options?.skipMarkerCheck !== false &&
    hasSkipMarkerInTranscript(input.transcript, cfg.collector.skipMarkers)
  ) {
    const retractedPath =
      !input.dryRun && input.sessionId
        ? await retractExclusiveSessionDailyNote(cfg, store, lockOwner, {
            sessionId: input.sessionId,
            lastNotePath: input.lastNotePath,
            date: input.date,
            now: options?.now,
            lockTimeoutMs: options?.lockTimeoutMs,
          })
        : undefined;
    return {
      ok: true,
      written: false,
      skipped: true,
      reason: "skip-marker",
      ...(retractedPath ? { retractedPath } : {}),
    };
  }

  const maxTranscriptChars = resolvePositiveInt(
    cfg.collector.maxTranscriptChars,
    DEFAULT_MAX_TRANSCRIPT_CHARS
  );
  const redactedTranscript = redactSecrets(input.transcript.trim());
  const cleanedTranscript =
    redactedTranscript.length > maxTranscriptChars
      ? redactedTranscript.slice(-maxTranscriptChars)
      : redactedTranscript;
  if (!cleanedTranscript) {
    return {
      ok: true,
      written: false,
      skipped: true,
      reason: "empty-transcript",
    };
  }

  if (input.dryRun) {
    return {
      ok: true,
      written: false,
      skipped: true,
      reason: "dry-run",
    };
  }

  if (!ai.hasLlm) {
    throw new Error("LLM_API_KEY is not configured in .env");
  }

  return withIngestLock(
    cfg.stateDir,
    lockOwner,
    async () => {
      const promptPath = path.join(cfg.promptsDir, "extract-daily.md");
      const systemPrompt = fs.readFileSync(promptPath, "utf8");
      const now = options?.now ?? new Date();
      const localToday = formatLocalDate(now);
      const dateStr = input.date ?? localToday;
      const includeYesterday = now.getHours() < 4 && dateStr === localToday;
      const yesterdayStr = includeYesterday
        ? shiftCalendarDate(dateStr, -1)
        : undefined;
      const candidateDates = yesterdayStr ? [dateStr, yesterdayStr] : [dateStr];
      const candidateNotes: ParsedNote[] = [
        ...store.listDailyNotesByDate(dateStr),
        ...(yesterdayStr ? store.listDailyNotesByDate(yesterdayStr) : []),
      ];

      let sameSessionNote: ParsedNote | undefined;
      if (input.lastNotePath) {
        const normLast = normalizeRelPath(input.lastNotePath);
        if (candidateDates.some((d) => normLast.startsWith(`daily/${d}/`))) {
          sameSessionNote = candidateNotes.find((n) => n.relPath === normLast);
        }
      }
      if (!sameSessionNote && input.sessionId) {
        sameSessionNote = candidateNotes.find((n) =>
          n.sessionId
            ?.split(",")
            .map((s) => s.trim())
            .includes(input.sessionId!)
        );
      }

      const otherNotes = candidateNotes.filter(
        (n) => n.relPath !== sameSessionNote?.relPath
      );
      const includedFullPaths = new Set<string>();
      const contextSections: string[] = [];

      if (sameSessionNote) {
        includedFullPaths.add(sameSessionNote.relPath);
        const sameSessionScope = sameSessionNote.relPath.startsWith(
          `daily/${dateStr}/`
        )
          ? "今日"
          : "昨日";
        contextSections.push(
          [
            `## 本会话${sameSessionScope}已生成的笔记（路径：${sameSessionNote.relPath}）`,
            `标题：${sameSessionNote.name}`,
            `摘要：${sameSessionNote.description}`,
            `标签：${sameSessionNote.tags.join(", ") || "无"}`,
            `正文：\n${sameSessionNote.body.slice(0, 4000)}`,
          ].join("\n")
        );
      }

      if (otherNotes.length > 0) {
        let bodyBudget = 12_000;
        const otherBlocks: string[] = [];
        for (const n of otherNotes) {
          const lines = [
            `- 路径：${n.relPath}`,
            `  标题：${n.name}`,
            `  摘要：${n.description}`,
            `  标签：${n.tags.join(", ") || "无"}`,
          ];
          if (n.body.length <= 2500 && bodyBudget >= n.body.length) {
            bodyBudget -= n.body.length;
            includedFullPaths.add(n.relPath);
            lines.push(`  正文：\n${n.body}`);
          }
          otherBlocks.push(lines.join("\n"));
        }
        const hasYesterdayNotes = Boolean(
          yesterdayStr &&
            otherNotes.some((n) => n.relPath.startsWith(`daily/${yesterdayStr}/`))
        );
        const otherHeading = hasYesterdayNotes
          ? "## 今日已有其他笔记（含昨日跨零点候选）"
          : "## 今日已有其他笔记";
        contextSections.push(`${otherHeading}\n${otherBlocks.join("\n\n")}`);
      }

      if (input.priorContext && input.priorContext.trim()) {
        const cleanedPrior = redactSecrets(input.priorContext.trim()).slice(
          0,
          2000
        );
        contextSections.push(
          `## 本会话前情提要（仅供理解上下文，不要重复记录）\n${cleanedPrior}`
        );
      }

      const metaLines = [`来源工具：${input.source}`];
      if (input.machine) metaLines.push(`来源设备：${input.machine}`);
      if (input.title) metaLines.push(`会话标题：${redactSecrets(input.title)}`);
      if (input.date) metaLines.push(`会话日期：${input.date}`);

      const promptParts = [metaLines.join("\n")];
      if (contextSections.length > 0) {
        promptParts.push(contextSections.join("\n\n"));
      }
      promptParts.push(`## 新增对话片段\n\n${cleanedTranscript}`);
      const userPrompt = promptParts.join("\n\n");

      const result = await ai.completeJson<ExtractDailyResult>({
        systemPrompt,
        userPrompt,
      });

      if (!result.skip && result.name && result.body && (result.slug || result.merge_into)) {
        const mergeTarget =
          typeof result.merge_into === "string" && result.merge_into.trim()
            ? normalizeRelPath(result.merge_into.trim())
            : undefined;
        const existingTarget = mergeTarget
          ? candidateNotes.find((n) => n.relPath === mergeTarget)
          : undefined;

        let finalResult = result;
        if (existingTarget && !includedFullPaths.has(existingTarget.relPath)) {
          const mergePrompt = [
            `请将已有笔记与新提取内容无损合并为一份完整的 daily 笔记（目标路径：${existingTarget.relPath}）。`,
            "",
            "## 已有笔记原内容",
            `标题：${existingTarget.name}`,
            `摘要：${existingTarget.description}`,
            `标签：${existingTarget.tags.join(", ") || "无"}`,
            `正文：\n${existingTarget.body}`,
            "",
            "## 本次新增提取内容",
            `标题：${result.name}`,
            `摘要：${result.description ?? result.name}`,
            `标签：${(result.tags ?? []).join(", ") || "无"}`,
            `正文：\n${result.body}`,
          ].join("\n");

          const merged = await ai.completeJson<ExtractDailyResult>({
            systemPrompt,
            userPrompt: mergePrompt,
          });
          if (!merged.skip && merged.body) {
            finalResult = {
              ...result,
              ...merged,
              merge_into: existingTarget.relPath,
              name: merged.name || result.name,
              description: merged.description || result.description,
              tags:
                Array.isArray(merged.tags) && merged.tags.length > 0
                  ? merged.tags
                  : result.tags,
              body: merged.body,
            };
          }
        }

        const noteSource = input.machine
          ? `remote:${input.machine}:${input.source}`
          : `collector:${input.source}`;
        const mergedSource = mergeCsvValues(existingTarget?.source, noteSource);
        const mergedMachine = mergeCsvValues(
          existingTarget?.machine,
          input.machine
        );
        const mergedSessionId = mergeCsvValues(
          existingTarget?.sessionId,
          input.sessionId
        );
        const extraFrontmatter: Record<string, unknown> = {};
        if (mergedMachine) extraFrontmatter.machine = mergedMachine;
        if (mergedSessionId) extraFrontmatter.session_id = mergedSessionId;
        const tags =
          Array.isArray(finalResult.tags) && finalResult.tags.length > 0
            ? finalResult.tags
            : [input.source];

        const saved = await store.writeDailyNote({
          relPath: existingTarget?.relPath,
          slug: finalResult.slug || "note",
          name: finalResult.name ?? result.name,
          description:
            finalResult.description ?? finalResult.name ?? result.name,
          tags,
          body: finalResult.body ?? result.body,
          date: dateStr,
          source: mergedSource,
          extraFrontmatter:
            Object.keys(extraFrontmatter).length > 0 ? extraFrontmatter : undefined,
        });

        return {
          ok: true,
          written: true,
          path: saved,
          skipped: false,
        };
      }

      return {
        ok: true,
        written: false,
        skipped: true,
        reason: result.reason || "model-skipped",
      };
    },
    { timeoutMs: options?.lockTimeoutMs ?? 110_000 }
  );
}

export async function runCollectorOnce(
  cfg: AppConfig,
  store: MemoryStore,
  ai: AiClient,
  options?: { dryRun?: boolean; now?: Date }
): Promise<CollectSummary> {
  const statePath = path.join(cfg.stateDir, "collector-state.json");
  const state = loadState(statePath);
  const idleCutoffMs = Date.now() - cfg.collector.idleMinutes * 60_000;
  const rollingWindowMs = 30 * 24 * 60 * 60 * 1000;
  const rollingCutoffMs = Date.now() - rollingWindowMs;

  // Prune stale (>30d) or deleted cursors so collector-state.json stays permanently tiny
  for (const [key, cursor] of Object.entries(state.cursors)) {
    if (cursor.mtimeMs < rollingCutoffMs || !fs.existsSync(key)) {
      delete state.cursors[key];
    }
  }

  const candidates: Array<{
    harness: "antigravity" | "codex" | "dsh";
    filePath: string;
  }> = [];

  if (cfg.collector.sources.antigravity.enabled) {
    for (const f of walkFiles(cfg.collector.sources.antigravity.dir, (p) =>
      p.endsWith("transcript.jsonl")
    )) {
      candidates.push({ harness: "antigravity", filePath: f });
    }
  }
  if (cfg.collector.sources.codex.enabled) {
    for (const f of walkFiles(cfg.collector.sources.codex.dir, (p) =>
      p.endsWith(".jsonl")
    )) {
      candidates.push({ harness: "codex", filePath: f });
    }
  }
  if (cfg.collector.sources.dsh.enabled) {
    for (const f of walkFiles(cfg.collector.sources.dsh.dir, (p) =>
      p.endsWith(".jsonl.zstd") || p.endsWith(".jsonl.zst") || path.basename(p).startsWith("session-")
    )) {
      candidates.push({ harness: "dsh", filePath: f });
    }
  }

  let scannedFiles = 0;
  let skippedSessions = 0;
  const extractedNotes: string[] = [];
  const retractedNotes: string[] = [];

  const persistCursor = (filePath: string, cursor: CollectorCursor): void => {
    state.cursors[filePath] = cursor;
    if (!options?.dryRun) {
      saveState(statePath, state);
    }
  };

  for (const item of candidates) {
    const lowerPath = item.filePath.toLowerCase();
    if (
      cfg.collector.excludePathSubstrings.some((sub) =>
        lowerPath.includes(sub.toLowerCase())
      )
    ) {
      continue;
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(item.filePath);
    } catch {
      continue;
    }

    // Skip files untouched for >30 days and files still actively being written (<idleMinutes)
    if (stat.mtimeMs < rollingCutoffMs || stat.mtimeMs > idleCutoffMs) continue;

    const prev = state.cursors[item.filePath];
    if (prev && prev.mtimeMs >= stat.mtimeMs) continue;

    scannedFiles++;
    let turns: ConversationTurn[] = [];
    try {
      if (item.harness === "antigravity") {
        turns = parseAntigravityTranscript(fs.readFileSync(item.filePath, "utf8"));
      } else if (item.harness === "codex") {
        turns = parseCodexRollout(fs.readFileSync(item.filePath, "utf8"));
      } else {
        turns = parseDshSessionFile(item.filePath);
      }
    } catch {
      continue;
    }

    const localSessionId = deriveLocalSessionId(item.harness, item.filePath);

    // Honor skip/drop markers at the start of any user turn
    if (hasSkipMarkerInTurns(turns, cfg.collector.skipMarkers)) {
      let retractedPath: string | undefined;
      if (!options?.dryRun && (prev?.lastNotePath || prev?.processedTurns)) {
        const lastTurnMs =
          [...turns].reverse().find((t) => t.timestampMs !== undefined)
            ?.timestampMs ?? stat.mtimeMs;
        const sessionDate = formatLocalDate(new Date(lastTurnMs));
        try {
          retractedPath = await retractExclusiveSessionDailyNote(
            cfg,
            store,
            `collector:${item.harness}`,
            {
              sessionId: localSessionId,
              lastNotePath: prev?.lastNotePath,
              date: sessionDate,
              now: options?.now,
              lockTimeoutMs: 180_000,
            }
          );
          if (retractedPath) {
            retractedNotes.push(retractedPath);
          }
        } catch (err) {
          console.error(
            `[collector] Failed to retract on ${item.filePath}:`,
            err instanceof Error ? err.message : String(err)
          );
          // Leave cursor untouched so the next scheduled run retries retraction
          continue;
        }
      }
      skippedSessions++;
      persistCursor(item.filePath, {
        mtimeMs: stat.mtimeMs,
        processedTurns: turns.length,
        lastNotePath: retractedPath ? undefined : prev?.lastNotePath,
      });
      continue;
    }

    const startIdx = prev?.processedTurns ?? 0;
    const indexedNewTurns = turns
      .map((turn, origIdx) => ({ turn, origIdx }))
      .slice(startIdx)
      .filter(({ turn }) =>
        prev
          ? true
          : turn.timestampMs === undefined || turn.timestampMs >= rollingCutoffMs
      );
    if (indexedNewTurns.length < 2) {
      persistCursor(item.filePath, {
        mtimeMs: stat.mtimeMs,
        processedTurns: turns.length,
        lastNotePath: prev?.lastNotePath,
      });
      continue;
    }

    if (options?.dryRun || !ai.hasLlm) {
      skippedSessions++;
      continue;
    }

    const maxTranscriptChars = resolvePositiveInt(
      cfg.collector.maxTranscriptChars,
      DEFAULT_MAX_TRANSCRIPT_CHARS
    );
    const maxTurnChars = resolvePositiveInt(
      cfg.collector.maxTurnChars,
      DEFAULT_MAX_TURN_CHARS
    );
    const batches = buildTurnBatches(
      indexedNewTurns.map((x) => x.turn),
      maxTranscriptChars,
      maxTurnChars
    );

    let currentLastNotePath = prev?.lastNotePath;
    let wroteAny = false;
    const fileExtracted = new Set<string>();

    try {
      for (let batchIdx = 0; batchIdx < batches.length; batchIdx++) {
        const batch = batches[batchIdx];
        const isLastBatch = batchIdx === batches.length - 1;
        const batchStartOrigIdx = indexedNewTurns[batch.startIndex].origIdx;
        const batchEndOrigIdx = isLastBatch
          ? turns.length
          : indexedNewTurns[batch.endIndex - 1].origIdx + 1;

        const priorContext =
          batchStartOrigIdx > 0
            ? turns
                .slice(Math.max(0, batchStartOrigIdx - 2), batchStartOrigIdx)
                .map((t) => `[${t.role.toUpperCase()}]\n${t.text.slice(0, 800)}`)
                .join("\n\n")
            : undefined;

        const formatted = redactSecrets(batch.formatted);
        const lastTurnMs =
          [...batch.turns].reverse().find((t) => t.timestampMs !== undefined)
            ?.timestampMs ?? stat.mtimeMs;
        const sessionDate = formatLocalDate(new Date(lastTurnMs));

        const res = await ingestTranscript(
          cfg,
          store,
          ai,
          {
            source: item.harness,
            sessionId: localSessionId,
            date: sessionDate,
            transcript: formatted,
            lastNotePath: currentLastNotePath,
            priorContext,
          },
          { lockTimeoutMs: 180_000, skipMarkerCheck: false, now: options?.now }
        );
        if (res.written && res.path) {
          wroteAny = true;
          currentLastNotePath = res.path;
          if (!fileExtracted.has(res.path)) {
            fileExtracted.add(res.path);
            extractedNotes.push(res.path);
          }
        }

        persistCursor(item.filePath, {
          mtimeMs: isLastBatch ? stat.mtimeMs : Math.max(0, stat.mtimeMs - 1),
          processedTurns: batchEndOrigIdx,
          lastNotePath: currentLastNotePath,
        });
      }

      if (!wroteAny) {
        skippedSessions++;
      }
    } catch (err) {
      console.error(
        `[collector] Failed on ${item.filePath}:`,
        err instanceof Error ? err.message : String(err)
      );
      // Leave cursor at last completed batch so the next scheduled run resumes from there
    }
  }

  if (!options?.dryRun) {
    saveState(statePath, state);
  }

  return { scannedFiles, extractedNotes, skippedSessions, retractedNotes };
}
