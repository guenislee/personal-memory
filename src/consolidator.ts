import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { AiClient } from "./ai-client.js";
import type { AppConfig } from "./config.js";
import {
  ACTIVE_DIGEST_PATH_REGEX,
  normalizeRelPath,
  parseMarkdownFile,
  walkMarkdownFiles,
  type ParsedNote,
} from "./markdown.js";
import {
  appendChangelog,
  notifyChange,
  type ChangeItem,
} from "./notifier.js";
import type { MemoryStore } from "./store.js";

export type { ChangeItem };

interface ConsolidatePlanTask {
  mode: "update" | "create";
  targetPath: string;
  sourceDailyPaths?: string[];
  reason?: string;
}

interface ConsolidatePlanResponse {
  summary?: string;
  tasks?: ConsolidatePlanTask[];
}

interface ConsolidateDocResponse {
  changed?: boolean;
  changeSummary?: string;
  name?: string;
  description?: string;
  kind?: string;
  project?: string;
  tags?: string[];
  body?: string;
}

interface InternalTask {
  mode: "update" | "create";
  targetPath: string;
  sourceDailyPaths: string[];
  reason: string;
  explicitlyMatched: boolean;
}

interface ConsolidatorState {
  lastOverviewReviewMs?: number;
}

export interface FailedTaskItem {
  path: string;
  error: string;
}

export interface ConsolidateResult {
  summary: string;
  changedPaths: string[];
  changes: ChangeItem[];
  failedTasks: FailedTaskItem[];
  gitCommitted: boolean;
}

