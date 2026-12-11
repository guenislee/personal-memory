import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AiClient } from "./ai-client.js";
import type { AppConfig } from "./config.js";
import {
  DIGEST_PATH_REGEX,
  extractExtraFrontmatterFromRaw,
  formatLocalDate,
  formatLocalIsoTimestamp,
  isSafeRelPath,
  normalizeRelPath,
  parseMarkdownFile,
  serializeMarkdownNote,
  tokenizeForFts,
  upsertFrontmatterUpdatedAt,
  walkMarkdownFiles,
  type ParsedNote,
} from "./markdown.js";

export interface DigestIndexEntry {
  path: string;
  category: string;
  name: string;
  description: string;
  project: string;
  tags: string[];
}

export interface SearchHit {
  path: string;
  layer: "digest" | "daily" | "other";
  name: string;
  description: string;
  tags: string[];
  score: number;
  snippet: string;
}

export interface ReindexStats {
  totalFiles: number;
  digestFiles: number;
  dailyFiles: number;
  embeddedFiles: number;
  removedFiles: number;
}

function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

function buildSmartSnippet(
  body: string,
  query: string,
  maxChars: number
): string {
  const cleaned = body.replace(/\r\n/g, "\n").trim();
  if (cleaned.length <= maxChars) return cleaned;

  const terms = query
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);

  const lower = cleaned.toLowerCase();
  let bestPos = 0;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx !== -1) {
      bestPos = Math.max(0, idx - Math.floor(maxChars * 0.25));
      break;
    }
  }

  let slice = cleaned.slice(bestPos, bestPos + maxChars);
  if (bestPos > 0) slice = "…" + slice;
  if (bestPos + maxChars < cleaned.length) slice = slice + "…";
  return slice;
}

export class MemoryStore {
  private readonly db: DatabaseSync;

