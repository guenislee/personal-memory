import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { AiClient } from "./ai-client.js";
import { ingestTranscript } from "./collector.js";
import type { AppConfig } from "./config.js";
import { IngestLockTimeoutError } from "./ingest-lock.js";
import { DIGEST_PATH_REGEX } from "./markdown.js";
import type { MemoryStore } from "./store.js";

function createMcpServer(store: MemoryStore): McpServer {
  const server = new McpServer({
    name: "personal-memory",
    version: "0.1.0",
  });

  // Layer 1: Compact digest index
  server.tool(
    "memory_index",
    "List all active long-term digest notes under digest/{personal|projects|reference}/ (excluding digest/archive/). Call this first to see what active long-term memories exist without bloating context.",
    {},
    async () => {
      const items = store.getDigestIndex();
      if (items.length === 0) {
        return { content: [{ type: "text", text: "Digest index is empty." }] };
      }
      const lines = items.map(
        (i) =>
          `- [${i.path}]${i.project ? ` (${i.project})` : ""} ${i.name} — ${i.description}${i.tags.length ? ` (tags: ${i.tags.join(", ")})` : ""}`
      );
      return {
        content: [{ type: "text", text: lines.join("\n") }],
      };
    }
  );

  // Layer 2: Tiered hybrid search
  server.tool(
    "memory_search",
    "Search personal memory with tiered progressive disclosure. Defaults to searching active digest/ notes first (excluding digest/archive/, with fallback to daily/) and returns bounded snippets.",
    {
      query: z.string().min(1).describe("Focused search query"),
      scope: z
        .enum(["digest", "daily", "all"])
        .optional()
        .describe("Search scope (default: digest first with daily fallback)"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(15)
        .optional()
        .describe("Max hits to return (default: 5)"),
    },
    async ({ query, scope, limit }) => {
      const hits = await store.search(query, { scope, limit });
      if (hits.length === 0) {
        return {
          content: [{ type: "text", text: `No memory matched query: ${query}` }],
        };
      }
      const text = hits
        .map(
          (h, idx) =>
            `[${idx + 1}] ${h.path} (${h.layer}, score=${h.score})\nTitle: ${h.name}\nSummary: ${h.description}\nSnippet:\n${h.snippet}`
        )
        .join("\n\n---\n\n");
      return { content: [{ type: "text", text }] };
    }
  );

  // Layer 3: Read full note on demand
  server.tool(
    "memory_read",
    "Read the full content of a specific memory markdown file by relative path (e.g. digest/personal/user-profile-overview.md).",
    {
      path: z.string().min(1).describe("Relative path under data/"),
    },
    async ({ path: relPath }) => {
      const note = store.readNote(relPath);
      if (!note) {
        return {
          content: [{ type: "text", text: `Memory file not found: ${relPath}` }],
          isError: true,
        };
      }
      return { content: [{ type: "text", text: note.raw }] };
    }
  );

  // Controlled write to daily/
  server.tool(
    "memory_write_daily",
    "Record a concise daily memory note when the user explicitly asks to remember something or finalizes a durable decision.",
    {
      slug: z.string().min(1).describe("Short kebab-case filename slug"),
      name: z.string().min(1).describe("Concise title"),
      description: z.string().min(1).describe("One-sentence summary"),
      tags: z.array(z.string()).optional().describe("Memory tags"),
      body: z.string().min(1).describe("Markdown body"),
      date: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe("Optional YYYY-MM-DD date (defaults to today)"),
    },
    async (args) => {
      const savedPath = await store.writeDailyNote({
        ...args,
        source: "mcp-write",
      });
      return {
        content: [{ type: "text", text: `Saved daily memory: ${savedPath}` }],
      };
    }
  );

  // Controlled upsert to digest/
  server.tool(
    "memory_update_digest",
    "Create or update a long-term digest note under digest/{personal|projects|reference|archive}/<file>.md.",
    {
      path: z
        .string()
        .regex(DIGEST_PATH_REGEX)
        .describe("Target path under digest/{personal|projects|reference|archive}/"),
      name: z.string().min(1),
      description: z.string().min(1),
      kind: z.string().optional(),
      project: z
        .string()
        .optional()
        .describe(
          "Optional project group name for digest/projects/ notes (e.g. Evolve, FE_FW, personal-memory, 英语教学, DSH)"
        ),
      tags: z.array(z.string()).optional(),
      body: z.string().min(1),
    },
    async (args) => {
      const savedPath = await store.upsertDigestNote({
        relPath: args.path,
        name: args.name,
        description: args.description,
        kind: args.kind,
        project: args.project,
        tags: args.tags,
        body: args.body,
      });
      return {
        content: [{ type: "text", text: `Updated digest memory: ${savedPath}` }],
      };
    }
  );

  return server;
}

class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
    public readonly details?: unknown
  ) {
    super(message);
  }
}