const DAILY_WIKILINK_REGEX = /\[\[(daily\/[^\]|#\r\n]+\.md)(?:[|#][^\]]*)?\]\]/g;
const DAILY_PATH_REGEX = /^daily\/\d{4}-\d{2}-\d{2}\/[^/]+\.md$/;
const OVERVIEW_REVIEW_INTERVAL_MS_FACTOR = 24 * 60 * 60 * 1000;

/**
 * Extract unique normalized `daily/.../*.md` paths from wiki-links in markdown body.
 */
export function extractDailyLinks(body: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const match of body.matchAll(DAILY_WIKILINK_REGEX)) {
    const norm = normalizeRelPath(match[1]);
    if (!seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

/**
 * Ensure every required `daily/.../*.md` path is referenced in `body`, appending
 * missing entries under `## Sources` (or creating the section if absent).
 */
export function ensureSourcesPreserved(
  body: string,
  requiredDailyPaths: string[]
): string {
  const normalizedBody = body.replace(/\r\n/g, "\n").trimEnd();
  const existing = new Set(extractDailyLinks(normalizedBody));
  const missing: string[] = [];
  const added = new Set<string>();

  for (const rawPath of requiredDailyPaths) {
    const norm = normalizeRelPath(rawPath.trim());
    if (!DAILY_PATH_REGEX.test(norm)) continue;
    if (existing.has(norm) || added.has(norm)) continue;
    added.add(norm);
    missing.push(norm);
  }

  if (missing.length === 0) {
    return normalizedBody;
  }

  const missingLines = missing.map((p) => `- [[${p}]]`).join("\n");
  const sourcesHeaderMatch = normalizedBody.match(/^##\s+Sources\b[^\n]*/m);
  if (!sourcesHeaderMatch || sourcesHeaderMatch.index === undefined) {
    return `${normalizedBody}\n\n## Sources\n${missingLines}`;
  }

  const headerEnd = sourcesHeaderMatch.index + sourcesHeaderMatch[0].length;
  const afterHeader = normalizedBody.slice(headerEnd);
  const nextHeadingMatch = afterHeader.match(/\n##\s+/);
  const sectionEnd =
    nextHeadingMatch && nextHeadingMatch.index !== undefined
      ? headerEnd + nextHeadingMatch.index
      : normalizedBody.length;

  const before = normalizedBody.slice(0, sectionEnd).trimEnd();
  const after = normalizedBody.slice(sectionEnd);
  return `${before}\n${missingLines}${after}`;
}

function readGitConfigValue(dataDir: string, key: string): string {
  try {
    return execFileSync("git", ["config", key], {
      cwd: dataDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

function stripTrailingPunctuation(s: string): string {
  return s.trim().replace(/[。；;]+$/g, "");
}

function tryGitCommit(dataDir: string, subject: string, body?: string): boolean {
  if (!fs.existsSync(path.join(dataDir, ".git"))) return false;
  try {
    execFileSync("git", ["add", "daily", "digest"], {
      cwd: dataDir,
      stdio: "ignore",
    });
    const status = execFileSync("git", ["status", "--porcelain"], {
      cwd: dataDir,
      encoding: "utf8",
    }).trim();
    if (!status) return false;

    const userName = readGitConfigValue(dataDir, "user.name");
    const userEmail = readGitConfigValue(dataDir, "user.email");
    const commitArgs: string[] = [];
    if (!userName || !userEmail) {
      commitArgs.push(
        "-c",
        "user.name=Personal Memory",
        "-c",
        "user.email=personal-memory@local"
      );
    }
    commitArgs.push("commit", "-m", subject);
    if (body && body.trim()) {
      commitArgs.push("-m", body.trim());
    }
    execFileSync("git", commitArgs, { cwd: dataDir, stdio: "ignore" });
    return true;
  } catch (err) {
    console.warn(
      `[consolidator] Git commit failed: ${err instanceof Error ? err.message : String(err)}`
    );
    return false;
  }
}

function consolidatorStatePath(cfg: AppConfig): string {
  return path.join(cfg.stateDir, "consolidator-state.json");
}

function loadConsolidatorState(cfg: AppConfig): ConsolidatorState {
  const filePath = consolidatorStatePath(cfg);
  try {
    if (!fs.existsSync(filePath)) return {};
    const parsed = JSON.parse(
      fs.readFileSync(filePath, "utf8")
    ) as Partial<ConsolidatorState>;
    if (!parsed || typeof parsed !== "object") return {};
    return typeof parsed.lastOverviewReviewMs === "number" &&
      Number.isFinite(parsed.lastOverviewReviewMs)
      ? { lastOverviewReviewMs: parsed.lastOverviewReviewMs }
      : {};
  } catch {
    return {};
  }
}

function saveConsolidatorState(cfg: AppConfig, state: ConsolidatorState): void {
  const filePath = consolidatorStatePath(cfg);
  try {
    fs.mkdirSync(cfg.stateDir, { recursive: true });
    const suffix = `${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
    const tmpPath = `${filePath}.${suffix}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    console.warn(
      `[consolidator] Failed to persist consolidator-state.json: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

function formatStage1Prompt(
  digestIndex: ReturnType<MemoryStore["getDigestIndex"]>,
  livingSet: Set<string>,
  recentDaily: ParsedNote[],
  sinceDays: number
): string {
  const projectCounts = new Map<string, number>();
  for (const d of digestIndex) {
    if (d.project) {
      projectCounts.set(d.project, (projectCounts.get(d.project) ?? 0) + 1);
    }
  }

  const indexLines = digestIndex.map((d) => {
    const badges: string[] = [];
    if (livingSet.has(d.path)) badges.push("活总览文档");
    if (d.project) {
      const count = projectCounts.get(d.project) ?? 1;
      badges.push(`project: ${d.project} | ${count}/3`);
    }
    const tagStr = badges.length > 0 ? ` [${badges.join("; ")}]` : "";
    return `- ${d.path}${tagStr} | ${d.name} | ${d.description}`;
  });

  return [
    "## 现有活跃 digest 目录清单",
    indexLines.length > 0 ? indexLines.join("\n") : "（暂无活跃 digest 文档）",
    "",
    `## 近 ${sinceDays} 天新增或更新的 daily 笔记（共 ${recentDaily.length} 篇）`,
    recentDaily
      .map(
        (n) =>
          `### ${n.relPath}\n标题：${n.name}\n摘要：${n.description}\n正文：\n${n.body.slice(0, 2500)}`
      )
      .join("\n\n---\n\n"),
  ].join("\n");
}

function formatStage2Prompt(params: {
  task: InternalTask;
  effectiveMode: "update" | "create";
  isLivingOverview: boolean;
  existingNote: ParsedNote | null;
  existingDailyLinks: string[];
  matchedDaily: ParsedNote[];
  recentDigestsSinceReview: Array<{
    path: string;
    name: string;
    description: string;
    updatedAt: string;
  }>;
  catalogLines: string[];
}): string {
  const {
    task,
    effectiveMode,
    isLivingOverview,
    existingNote,
    existingDailyLinks,
    matchedDaily,
    recentDigestsSinceReview,
    catalogLines,
  } = params;

  const parts: string[] = [
    "## 编辑任务",
    `- 操作模式：${effectiveMode}`,
    `- 目标路径：${task.targetPath}`,
    `- 是否为活总览文档：${isLivingOverview ? "是 [活总览文档]" : "否"}`,
    `- 修订要点：${task.reason || "整合近期相关笔记"}`,
    "",
  ];

  if (existingNote) {
    parts.push(
      "## 现有目标 digest 文档完整内容",
      `- 标题 (name)：${existingNote.name}`,
      `- 摘要 (description)：${existingNote.description}`,
      `- 分类 (kind)：${existingNote.kind || "note"}`,
      `- 所属项目 (project)：${existingNote.project || "（无）"}`,
      `- 标签 (tags)：${existingNote.tags.join(", ") || "（无）"}`,
      `- 更新时间 (updated_at)：${existingNote.updatedAt}`,
      `- 已有 ## Sources 链接（必须全部保留）：${existingDailyLinks.join(", ") || "（无）"}`,
      "",
      "### 现有完整正文",
      existingNote.body,
      ""
    );
  }

  if (matchedDaily.length > 0) {
    parts.push(
      `## 本次待融合的 daily 笔记（共 ${matchedDaily.length} 篇）`,
      matchedDaily
        .map(
          (n) =>
            `### ${n.relPath}\n标题：${n.name}\n摘要：${n.description}\n正文：\n${n.body.slice(0, 6000)}`
        )
        .join("\n\n---\n\n"),
      ""
    );
  }

  if (isLivingOverview && recentDigestsSinceReview.length > 0) {
    parts.push(
      "## 近期更新的活跃 digest 摘要（供活总览校准参考）",
      recentDigestsSinceReview
        .map(
          (d) =>
            `- ${d.path} (${d.updatedAt.slice(0, 10)}) | ${d.name} | ${d.description}`
        )
        .join("\n"),
      ""
    );
  }

  parts.push(
    "## 活跃 digest 目录简表（供跨文档引用与复用 project 名）",
    catalogLines.length > 0 ? catalogLines.join("\n") : "（暂无）"
  );

  return parts.join("\n");
}

function isSameDigestState(
  existingNote: ParsedNote,
  next: {
    name: string;
    description: string;
    kind: string;
    project?: string;
    tags: string[];
    body: string;
  }
): boolean {
  const normBody = (s: string) => s.replace(/\r\n/g, "\n").trim();
  const normProj = (s?: string) => (s ?? "").trim();
  return (
    existingNote.name === next.name &&
    existingNote.description === next.description &&
    (existingNote.kind || "note") === next.kind &&
    normProj(existingNote.project) === normProj(next.project) &&
    JSON.stringify(existingNote.tags) === JSON.stringify(next.tags) &&
    normBody(existingNote.body) === normBody(next.body)
  );
}

/**
 * Two-stage consolidator:
 * 1) Plan updates/creates from digest index + recent daily notes.
 * 2) Read full existing target digest body before merging, with guardrails for
 *    `## Sources` retention, truncation protection, and living-overview calibration.
 */
export async function runConsolidator(
  cfg: AppConfig,
  store: MemoryStore,
  ai: AiClient,
  options?: { sinceDays?: number; dryRun?: boolean; reviewOverview?: boolean }
): Promise<ConsolidateResult> {
  if (!ai.hasLlm) {
    throw new Error("LLM_API_KEY is required to run consolidate.");
  }

  const nowMs = Date.now();
  const sinceDays = options?.sinceDays ?? 2;
  const cutoffMs = nowMs - sinceDays * OVERVIEW_REVIEW_INTERVAL_MS_FACTOR;
  const dailyDir = path.join(cfg.dataDir, "daily");
  const recentDaily = walkMarkdownFiles(dailyDir)
    .filter((f) => !/daily[\\/]\d{4}-\d{2}-\d{2}\.md$/.test(f))
    .map((f) => parseMarkdownFile(f, cfg.dataDir))
    .filter((note) => note.updatedAtMs >= cutoffMs);

  const livingPathsRaw = cfg.consolidator.livingOverviewPaths ?? [];
  const existingLivingPaths: string[] = [];
  const livingSeen = new Set<string>();
  for (const raw of livingPathsRaw) {
    const norm = normalizeRelPath(raw);
    if (livingSeen.has(norm)) continue;
    if (!ACTIVE_DIGEST_PATH_REGEX.test(norm)) continue;
    if (store.readNote(norm) !== null) {
      livingSeen.add(norm);
      existingLivingPaths.push(norm);
    }
  }
  const livingSet = new Set(existingLivingPaths);

  const state = loadConsolidatorState(cfg);
  const reviewDays = cfg.consolidator.overviewReviewDays ?? 7;
  const cutoffOverviewMs =
    state.lastOverviewReviewMs ??
    nowMs - Math.max(1, reviewDays) * OVERVIEW_REVIEW_INTERVAL_MS_FACTOR;

  const recentDigestsSinceReview = store
    .listAllNotes()
    .filter(
      (n) =>
        n.layer === "digest" &&
        n.category !== "archive" &&
        !livingSet.has(n.path) &&
        n.updatedAtMs > cutoffOverviewMs
    )
    .map((n) => ({
      path: n.path,
      name: n.name,
      description: n.description,
      updatedAt: n.updatedAt,
    }));

  const dueBySchedule =
    reviewDays > 0 &&
    (state.lastOverviewReviewMs === undefined ||
      nowMs - state.lastOverviewReviewMs >=
        reviewDays * OVERVIEW_REVIEW_INTERVAL_MS_FACTOR) &&
    (recentDaily.length > 0 || recentDigestsSinceReview.length > 0);

  const overviewReviewActive =
    existingLivingPaths.length > 0 &&
    (Boolean(options?.reviewOverview) || dueBySchedule);

  if (recentDaily.length === 0 && !overviewReviewActive) {
    const summary = `近 ${sinceDays} 天没有新增 daily 笔记，无需整理。`;
    if (!options?.dryRun) {
      appendChangelog(cfg, "Personal Memory 自动整理（无变更）", summary);
    }
    return {
      summary,
      changedPaths: [],
      changes: [],
      failedTasks: [],
      gitCommitted: false,
    };
  }

  const digestIndex = store.getDigestIndex();
  const taskMap = new Map<string, InternalTask>();
  let planSummary = "";

  if (recentDaily.length > 0) {
    const planSystemPrompt = fs.readFileSync(
      path.join(cfg.promptsDir, "consolidate-plan.md"),
      "utf8"
    );
    const planUserPrompt = formatStage1Prompt(
      digestIndex,
      livingSet,
      recentDaily,
      sinceDays
    );
    let plan: ConsolidatePlanResponse;
    try {
      plan = await ai.completeJson<ConsolidatePlanResponse>({
        systemPrompt: planSystemPrompt,
        userPrompt: planUserPrompt,
        temperature: 0.2,
        jsonParseRetries: 1,
      });
    } catch (err) {
      const msg = (err instanceof Error ? err.message : String(err))
        .replace(/\s*\r?\n\s*/g, " ")
        .trim();
      console.error(
        `[consolidator ${new Date().toISOString()}] Stage 1 planning failed: ${msg}`
      );
      if (!options?.dryRun) {
        appendChangelog(
          cfg,
          "Personal Memory 自动整理（失败）",
          `第一阶段规划失败：${msg}`
        );
      }
      throw err;
    }
    planSummary = plan.summary?.trim() || "";

    for (const rawTask of plan.tasks ?? []) {
      const normPath = normalizeRelPath(rawTask.targetPath ?? "");
      if (!ACTIVE_DIGEST_PATH_REGEX.test(normPath)) {
        console.warn(
          `[consolidator] Skipping non-active digest target path: ${rawTask.targetPath}`
        );
        continue;
      }

      const incomingSources = (rawTask.sourceDailyPaths ?? [])
        .map((p) => normalizeRelPath(p.trim()))
        .filter((p) => DAILY_PATH_REGEX.test(p));
      const reason = rawTask.reason?.trim() || "";

      const existingTask = taskMap.get(normPath);
      if (existingTask) {
        const mergedSet = new Set(existingTask.sourceDailyPaths);
        for (const s of incomingSources) mergedSet.add(s);
        existingTask.sourceDailyPaths = [...mergedSet];
        if (reason) {
          existingTask.reason = existingTask.reason
            ? `${existingTask.reason}；${reason}`
            : reason;
        }
      } else {
        taskMap.set(normPath, {
          mode: rawTask.mode === "create" ? "create" : "update",
          targetPath: normPath,
          sourceDailyPaths: [...new Set(incomingSources)],
          reason,
          explicitlyMatched: true,
        });
      }
    }
  }

  if (overviewReviewActive) {
    for (const livingPath of existingLivingPaths) {
      if (!taskMap.has(livingPath)) {
        taskMap.set(livingPath, {
          mode: "update",
          targetPath: livingPath,
          sourceDailyPaths: [],
          reason:
            "定期活总览校准：对照近期日常笔记与活跃摘要变更，微调措辞并刷新过时状态；若无需变动请返回 changed: false",
          explicitlyMatched: false,
        });
      }
    }
  }

  const tasks = [...taskMap.values()];
  if (tasks.length === 0) {
    const finalSummary = planSummary || "无长期摘要变更";
    if (!options?.dryRun) {
      appendChangelog(
        cfg,
        "Personal Memory 自动整理（无变更）",
        `${finalSummary}（已扫描近 ${sinceDays} 天共 ${recentDaily.length} 篇 daily 笔记）`
      );
    }
    return {
      summary: finalSummary,
      changedPaths: [],
      changes: [],
      failedTasks: [],
      gitCommitted: false,
    };
  }

  const editSystemPrompt = fs.readFileSync(
    path.join(cfg.promptsDir, "consolidate-digest.md"),
    "utf8"
  );
  const recentDailyMap = new Map(recentDaily.map((n) => [n.relPath, n]));
  const catalogLines = digestIndex.map(
    (d) => `- ${d.path}${d.project ? ` [project: ${d.project}]` : ""} | ${d.name}`
  );

  const changedPaths: string[] = [];
  const changes: ChangeItem[] = [];
  const changeSummaries: string[] = [];
  const dryRunNotes: string[] = [];
  const failedTasks: FailedTaskItem[] = [];
  const failedPathSet = new Set<string>();

  for (const task of tasks) {
    try {
      const existingNote = store.readNote(task.targetPath);
      const effectiveMode: "update" | "create" = existingNote ? "update" : "create";
      const existingDailyLinks = existingNote
        ? extractDailyLinks(existingNote.body)
        : [];

      const matchedDaily: ParsedNote[] = [];
      const seenDaily = new Set<string>();
      for (const rel of task.sourceDailyPaths) {
        if (seenDaily.has(rel)) continue;
        const hit =
          recentDailyMap.get(rel) ??
          (rel.startsWith("daily/") ? store.readNote(rel) : null);
        if (hit) {
          seenDaily.add(rel);
          matchedDaily.push(hit);
        }
      }
      const effectiveMatchedDaily =
        matchedDaily.length > 0 ? matchedDaily : recentDaily;

      const editUserPrompt = formatStage2Prompt({
        task,
        effectiveMode,
        isLivingOverview: livingSet.has(task.targetPath),
        existingNote,
        existingDailyLinks,
        matchedDaily: effectiveMatchedDaily,
        recentDigestsSinceReview,
        catalogLines,
      });

      const docRes = await ai.completeJson<ConsolidateDocResponse>({
        systemPrompt: editSystemPrompt,
        userPrompt: editUserPrompt,
        temperature: 0.2,
        jsonParseRetries: 1,
      });

      if (docRes.changed === false || !docRes.body || !docRes.body.trim()) {
        continue;
      }

      const requiredSources = [
        ...existingDailyLinks,
        ...(task.explicitlyMatched
          ? effectiveMatchedDaily.map((n) => n.relPath)
          : []),
      ];
      const finalBody = ensureSourcesPreserved(docRes.body.trim(), requiredSources);

      if (
        existingNote &&
        existingNote.body.length >= 800 &&
        finalBody.length < Math.floor(existingNote.body.length * 0.35)
      ) {
        console.warn(
          `[consolidator] Skipping catastrophic truncation for ${task.targetPath}: ${existingNote.body.length} -> ${finalBody.length} chars`
        );
        continue;
      }

      const nextName = docRes.name?.trim() || existingNote?.name || task.targetPath;
      const nextDesc =
        docRes.description?.trim() ?? existingNote?.description ?? "";
      const nextKind =
        docRes.kind?.trim() || existingNote?.kind || "note";
      const nextProject = docRes.project?.trim()
        ? docRes.project.trim()
        : existingNote?.project;
      const nextTags = docRes.tags ?? existingNote?.tags ?? [];

      if (
        existingNote &&
        isSameDigestState(existingNote, {
          name: nextName,
          description: nextDesc,
          kind: nextKind,
          project: nextProject,
          tags: nextTags,
          body: finalBody,
        })
      ) {
        continue;
      }

      const perDocSummary = docRes.changeSummary?.trim();
      if (!options?.dryRun) {
        const saved = await store.upsertDigestNote({
          relPath: task.targetPath,
          name: nextName,
          description: nextDesc,
          kind: nextKind,
          project: nextProject,
          tags: nextTags,
          body: finalBody,
        });
        changedPaths.push(saved);
        const itemSummary = perDocSummary || task.reason || "已更新长期摘要";
        changes.push({ path: saved, summary: itemSummary });
        if (perDocSummary) {
          changeSummaries.push(stripTrailingPunctuation(perDocSummary));
        }
      } else if (perDocSummary) {
        dryRunNotes.push(`[dry-run] ${task.targetPath}: ${perDocSummary}`);
      }
    } catch (err) {
      const msg = (err instanceof Error ? err.message : String(err))
        .replace(/\s*\r?\n\s*/g, " ")
        .trim();
      console.error(
        `[consolidator ${new Date().toISOString()}] Task failed for ${task.targetPath}: ${msg}`
      );
      failedTasks.push({ path: task.targetPath, error: msg });
      failedPathSet.add(task.targetPath);
      continue;
    }
  }

  if (
    !options?.dryRun &&
    overviewReviewActive &&
    existingLivingPaths.every((p) => !failedPathSet.has(p))
  ) {
    saveConsolidatorState(cfg, { lastOverviewReviewMs: Date.now() });
  }

  let gitCommitted = false;
  const finalSummary = options?.dryRun
    ? dryRunNotes.join("；") || planSummary || "无长期摘要变更"
    : changeSummaries.join("；") || planSummary || "无长期摘要变更";

  if (!options?.dryRun && changedPaths.length > 0 && cfg.consolidator.autoGitCommit) {
    let commitSubject: string;
    let commitBody: string | undefined;
    if (changes.length === 1) {
      commitSubject = `memory(digest): ${stripTrailingPunctuation(changes[0].summary) || changes[0].path}`;
      commitBody = `- ${changes[0].path}: ${changes[0].summary}`;
    } else if (changes.length > 1) {
      commitSubject = `memory(digest): 更新 ${changes.length} 篇长期摘要`;
      commitBody = changes.map((c) => `- ${c.path}: ${c.summary}`).join("\n");
    } else {
      commitSubject = `memory(digest): ${finalSummary || "auto consolidate"}`;
    }
    gitCommitted = tryGitCommit(cfg.dataDir, commitSubject, commitBody);
  }

  if (!options?.dryRun) {
    const failureExtraLines = failedTasks.map(
      (f) => `失败：${f.path}（${f.error}）`
    );
    if (changedPaths.length > 0) {
      const title =
        failedTasks.length > 0
          ? "Personal Memory 长期摘要已更新（部分失败）"
          : "Personal Memory 长期摘要已更新";
      if (cfg.consolidator.notifyOnChange) {
        await notifyChange(
          cfg,
          title,
          finalSummary || "已完成自动合并",
          changedPaths,
          changes,
          failureExtraLines
        );
      } else if (failedTasks.length > 0) {
        appendChangelog(
          cfg,
          title,
          finalSummary || "已完成自动合并",
          changedPaths,
          undefined,
          changes,
          failureExtraLines
        );
      }
    } else if (failedTasks.length > 0) {
      appendChangelog(
        cfg,
        "Personal Memory 自动整理（失败）",
        `本次整理全部失败（共 ${failedTasks.length} 篇）`,
        [],
        undefined,
        [],
        failureExtraLines
      );
    } else {
      appendChangelog(
        cfg,
        "Personal Memory 自动整理（无变更）",
        `${finalSummary}（已扫描近 ${sinceDays} 天共 ${recentDaily.length} 篇 daily 笔记）`
      );
    }
  }

  return {
    summary: finalSummary,
    changedPaths,
    changes,
    failedTasks,
    gitCommitted,
  };
}