  constructor(
    private readonly cfg: AppConfig,
    private readonly ai?: AiClient
  ) {
    fs.mkdirSync(cfg.dataDir, { recursive: true });
    fs.mkdirSync(cfg.stateDir, { recursive: true });
    const dbPath = path.join(cfg.stateDir, "index.sqlite");
    this.db = new DatabaseSync(dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 10000;
      CREATE TABLE IF NOT EXISTS docs (
        path TEXT PRIMARY KEY,
        layer TEXT NOT NULL,
        category TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        kind TEXT NOT NULL,
        project TEXT NOT NULL DEFAULT '',
        tags_json TEXT NOT NULL,
        body TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        mtime_ms REAL NOT NULL,
        updated_at TEXT NOT NULL DEFAULT '',
        updated_at_ms REAL NOT NULL DEFAULT 0,
        embedding BLOB,
        embedding_model TEXT
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(
        path UNINDEXED,
        layer UNINDEXED,
        tokens
      );
    `);

    const cols = this.db.prepare("PRAGMA table_info(docs)").all() as Array<{
      name: string;
    }>;
    const colNames = new Set(cols.map((c) => c.name));
    if (!colNames.has("updated_at")) {
      this.db.exec(
        "ALTER TABLE docs ADD COLUMN updated_at TEXT NOT NULL DEFAULT ''"
      );
    }
    if (!colNames.has("updated_at_ms")) {
      this.db.exec(
        "ALTER TABLE docs ADD COLUMN updated_at_ms REAL NOT NULL DEFAULT 0"
      );
    }
    if (!colNames.has("project")) {
      this.db.exec(
        "ALTER TABLE docs ADD COLUMN project TEXT NOT NULL DEFAULT ''"
      );
    }
  }

  close(): void {
    this.db.close();
  }

  async reindex(options?: { withEmbeddings?: boolean }): Promise<ReindexStats> {
    const files = walkMarkdownFiles(this.cfg.dataDir);
    const seen = new Set<string>();
    const existingRows = this.db
      .prepare(
        "SELECT path, project, sha256, mtime_ms, updated_at, updated_at_ms, embedding, embedding_model FROM docs"
      )
      .all() as Array<{
      path: string;
      project: string;
      sha256: string;
      mtime_ms: number;
      updated_at: string;
      updated_at_ms: number;
      embedding: Uint8Array | null;
      embedding_model: string | null;
    }>;
    const existingMap = new Map(existingRows.map((r) => [r.path, r]));

    const upsertDoc = this.db.prepare(`
      INSERT INTO docs (path, layer, category, name, description, kind, project, tags_json, body, sha256, mtime_ms, updated_at, updated_at_ms, embedding, embedding_model)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET
        layer = excluded.layer,
        category = excluded.category,
        name = excluded.name,
        description = excluded.description,
        kind = excluded.kind,
        project = excluded.project,
        tags_json = excluded.tags_json,
        body = excluded.body,
        sha256 = excluded.sha256,
        mtime_ms = excluded.mtime_ms,
        updated_at = excluded.updated_at,
        updated_at_ms = excluded.updated_at_ms,
        embedding = excluded.embedding,
        embedding_model = excluded.embedding_model
    `);
    const delFts = this.db.prepare("DELETE FROM docs_fts WHERE path = ?");
    const insFts = this.db.prepare(
      "INSERT INTO docs_fts (path, layer, tokens) VALUES (?, ?, ?)"
    );

    let digestFiles = 0;
    let dailyFiles = 0;
    let embeddedFiles = 0;

    const wantEmbeddings =
      (options?.withEmbeddings ?? true) && Boolean(this.ai?.hasEmbedding);

    for (const absPath of files) {
      const note = parseMarkdownFile(absPath, this.cfg.dataDir);
      // Skip auto-generated daily/YYYY-MM-DD.md index pages from search noise
      if (/^daily\/\d{4}-\d{2}-\d{2}\.md$/.test(note.relPath)) continue;

      seen.add(note.relPath);
      if (note.layer === "digest") digestFiles++;
      if (note.layer === "daily") dailyFiles++;

      const noteProject = note.project ?? "";
      const prev = existingMap.get(note.relPath);
      const contentUnchanged = Boolean(prev && prev.sha256 === note.sha256);
      const metaUnchanged = Boolean(
        contentUnchanged &&
          prev &&
          prev.project === noteProject &&
          prev.mtime_ms === note.mtimeMs &&
          prev.updated_at === note.updatedAt &&
          prev.updated_at_ms === note.updatedAtMs
      );

      let embBlob: Uint8Array | null = contentUnchanged ? prev!.embedding : null;
      let embModel: string | null = contentUnchanged
        ? prev!.embedding_model
        : null;

      if (
        wantEmbeddings &&
        this.ai &&
        (!embBlob || embModel !== this.cfg.embedding.model)
      ) {
        const vec = await this.ai.embed(
          `${note.name}\n${note.description}\n${note.tags.join(" ")}\n${note.body}`
        );
        if (vec) {
          embBlob = new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
          embModel = this.cfg.embedding.model;
        }
      }
      if (embBlob) embeddedFiles++;

      if (!metaUnchanged || embBlob !== prev?.embedding) {
        upsertDoc.run(
          note.relPath,
          note.layer,
          note.category,
          note.name,
          note.description,
          note.kind,
          noteProject,
          JSON.stringify(note.tags),
          note.body,
          note.sha256,
          note.mtimeMs,
          note.updatedAt,
          note.updatedAtMs,
          embBlob,
          embModel
        );
      }

      if (!contentUnchanged) {
        const tokenText = tokenizeForFts(
          `${note.name} ${note.name} ${note.description} ${noteProject} ${note.tags.join(" ")} ${note.body}`
        );
        delFts.run(note.relPath);
        insFts.run(note.relPath, note.layer, tokenText);
      }
    }

    let removedFiles = 0;
    const delDoc = this.db.prepare("DELETE FROM docs WHERE path = ?");
    for (const oldPath of existingMap.keys()) {
      if (!seen.has(oldPath)) {
        delDoc.run(oldPath);
        delFts.run(oldPath);
        removedFiles++;
      }
    }

    return {
      totalFiles: seen.size,
      digestFiles,
      dailyFiles,
      embeddedFiles,
      removedFiles,
    };
  }

  /** Layer 1 progressive disclosure: compact active digest catalog (~1-2 KB total). */
  getDigestIndex(): DigestIndexEntry[] {
    const rows = this.db
      .prepare(
        "SELECT path, category, name, description, project, tags_json FROM docs WHERE layer = 'digest' AND category IN ('personal', 'projects', 'reference') ORDER BY category, path"
      )
      .all() as Array<{
      path: string;
      category: string;
      name: string;
      description: string;
      project: string;
      tags_json: string;
    }>;

    return rows.map((r) => ({
      path: r.path,
      category: r.category,
      name: r.name,
      description: r.description,
      project: r.project || "",
      tags: JSON.parse(r.tags_json) as string[],
    }));
  }

  /** Layer 2 progressive disclosure: tiered hybrid search (digest-first, snippet-capped). */
  async search(
    query: string,
    options?: {
      scope?: "digest" | "daily" | "all";
      limit?: number;
      maxSnippetChars?: number;
    }
  ): Promise<SearchHit[]> {
    const scope = options?.scope ?? "digest";
    const limit = Math.max(1, Math.min(20, options?.limit ?? this.cfg.search.defaultLimit));
    const maxChars = options?.maxSnippetChars ?? this.cfg.search.maxSnippetChars;

    let queryVec: Float32Array | null = null;
    if (this.ai?.hasEmbedding) {
      try {
        queryVec = await this.ai.embed(query);
      } catch {
        queryVec = null;
      }
    }

    const hits = this.searchLayer(query, scope, limit, maxChars, queryVec);

    // If digest-only returned fewer than limit, gently top up from daily/ as fallback
    if (scope === "digest" && hits.length < limit) {
      const dailyHits = this.searchLayer(
        query,
        "daily",
        limit - hits.length,
        maxChars,
        queryVec
      );
      return [...hits, ...dailyHits];
    }

    return hits;
  }

  private searchLayer(
    query: string,
    scope: "digest" | "daily" | "all",
    limit: number,
    maxChars: number,
    queryVec: Float32Array | null
  ): SearchHit[] {
    const ftsTokens = tokenizeForFts(query)
      .split(/\s+/)
      .filter(Boolean);
    const ftsScores = new Map<string, number>();

    if (ftsTokens.length > 0) {
      // OR query across tokenized terms so multi-word queries gracefully match partial hits
      const ftsQuery = [...new Set(ftsTokens)]
        .slice(0, 16)
        .map((t) => `"${t.replace(/"/g, "")}"`)
        .join(" OR ");

      const sql =
        scope === "all"
          ? "SELECT path, bm25(docs_fts) AS rank FROM docs_fts WHERE path NOT LIKE 'digest/archive/%' AND docs_fts MATCH ? ORDER BY rank LIMIT 40"
          : scope === "digest"
            ? "SELECT path, bm25(docs_fts) AS rank FROM docs_fts WHERE layer = ? AND path NOT LIKE 'digest/archive/%' AND docs_fts MATCH ? ORDER BY rank LIMIT 40"
            : "SELECT path, bm25(docs_fts) AS rank FROM docs_fts WHERE layer = ? AND docs_fts MATCH ? ORDER BY rank LIMIT 40";

      try {
        const rows = (
          scope === "all"
            ? this.db.prepare(sql).all(ftsQuery)
            : this.db.prepare(sql).all(scope, ftsQuery)
        ) as Array<{ path: string; rank: number }>;

        // bm25() in SQLite is negative (closer to -infinity is better)
        for (const r of rows) {
          if (scope !== "daily" && r.path.startsWith("digest/archive/")) continue;
          const positive = Math.max(0.01, -r.rank);
          ftsScores.set(r.path, positive);
        }
      } catch {
        // Fallback if query syntax fails
      }
    }

