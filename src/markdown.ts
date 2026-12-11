import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";

export const ACTIVE_DIGEST_CATEGORIES = [
  "personal",
  "projects",
  "reference",
] as const;
export const DIGEST_CATEGORIES = [
  "personal",
  "projects",
  "reference",
  "archive",
] as const;
export type ActiveDigestCategory = (typeof ACTIVE_DIGEST_CATEGORIES)[number];
export type DigestCategory = (typeof DIGEST_CATEGORIES)[number];
export const DIGEST_PATH_REGEX =
  /^digest\/(personal|projects|reference|archive)\/[^/]+\.md$/;
export const ACTIVE_DIGEST_PATH_REGEX =
  /^digest\/(personal|projects|reference)\/[^/]+\.md$/;

export interface ParsedNote {
  relPath: string;
  layer: "digest" | "daily" | "other";
  category: string;
  name: string;
  description: string;
  kind: string;
  project?: string;
  tags: string[];
  source?: string;
  machine?: string;
  sessionId?: string;
  updatedAt: string;
  updatedAtMs: number;
  body: string;
  raw: string;
  sha256: string;
  mtimeMs: number;
}

const STANDARD_FRONTMATTER_KEYS = new Set([
  "name",
  "description",
  "kind",
  "project",
  "memory_tags",
  "tags",
  "updated_at",
]);

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/**
 * Format a Date using local wall-clock calendar date, e.g. 2026-11-25.
 */
export function formatLocalDate(date: Date = new Date()): string {
  const safe = Number.isFinite(date.getTime()) ? date : new Date();
  return `${safe.getFullYear()}-${pad2(safe.getMonth() + 1)}-${pad2(safe.getDate())}`;
}

/**
 * Shift a YYYY-MM-DD calendar date by `deltaDays` (UTC calendar math avoids DST jumps).
 */
export function shiftCalendarDate(
  dateStr: string,
  deltaDays: number
): string | undefined {
  const m = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return undefined;
  const d = new Date(
    Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays)
  );
  if (!Number.isFinite(d.getTime())) return undefined;
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

/**
 * Format a Date using local wall-clock time and local UTC offset, e.g. 2026-11-25T00:05:00+08:00.
 */
export function formatLocalIsoTimestamp(date: Date = new Date()): string {
  const safe = Number.isFinite(date.getTime()) ? date : new Date();
  const offsetMinutes = -safe.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const absOffset = Math.abs(offsetMinutes);
  const offHours = pad2(Math.floor(absOffset / 60));
  const offMins = pad2(absOffset % 60);

  return (
    `${safe.getFullYear()}-${pad2(safe.getMonth() + 1)}-${pad2(safe.getDate())}` +
    `T${pad2(safe.getHours())}:${pad2(safe.getMinutes())}:${pad2(safe.getSeconds())}` +
    `${sign}${offHours}:${offMins}`
  );
}

/**
 * Parse frontmatter `updated_at` into normalized string + epoch milliseconds.
 * Rejects impossible calendar dates (e.g. 2026-02-31) or out-of-range time components.
 */
export function parseUpdatedAt(
  value: unknown
): { updatedAt: string; updatedAtMs: number } | undefined {
  if (value instanceof Date) {
    const ms = value.getTime();
    if (!Number.isFinite(ms)) return undefined;
    return { updatedAt: formatLocalIsoTimestamp(value), updatedAtMs: ms };
  }
  if (typeof value !== "string") return undefined;

  const trimmed = value.trim();
  const match = trimmed.match(
    /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:?\d{2})?)?$/
  );
  if (!match) return undefined;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const cal = new Date(Date.UTC(year, month - 1, day));
  if (
    cal.getUTCFullYear() !== year ||
    cal.getUTCMonth() !== month - 1 ||
    cal.getUTCDate() !== day
  ) {
    return undefined;
  }

  if (match[4] !== undefined) {
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = match[6] !== undefined ? Number(match[6]) : 0;
    if (hour > 23 || minute > 59 || second > 59) return undefined;
  }

  const tz = match[8];
  if (tz && tz !== "Z") {
    const tzDigits = tz.slice(1).replace(":", "");
    const tzHour = Number(tzDigits.slice(0, 2));
    const tzMin = Number(tzDigits.slice(2, 4));
    if (tzHour > 23 || tzMin > 59) return undefined;
  }

  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return undefined;
  return { updatedAt: trimmed, updatedAtMs: ms };
}

