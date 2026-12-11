import fs from "node:fs";
import path from "node:path";

export interface SourceConfig {
  enabled: boolean;
  dir: string;
}

export interface AppConfig {
  host: string;
  port: number;
  dataDir: string;
  stateDir: string;
  promptsDir: string;
  authToken: string;
  llm: {
    provider: "gemini" | "openai-compatible";
    apiKey: string;
    baseUrl: string;
    model: string;
    fallbackModel: string;
    paidApiKey: string;
    paidBaseUrl: string;
    paidModel: string;
    paidFallbackModel: string;
  };
  embedding: {
    provider: "gemini" | "openai-compatible" | "none";
    apiKey: string;
    baseUrl: string;
    model: string;
    paidApiKey: string;
    paidBaseUrl: string;
  };
  notifyWebhookUrl: string;
  collector: {
    idleMinutes: number;
    pollIntervalMinutes: number;
    maxTranscriptChars: number;
    maxTurnChars: number;
    skipMarkers: string[];
    excludePathSubstrings: string[];
    sources: {
      antigravity: SourceConfig;
      codex: SourceConfig;
      dsh: SourceConfig;
    };
  };
  consolidator: {
    autoGitCommit: boolean;
    notifyOnChange: boolean;
    livingOverviewPaths: string[];
    overviewReviewDays: number;
  };
  search: {
    defaultLimit: number;
    maxSnippetChars: number;
    digestBoost: number;
    vectorWeight: number;
    ftsWeight: number;
  };
}

function loadDotEnv(envPath: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(envPath)) return out;
  const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

export function loadConfig(projectRoot = process.cwd()): AppConfig {
  const fileEnv = loadDotEnv(path.join(projectRoot, ".env"));
  const env = (key: string, fallback = ""): string =>
    process.env[key] ?? fileEnv[key] ?? fallback;

  let jsonCfg: Partial<AppConfig> = {};
  const cfgPath = fs.existsSync(path.join(projectRoot, "config.json"))
    ? path.join(projectRoot, "config.json")
    : path.join(projectRoot, "config.example.json");
  if (fs.existsSync(cfgPath)) {
    jsonCfg = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as Partial<AppConfig>;
  }

  const dataDir = path.resolve(projectRoot, env("MEMORY_DATA_DIR", "./data"));
  const stateDir = path.resolve(projectRoot, env("MEMORY_STATE_DIR", "./state"));
  const promptsDir = path.resolve(projectRoot, "./prompts");

  const llmProviderRaw = env("LLM_PROVIDER", "gemini");
  const llmProvider =
    llmProviderRaw === "openai-compatible" ? "openai-compatible" : "gemini";

  const embProviderRaw = env("EMBEDDING_PROVIDER", "gemini");
  const embProvider =
    embProviderRaw === "openai-compatible"
      ? "openai-compatible"
      : embProviderRaw === "none"
        ? "none"
        : "gemini";

  const defaultCollector: AppConfig["collector"] = {
    idleMinutes: 15,
    pollIntervalMinutes: 10,
    maxTranscriptChars: 48000,
    maxTurnChars: 5000,
    skipMarkers: ["#skip", "#drop", "#不记录", "#临时", "#作废"],
    excludePathSubstrings: ["scratch-secret", "private-temp"],
    sources: {
      antigravity: { enabled: true, dir: "" },
      codex: { enabled: true, dir: "" },
      dsh: { enabled: true, dir: "" },
    },
  };

  const llmBaseUrl = env(
    "LLM_BASE_URL",
    llmProvider === "gemini"
      ? "https://generativelanguage.googleapis.com/v1beta"
      : "https://api.openai.com/v1"
  );
  const llmModel = env(
    "LLM_MODEL",
    llmProvider === "gemini" ? "gemini-4-hydrogen" : "gpt-4.1-mini"
  );
  const llmFallbackModel = env(
    "LLM_FALLBACK_MODEL",
    llmProvider === "gemini" ? "gemini-3.8-flash" : ""
  );
  const llmPaidApiKey = env("LLM_PAID_API_KEY", "");
  const llmPaidBaseUrl = env("LLM_PAID_BASE_URL", llmBaseUrl) || llmBaseUrl;
  const llmPaidModel = env("LLM_PAID_MODEL", llmModel) || llmModel;
  const llmPaidFallbackModel = env("LLM_PAID_FALLBACK_MODEL", llmFallbackModel);

  const embBaseUrl = env(
    "EMBEDDING_BASE_URL",
    embProvider === "gemini"
      ? "https://generativelanguage.googleapis.com/v1beta"
      : "https://api.openai.com/v1"
  );
  const embPaidApiKey =
    env(
      "EMBEDDING_PAID_API_KEY",
      embProvider === llmProvider ? llmPaidApiKey : ""
    ) || (embProvider === llmProvider ? llmPaidApiKey : "");
  const embPaidBaseUrl =
    env("EMBEDDING_PAID_BASE_URL", embBaseUrl) || embBaseUrl;

  return {
    host: env("MEMORY_HOST", "127.0.0.1"),
    port: Number(env("MEMORY_PORT", "2433")) || 2433,
    dataDir,
    stateDir,
    promptsDir,
    authToken: env("MEMORY_AUTH_TOKEN", ""),
    llm: {
      provider: llmProvider,
      apiKey: env("LLM_API_KEY", ""),
      baseUrl: llmBaseUrl,
      model: llmModel,
      fallbackModel: llmFallbackModel,
      paidApiKey: llmPaidApiKey,
      paidBaseUrl: llmPaidBaseUrl,
      paidModel: llmPaidModel,
      paidFallbackModel: llmPaidFallbackModel,
    },
    embedding: {
      provider: embProvider,
      apiKey: env("EMBEDDING_API_KEY", env("LLM_API_KEY", "")),
      baseUrl: embBaseUrl,
      model: env(
        "EMBEDDING_MODEL",
        embProvider === "gemini" ? "gemini-embedding-001" : "text-embedding-3-small"
      ),
      paidApiKey: embPaidApiKey,
      paidBaseUrl: embPaidBaseUrl,
    },
    notifyWebhookUrl: env("NOTIFY_WEBHOOK_URL", ""),
    collector: {
      ...defaultCollector,
      ...(jsonCfg.collector ?? {}),
      sources: {
        ...defaultCollector.sources,
        ...(jsonCfg.collector?.sources ?? {}),
      },
    },
    consolidator: {
      autoGitCommit: jsonCfg.consolidator?.autoGitCommit ?? true,
      notifyOnChange: jsonCfg.consolidator?.notifyOnChange ?? true,
      livingOverviewPaths: jsonCfg.consolidator?.livingOverviewPaths ?? [
        "digest/personal/user-profile-overview.md",
        "digest/personal/active-projects-directory.md",
      ],
      overviewReviewDays: jsonCfg.consolidator?.overviewReviewDays ?? 7,
    },
    search: {
      defaultLimit: jsonCfg.search?.defaultLimit ?? 5,
      maxSnippetChars: jsonCfg.search?.maxSnippetChars ?? 600,
      digestBoost: jsonCfg.search?.digestBoost ?? 1.6,
      vectorWeight: jsonCfg.search?.vectorWeight ?? 0.6,
      ftsWeight: jsonCfg.search?.ftsWeight ?? 0.4,
    },
  };
}