    // Optional vector similarity
    const vecScores = new Map<string, number>();

    const candidateSql =
      scope === "all"
        ? "SELECT path, layer, name, description, tags_json, body, embedding FROM docs WHERE NOT (layer = 'digest' AND category = 'archive')"
        : scope === "digest"
          ? "SELECT path, layer, name, description, tags_json, body, embedding FROM docs WHERE layer = 'digest' AND category IN ('personal', 'projects', 'reference')"
          : "SELECT path, layer, name, description, tags_json, body, embedding FROM docs WHERE layer = ?";
    const allDocs = (
      scope === "daily"
        ? this.db.prepare(candidateSql).all("daily")
        : this.db.prepare(candidateSql).all()
    ) as Array<{
      path: string;
      layer: "digest" | "daily" | "other";
      name: string;
      description: string;
      tags_json: string;
      body: string;
      embedding: Uint8Array | null;
    }>;

    if (queryVec) {
      for (const doc of allDocs) {
        if (!doc.embedding) continue;
        const vec = new Float32Array(
          doc.embedding.buffer,
          doc.embedding.byteOffset,
          doc.embedding.byteLength / 4
        );
        const sim = cosineSimilarity(queryVec, vec);
        if (sim > 0.25) vecScores.set(doc.path, sim);
      }
    }

    // Normalize FTS scores to [0, 1]
    const maxFts = Math.max(1e-6, ...ftsScores.values());
    const scored: SearchHit[] = [];