/**
 * Extract non-standard YAML frontmatter keys from raw markdown while omitting
 * core fields managed explicitly by serializeMarkdownNote.
 */
export function extractExtraFrontmatterFromRaw(
  raw: string
): Record<string, unknown> {
  const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!fmMatch) return {};
  try {
    const parsed = YAML.parse(fmMatch[1]);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const extra: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!STANDARD_FRONTMATTER_KEYS.has(k)) {
        extra[k] = v;
      }
    }
    return extra;
  } catch {
    return {};
  }
}

/**
 * Insert or refresh `updated_at` in raw markdown frontmatter without disturbing
 * existing `extraFrontmatter` fields or YAML formatting.
 */
export function upsertFrontmatterUpdatedAt(
  rawContent: string,
  updatedAt: string = formatLocalIsoTimestamp()
): string {
  const blockMatch = rawContent.match(
    /^---(\r?\n)([\s\S]*?)\r?\n---(\r?\n[\s\S]*|$)/
  );
  if (blockMatch) {
    const eol = blockMatch[1];
    const fmText = blockMatch[2];
    const rest = blockMatch[3];
    const doc = YAML.parseDocument(fmText);
    if (doc.errors.length === 0 && YAML.isMap(doc.contents)) {
      doc.set("updated_at", updatedAt);
      const nextFm = doc.toString().trimEnd().replace(/\r?\n/g, eol);
      return `---${eol}${nextFm}${eol}---${rest}`;
    }
    if (doc.errors.length === 0 && doc.contents === null) {
      return `---${eol}updated_at: ${updatedAt}${eol}---${rest}`;
    }
    return rawContent;
  }

  const emptyMatch = rawContent.match(/^---(\r?\n)---(\r?\n[\s\S]*|$)/);
  if (emptyMatch) {
    const eol = emptyMatch[1];
    return `---${eol}updated_at: ${updatedAt}${eol}---${emptyMatch[2]}`;
  }

  const eol = rawContent.includes("\r\n") ? "\r\n" : "\n";
  return `---${eol}updated_at: ${updatedAt}${eol}---${eol}${eol}${rawContent}`;
}

export function normalizeRelPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\/+/, "");
}

export function isSafeRelPath(relPath: string): boolean {
  const norm = normalizeRelPath(relPath);
  if (!norm || norm.includes("..") || path.isAbsolute(norm)) return false;
  return norm.endsWith(".md");
}

