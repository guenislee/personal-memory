import { AiClient } from "./ai-client.js";
import { runCollectorOnce } from "./collector.js";
import { loadConfig } from "./config.js";
import { runConsolidator } from "./consolidator.js";
import { startHttpServer } from "./mcp-server.js";
import { MemoryStore } from "./store.js";

function printHelp(): void {
  console.log(`personal-memory CLI

Commands:
  serve                         Start Streamable HTTP MCP server (default port 2433)
  reindex [--no-embed]          Rebuild SQLite FTS5 + vector index from data/
  index                         Print compact digest/ catalog
  search <query> [--scope=all]  Run tiered hybrid search
  collect [--dry-run]           Scan Antigravity/Codex/DSH transcripts into daily/
  consolidate [--days=2] [--review-overview] [--dry-run]
                                Merge recent daily/ notes into digest/ and notify
  status                        Show store and provider status
`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0] ?? "help";
  const cfg = loadConfig(process.cwd());
  const ai = new AiClient(cfg);
  const store = new MemoryStore(cfg, ai);

  try {
    if (cmd === "serve") {
      const stats = await store.reindex({ withEmbeddings: false });
      await startHttpServer(cfg, store, ai);
      console.log(
        `personal-memory MCP server listening on http://${cfg.host}:${cfg.port}/mcp (docs=${stats.totalFiles}, digest=${stats.digestFiles}, daily=${stats.dailyFiles})`
      );
      return;
    }

    if (cmd === "reindex") {
      const noEmbed = args.includes("--no-embed");
      const stats = await store.reindex({ withEmbeddings: !noEmbed });
      console.log(JSON.stringify(stats, null, 2));
      store.close();
      return;
    }

    if (cmd === "index") {
      await store.reindex({ withEmbeddings: false });
      const items = store.getDigestIndex();
      for (const i of items) {
        console.log(`[${i.path}] ${i.name} — ${i.description}`);
      }
      store.close();
      return;
    }

    if (cmd === "search") {
      const scopeArg = args.find((a) => a.startsWith("--scope="));
      const scope = (scopeArg?.split("=")[1] ?? "digest") as
        | "digest"
        | "daily"
        | "all";
      const query = args
        .slice(1)
        .filter((a) => !a.startsWith("--"))
        .join(" ")
        .trim();
      if (!query) {
        console.error("Usage: search <query> [--scope=digest|daily|all]");
        process.exitCode = 1;
        store.close();
        return;
      }
      const hits = await store.search(query, { scope });
      console.log(JSON.stringify(hits, null, 2));
      store.close();
      return;
    }

    if (cmd === "collect") {
      const dryRun = args.includes("--dry-run");
      const res = await runCollectorOnce(cfg, store, ai, { dryRun });
      console.log(JSON.stringify(res, null, 2));
      store.close();
      return;
    }

    if (cmd === "consolidate") {
      const daysArg = args.find((a) => a.startsWith("--days="));
      const sinceDays = daysArg ? Number(daysArg.split("=")[1]) || 2 : 2;
      const dryRun = args.includes("--dry-run");
      const reviewOverview = args.includes("--review-overview");
      const res = await runConsolidator(cfg, store, ai, {
        sinceDays,
        dryRun,
        reviewOverview,
      });
      console.log(JSON.stringify(res, null, 2));
      if (res.failedTasks.length > 0) {
        process.exitCode = 1;
      }
      store.close();
      return;
    }

    if (cmd === "status") {
      console.log(JSON.stringify(store.getStatus(), null, 2));
      store.close();
      return;
    }

    printHelp();
    store.close();
  } catch (err) {
    console.error(
      `[${new Date().toISOString()}] [${cmd}] ${err instanceof Error ? err.message : String(err)}`
    );
    store.close();
    process.exitCode = 1;
  }
}

void main();