    for (const doc of allDocs) {
      const ftsRaw = ftsScores.get(doc.path) ?? 0;
      const vecRaw = vecScores.get(doc.path) ?? 0;
      if (ftsRaw === 0 && vecRaw === 0) continue;

      const ftsNorm = ftsRaw / maxFts;
      let score = queryVec
        ? this.cfg.search.ftsWeight * ftsNorm + this.cfg.search.vectorWeight * vecRaw
        : ftsNorm;

      if (scope === "all" && doc.layer === "digest") {
        score *= this.cfg.search.digestBoost;
      }

      scored.push({
        path: doc.path,
        layer: doc.layer,
        name: doc.name,
        description: doc.description,
        tags: JSON.parse(doc.tags_json) as string[],
        score: Number(score.toFixed(4)),
        snippet: buildSmartSnippet(doc.body, query, maxChars),
      });
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit);
  }

  /** Layer 3 progressive disclosure: read full markdown note by relative path. */
  readNote(relPath: string): ParsedNote | null {
    if (!isSafeRelPath(relPath)) {
      throw new Error(`Invalid relative markdown path: ${relPath}`);
    }
    const absPath = path.join(this.cfg.dataDir, normalizeRelPath(relPath));
    if (!fs.existsSync(absPath)) return null;
    return parseMarkdownFile(absPath, this.cfg.dataDir);
  }

  /** List parsed daily notes for a specific YYYY-MM-DD date, newest first. */
  listDailyNotesByDate(date: string): ParsedNote[] {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return [];
    const dayDir = path.join(this.cfg.dataDir, "daily", date);
    return walkMarkdownFiles(dayDir)
      .map((abs) => parseMarkdownFile(abs, this.cfg.dataDir))
      .sort(
        (a, b) =>
          b.updatedAtMs - a.updatedAtMs || a.relPath.localeCompare(b.relPath)
      );
  }

  async writeDailyNote(input: {
    relPath?: string;
    slug: string;
    name: string;
    description: string;
    tags?: string[];
    body: string;
    date?: string;
    source?: string;
    updatedAt?: string;
    extraFrontmatter?: Record<string, unknown>;
  }): Promise<string> {
    const date = input.date ?? formatLocalDate();
    let relPath: string;
    if (input.relPath) {
      const norm = normalizeRelPath(input.relPath);
      if (
        !isSafeRelPath(norm) ||
        !/^daily\/\d{4}-\d{2}-\d{2}\/[^/]+\.md$/.test(norm)
      ) {
        throw new Error(
          `Daily path must match daily/YYYY-MM-DD/<file>.md, got: ${input.relPath}`
        );
      }
      relPath = norm;
    } else {
      const safeSlug = input.slug
        .toLowerCase()
        .replace(/[^a-z0-9\-_]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 64) || "note";
      relPath = `daily/${date}/${safeSlug}.md`;
    }

    const absPath = path.join(this.cfg.dataDir, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });

    const existingExtra = fs.existsSync(absPath)
      ? extractExtraFrontmatterFromRaw(fs.readFileSync(absPath, "utf8"))
      : {};
    const extraFrontmatter: Record<string, unknown> = {
      ...existingExtra,
      ...(input.source ? { source: input.source } : {}),
      ...(input.extraFrontmatter ?? {}),
    };

    const content = serializeMarkdownNote({
      name: input.name,
      description: input.description,
      tags: input.tags ?? [],
      updatedAt: input.updatedAt ?? formatLocalIsoTimestamp(),
      extraFrontmatter:
        Object.keys(extraFrontmatter).length > 0 ? extraFrontmatter : undefined,
      body: input.body,
    });
    fs.writeFileSync(absPath, content, "utf8");
    await this.reindex();
    return relPath;
  }

  async upsertDigestNote(input: {
    relPath: string;
    name: string;
    description: string;
    kind?: string;
    project?: string;
    tags?: string[];
    body: string;
    updatedAt?: string;
    extraFrontmatter?: Record<string, unknown>;
  }): Promise<string> {
    const norm = normalizeRelPath(input.relPath);
    if (!isSafeRelPath(norm) || !DIGEST_PATH_REGEX.test(norm)) {
      throw new Error(
        `Digest path must match digest/{personal|projects|reference|archive}/<file>.md, got: ${input.relPath}`
      );
    }
    const absPath = path.join(this.cfg.dataDir, norm);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });

    const exists = fs.existsSync(absPath);
    const existingRaw = exists ? fs.readFileSync(absPath, "utf8") : "";
    const existingExtra = exists
      ? extractExtraFrontmatterFromRaw(existingRaw)
      : {};
    const resolvedProject =
      input.project !== undefined
        ? input.project.trim() || undefined
        : exists
          ? parseMarkdownFile(absPath, this.cfg.dataDir).project
          : undefined;
    const extraFrontmatter: Record<string, unknown> = {
      ...existingExtra,
      ...(input.extraFrontmatter ?? {}),
    };

    const content = serializeMarkdownNote({
      name: input.name,
      description: input.description,
      kind: input.kind ?? "note",
      project: resolvedProject,
      tags: input.tags ?? [],
      updatedAt: input.updatedAt ?? formatLocalIsoTimestamp(),
      extraFrontmatter:
        Object.keys(extraFrontmatter).length > 0 ? extraFrontmatter : undefined,
      body: input.body,
    });
    fs.writeFileSync(absPath, content, "utf8");
    await this.reindex();
    return norm;
  }

  /** List all indexed notes (metadata only) for sidebar navigation. */
  listAllNotes(): Array<{
    path: string;
    layer: "digest" | "daily" | "other";
    category: string;
    name: string;
    description: string;
    project: string;
    tags: string[];
    mtimeMs: number;
    updatedAt: string;
    updatedAtMs: number;
  }> {
    const rows = this.db
      .prepare(
        "SELECT path, layer, category, name, description, project, tags_json, mtime_ms, updated_at, updated_at_ms FROM docs ORDER BY layer, category DESC, path ASC"
      )
      .all() as Array<{
      path: string;
      layer: "digest" | "daily" | "other";
      category: string;
      name: string;
      description: string;
      project: string;
      tags_json: string;
      mtime_ms: number;
      updated_at: string;
      updated_at_ms: number;
    }>;

    return rows.map((r) => {
      const updatedAtMs = r.updated_at_ms > 0 ? r.updated_at_ms : r.mtime_ms;
      const updatedAt =
        r.updated_at || formatLocalIsoTimestamp(new Date(updatedAtMs));
      return {
        path: r.path,
        layer: r.layer,
        category: r.category,
        name: r.name,
        description: r.description,
        project: r.project || "",
        tags: JSON.parse(r.tags_json) as string[],
        mtimeMs: r.mtime_ms,
        updatedAt,
        updatedAtMs,
      };
    });
  }

  /** Save raw markdown content to an existing or valid relative path and reindex. */
  async saveRawNote(
    relPath: string,
    rawContent: string,
    options?: { updatedAt?: string }
  ): Promise<string> {
    const norm = normalizeRelPath(relPath);
    if (!isSafeRelPath(norm)) {
      throw new Error(`Invalid relative markdown path: ${relPath}`);
    }
    const absPath = path.join(this.cfg.dataDir, norm);
    if (fs.existsSync(absPath)) {
      const existingRaw = fs.readFileSync(absPath, "utf8");
      if (
        existingRaw.replace(/\r\n/g, "\n") === rawContent.replace(/\r\n/g, "\n")
      ) {
        return norm;
      }
    }
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    const nextContent = upsertFrontmatterUpdatedAt(
      rawContent,
      options?.updatedAt ?? formatLocalIsoTimestamp()
    );
    fs.writeFileSync(absPath, nextContent, "utf8");
    await this.reindex();
    return norm;
  }

  /** Delete a note by relative path and update index. */
  async deleteNote(relPath: string): Promise<boolean> {
    const norm = normalizeRelPath(relPath);
    if (!isSafeRelPath(norm)) {
      throw new Error(`Invalid relative markdown path: ${relPath}`);
    }
    const absPath = path.join(this.cfg.dataDir, norm);
    if (!fs.existsSync(absPath)) return false;
    fs.unlinkSync(absPath);
    await this.reindex({ withEmbeddings: false });
    return true;
  }

  getStatus(): {
    totalFiles: number;
    digestFiles: number;
    dailyFiles: number;
    embeddedFiles: number;
    embeddingEnabled: boolean;
    llmEnabled: boolean;
  } {
    const row = this.db
      .prepare(
        `SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN layer = 'digest' THEN 1 ELSE 0 END) AS digestCount,
          SUM(CASE WHEN layer = 'daily' THEN 1 ELSE 0 END) AS dailyCount,
          SUM(CASE WHEN embedding IS NOT NULL THEN 1 ELSE 0 END) AS embCount
         FROM docs`
      )
      .get() as {
      total: number;
      digestCount: number | null;
      dailyCount: number | null;
      embCount: number | null;
    };

    return {
      totalFiles: row.total ?? 0,
      digestFiles: row.digestCount ?? 0,
      dailyFiles: row.dailyCount ?? 0,
      embeddedFiles: row.embCount ?? 0,
      embeddingEnabled: Boolean(this.ai?.hasEmbedding),
      llmEnabled: Boolean(this.ai?.hasLlm),
    };
  }
}