export function parseMarkdownFile(absPath: string, dataDir: string): ParsedNote {
  const raw = fs.readFileSync(absPath, "utf8");
  const stat = fs.statSync(absPath);
  const relPath = normalizeRelPath(path.relative(dataDir, absPath));
  const sha256 = crypto.createHash("sha256").update(raw, "utf8").digest("hex");

  let frontmatter: Record<string, unknown> = {};
  let body = raw;
  const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (fmMatch) {
    try {
      const parsed = YAML.parse(fmMatch[1]);
      if (parsed && typeof parsed === "object") {
        frontmatter = parsed as Record<string, unknown>;
      }
    } catch {
      // Malformed YAML frontmatter: keep body intact and fall back to filename
    }
    body = fmMatch[2];
  }

  const segments = relPath.split("/");
  const layer: ParsedNote["layer"] =
    segments[0] === "digest"
      ? "digest"
      : segments[0] === "daily"
        ? "daily"
        : "other";
  const category = segments.length >= 2 ? segments[1] : "";

  const fallbackName = path.basename(relPath, ".md");
  const name =
    typeof frontmatter.name === "string" && frontmatter.name.trim()
      ? frontmatter.name.trim()
      : fallbackName;
  const description =
    typeof frontmatter.description === "string"
      ? frontmatter.description.trim()
      : "";
  const kind =
    typeof frontmatter.kind === "string" ? frontmatter.kind.trim() : "";
  const project =
    typeof frontmatter.project === "string" && frontmatter.project.trim()
      ? frontmatter.project.trim()
      : undefined;

  const rawTags = frontmatter.memory_tags ?? frontmatter.tags;
  const tags = Array.isArray(rawTags)
    ? rawTags.map((t) => String(t).trim()).filter(Boolean)
    : [];
  const source =
    typeof frontmatter.source === "string" && frontmatter.source.trim()
      ? frontmatter.source.trim()
      : undefined;
  const machine =
    typeof frontmatter.machine === "string" && frontmatter.machine.trim()
      ? frontmatter.machine.trim()
      : undefined;
  const sessionId =
    typeof frontmatter.session_id === "string" && frontmatter.session_id.trim()
      ? frontmatter.session_id.trim()
      : undefined;
  const parsedUpdated = parseUpdatedAt(frontmatter.updated_at);
  const updatedAtMs = parsedUpdated ? parsedUpdated.updatedAtMs : stat.mtimeMs;
  const updatedAt = parsedUpdated
    ? parsedUpdated.updatedAt
    : formatLocalIsoTimestamp(new Date(stat.mtimeMs));

  return {
    relPath,
    layer,
    category,
    name,
    description,
    kind,
    project,
    tags,
    source,
    machine,
    sessionId,
    updatedAt,
    updatedAtMs,
    body: body.trim(),
    raw,
    sha256,
    mtimeMs: stat.mtimeMs,
  };
}

export function serializeMarkdownNote(input: {
  name: string;
  description: string;
  kind?: string;
  project?: string;
  tags?: string[];
  updatedAt?: string;
  extraFrontmatter?: Record<string, unknown>;
  body: string;
}): string {
  const fm: Record<string, unknown> = {
    name: input.name,
    description: input.description,
  };
  if (input.kind) fm.kind = input.kind;
  if (input.project && input.project.trim()) fm.project = input.project.trim();
  fm.memory_tags = input.tags ?? [];
  if (input.extraFrontmatter) {
    Object.assign(fm, input.extraFrontmatter);
  }
  if (input.updatedAt) {
    fm.updated_at = input.updatedAt;
  }
  const yamlStr = YAML.stringify(fm).trimEnd();
  return `---\n${yamlStr}\n---\n\n${input.body.trim()}\n`;
}

export function walkMarkdownFiles(rootDir: string): string[] {
  const results: string[] = [];
  if (!fs.existsSync(rootDir)) return results;
  const stack = [rootDir];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        results.push(full);
      }
    }
  }
  return results.sort();
}

/**
 * CJK-friendly tokenizer for SQLite FTS5:
 * emits ASCII/alphanumeric words as-is AND overlapping CJK bigrams + unigrams
 * so Chinese queries match accurately even without external tokenizer plugins.
 */
export function tokenizeForFts(text: string): string {
  const tokens: string[] = [];
  const lower = text.toLowerCase();

  // Extract ASCII words / identifiers / numbers
  const asciiMatches = lower.match(/[a-z0-9_.\-+#]+/g);
  if (asciiMatches) {
    for (const m of asciiMatches) {
      if (m.length >= 1) tokens.push(m);
    }
  }

  // Extract CJK runs and emit overlapping bigrams (plus single chars for 1-char runs)
  const cjkRuns = lower.match(/[\u4e00-\u9fff]+/g);
  if (cjkRuns) {
    for (const run of cjkRuns) {
      if (run.length === 1) {
        tokens.push(run);
      } else {
        for (let i = 0; i < run.length - 1; i++) {
          tokens.push(run.slice(i, i + 2));
        }
      }
    }
  }

  return tokens.join(" ");
}