const ingestTranscriptSchema = z.object({
  machine: z.string().trim().min(1).max(128),
  source: z.string().trim().min(1).max(64),
  sessionId: z.string().trim().min(1).max(256),
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "date must be YYYY-MM-DD")
    .optional(),
  title: z.string().trim().max(300).optional(),
  transcript: z.string().min(1),
  dryRun: z.boolean().optional(),
});

async function readJsonBody(
  req: http.IncomingMessage,
  maxBytes = 2 * 1024 * 1024
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      throw new HttpError(413, "Request body too large");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpError(400, "Invalid JSON body");
  }
}

export async function startHttpServer(
  cfg: AppConfig,
  store: MemoryStore,
  ai: AiClient = new AiClient(cfg)
): Promise<http.Server> {
  const transports = new Map<string, StreamableHTTPServerTransport>();
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const uiHtmlPath = path.resolve(currentDir, "../public/index.html");

  const isAuthorized = (req: http.IncomingMessage): boolean => {
    if (!cfg.authToken) return true;
    const auth = req.headers.authorization ?? "";
    return auth === `Bearer ${cfg.authToken}`;
  };

  const sendJson = (
    res: http.ServerResponse,
    statusCode: number,
    payload: unknown
  ): void => {
    res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(payload));
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

    if (url.pathname === "/health" && req.method === "GET") {
      sendJson(res, 200, {
        ok: true,
        authRequired: Boolean(cfg.authToken),
        status: store.getStatus(),
      });
      return;
    }

    // Serve built-in Web UI
    if ((url.pathname === "/" || url.pathname === "/index.html") && req.method === "GET") {
      if (!fs.existsSync(uiHtmlPath)) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Web UI file not found.");
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(fs.readFileSync(uiHtmlPath, "utf8"));
      return;
    }

    // Authenticated Web UI REST API
    if (url.pathname.startsWith("/api/")) {
      if (!isAuthorized(req)) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }

      try {
        if (url.pathname === "/api/tree" && req.method === "GET") {
          sendJson(res, 200, {
            notes: store.listAllNotes(),
            status: store.getStatus(),
          });
          return;
        }

        if (url.pathname === "/api/search" && req.method === "GET") {
          const q = (url.searchParams.get("q") ?? "").trim();
          const scope = (url.searchParams.get("scope") ?? "digest") as
            | "digest"
            | "daily"
            | "all";
          const limit = Number(url.searchParams.get("limit") ?? "10") || 10;
          if (!q) {
            sendJson(res, 200, { hits: [] });
            return;
          }
          const hits = await store.search(q, { scope, limit });
          sendJson(res, 200, { hits });
          return;
        }

        if (url.pathname === "/api/note" && req.method === "GET") {
          const relPath = url.searchParams.get("path") ?? "";
          const note = store.readNote(relPath);
          if (!note) {
            sendJson(res, 404, { error: "Note not found" });
            return;
          }
          sendJson(res, 200, { note });
          return;
        }

        if (url.pathname === "/api/note" && req.method === "POST") {
          const body = (await readJsonBody(req)) as {
            path?: string;
            raw?: string;
          };
          if (!body?.path || typeof body.raw !== "string") {
            sendJson(res, 400, { error: "path and raw are required" });
            return;
          }
          const saved = await store.saveRawNote(body.path, body.raw);
          const note = store.readNote(saved);
          sendJson(res, 200, { ok: true, path: saved, note });
          return;
        }

        if (url.pathname === "/api/note" && req.method === "DELETE") {
          const relPath = url.searchParams.get("path") ?? "";
          const deleted = await store.deleteNote(relPath);
          sendJson(res, deleted ? 200 : 404, { ok: deleted });
          return;
        }

        if (url.pathname === "/api/changelog" && req.method === "GET") {
          const logPath = path.join(cfg.stateDir, "changelog.log");
          const text = fs.existsSync(logPath)
            ? fs.readFileSync(logPath, "utf8")
            : "暂无自动整理变更记录。";
          sendJson(res, 200, { log: text });
          return;
        }

        if (url.pathname === "/api/ingest-transcript" && req.method === "POST") {
          const body = await readJsonBody(req);
          const parsed = ingestTranscriptSchema.safeParse(body);
          if (!parsed.success) {
            sendJson(res, 400, {
              error: "Invalid request payload",
              details: parsed.error.flatten(),
            });
            return;
          }
          if (!parsed.data.dryRun && !ai.hasLlm) {
            sendJson(res, 503, { error: "LLM_API_KEY is not configured" });
            return;
          }

          const result = await ingestTranscript(cfg, store, ai, parsed.data, {
            lockTimeoutMs: 110_000,
          });
          console.log(
            `[ingest] machine=${parsed.data.machine} source=${parsed.data.source} session=${parsed.data.sessionId} written=${result.written} path=${result.path ?? "-"} skipped=${Boolean(result.skipped)} reason=${result.reason ?? "-"}${result.retractedPath ? ` retracted=${result.retractedPath}` : ""}`
          );
          sendJson(res, 200, result);
          return;
        }

        sendJson(res, 404, { error: "API endpoint not found" });
      } catch (err) {
        if (err instanceof HttpError) {
          sendJson(
            res,
            err.statusCode,
            err.details
              ? { error: err.message, details: err.details }
              : { error: err.message }
          );
          return;
        }
        if (err instanceof IngestLockTimeoutError) {
          sendJson(res, 503, { error: err.message });
          return;
        }
        sendJson(res, 500, {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (url.pathname !== "/mcp") {
      sendJson(res, 404, { error: "Not found" });
      return;
    }

    if (!isAuthorized(req)) {
      sendJson(res, 401, { error: "Unauthorized" });
      return;
    }

    try {
      const sessionId = req.headers["mcp-session-id"] as string | undefined;

      if (req.method === "POST") {
        const body = await readJsonBody(req);
        let transport = sessionId ? transports.get(sessionId) : undefined;

        if (!transport) {
          transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => crypto.randomUUID(),
            onsessioninitialized: (sid) => {
              transports.set(sid, transport!);
            },
          });
          transport.onclose = () => {
            if (transport?.sessionId) {
              transports.delete(transport.sessionId);
            }
          };
          const mcp = createMcpServer(store);
          await mcp.connect(transport);
        }

        await transport.handleRequest(req, res, body);
        return;
      }

      if (req.method === "GET" || req.method === "DELETE") {
        const transport = sessionId ? transports.get(sessionId) : undefined;
        if (!transport) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Unknown or missing mcp-session-id" }));
          return;
        }
        await transport.handleRequest(req, res);
        return;
      }

      res.writeHead(405, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Method not allowed" }));
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: err instanceof Error ? err.message : String(err),
          })
        );
      }
    }
  });

  await new Promise<void>((resolve) => {
    server.listen(cfg.port, cfg.host, () => resolve());
  });

  return server;
}
