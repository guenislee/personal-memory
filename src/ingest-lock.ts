import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export class IngestLockTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IngestLockTimeoutError";
  }
}

interface LockFilePayload {
  pid?: number;
  owner?: string;
  token?: string;
  createdAt?: number;
}

let queueTail: Promise<void> = Promise.resolve();

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    // EPERM means process exists but current user lacks signal permission
    return code === "EPERM";
  }
}

function tryCleanupStaleLock(lockPath: string, staleMs: number): boolean {
  try {
    const raw = fs.readFileSync(lockPath, "utf8");
    let parsed: LockFilePayload | null = null;
    try {
      parsed = JSON.parse(raw) as LockFilePayload;
    } catch {
      parsed = null;
    }

    let isStale = false;
    if (parsed && typeof parsed === "object") {
      if (typeof parsed.pid === "number" && !isPidAlive(parsed.pid)) {
        isStale = true;
      } else if (
        typeof parsed.createdAt === "number" &&
        Date.now() - parsed.createdAt > staleMs
      ) {
        isStale = true;
      }
    } else {
      const stat = fs.statSync(lockPath);
      if (stat.mtimeMs < Date.now() - 5000) {
        isStale = true;
      }
    }

    if (isStale) {
      fs.unlinkSync(lockPath);
      return true;
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") return true;
  }
  return false;
}

function releaseLockFile(lockPath: string, myToken: string): void {
  try {
    const raw = fs.readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw) as LockFilePayload;
    if (parsed?.token === myToken) {
      fs.unlinkSync(lockPath);
    }
  } catch {
    // Ignore ENOENT or already-reclaimed lock files
  }
}

/**
 * Serializes execution both within the current Node process (FIFO promise chain)
 * and across separate processes (lockfile in stateDir, e.g. serve vs collect).
 */
export function withIngestLock<T>(
  stateDir: string,
  owner: string,
  fn: () => Promise<T>,
  options?: { timeoutMs?: number; staleMs?: number; pollMs?: number }
): Promise<T> {
  const timeoutMs = options?.timeoutMs ?? 110_000;
  const staleMs = options?.staleMs ?? 300_000;
  const pollMs = options?.pollMs ?? 200;

  const runTask = async (): Promise<T> => {
    fs.mkdirSync(stateDir, { recursive: true });
    const lockPath = path.join(stateDir, "ingest.lock");
    const myToken = crypto.randomUUID();
    const deadline = Date.now() + timeoutMs;

    while (true) {
      try {
        const fd = fs.openSync(lockPath, "wx");
        try {
          const payload: LockFilePayload = {
            pid: process.pid,
            owner,
            token: myToken,
            createdAt: Date.now(),
          };
          fs.writeSync(fd, JSON.stringify(payload), undefined, "utf8");
        } finally {
          fs.closeSync(fd);
        }
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code !== "EEXIST") {
          throw err;
        }
        if (tryCleanupStaleLock(lockPath, staleMs)) {
          continue;
        }
        if (Date.now() >= deadline) {
          throw new IngestLockTimeoutError(
            `Timed out waiting for ingest lock after ${timeoutMs}ms`
          );
        }
        await new Promise((resolve) => setTimeout(resolve, pollMs));
      }
    }

    try {
      return await fn();
    } finally {
      releaseLockFile(lockPath, myToken);
    }
  };

  const taskPromise = queueTail.then(runTask, runTask);
  queueTail = taskPromise.then(
    () => undefined,
    () => undefined
  );
  return taskPromise;
}
