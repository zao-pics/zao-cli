import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const EXIT = {
  OK: 0,
  ERROR: 1,
  USAGE: 2,
  AUTH_REQUIRED: 3,
  RATE_LIMITED: 4,
  NEEDS_CONFIRMATION: 5,
};

export class CliError extends Error {
  constructor(message, exitCode = EXIT.ERROR, code = "cli_error") {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
    this.code = code;
  }
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function ensureDirSecure(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dirPath, 0o700);
  } catch {
    // Best-effort on non-POSIX filesystems.
  }
}

export function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function renameSyncWithRetry(fromPath, toPath) {
  let lastErr;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.renameSync(fromPath, toPath);
      return;
    } catch (err) {
      lastErr = err;
      if (err?.code !== "EPERM" && err?.code !== "EBUSY" && err?.code !== "EACCES") {
        throw err;
      }
    }
  }
  throw lastErr;
}

export function writeFileAtomic(filePath, content, mode = 0o600) {
  const dir = path.dirname(filePath);
  ensureDirSecure(dir);
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode });
    try {
      fs.chmodSync(tmpPath, mode);
    } catch {
      // Best-effort on non-POSIX filesystems.
    }
    renameSyncWithRetry(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors.
    }
    throw err;
  }
}

export function writeJsonAtomic(filePath, value, mode = 0o600) {
  writeFileAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`, mode);
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    if (process.platform === "linux") {
      try {
        const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
        if (/^State:\s+[ZX]\b/m.test(status)) return false;
      } catch {
        // Ignore unavailable /proc.
      }
    }
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function tryReadLock(lockPath) {
  try {
    const raw = fs.readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function isLockStale(lockPath, meta, staleMs) {
  const now = Date.now();
  if (meta) {
    if (typeof meta.pid === "number" && !pidAlive(meta.pid)) return true;
    if (typeof meta.createdAt === "number" && now - meta.createdAt > staleMs) return true;
    return false;
  }
  try {
    const stat = fs.statSync(lockPath);
    // Unparseable / empty lock older than 1s is stale.
    return now - stat.mtimeMs > Math.min(staleMs, 1000);
  } catch {
    return false;
  }
}

/**
 * Cross-process exclusive file lock using atomic `wx` creation with stale-owner recovery.
 * Guarantees single-flight execution for OAuth refresh token rotation and MCP config updates.
 */
export async function withFileLock(
  lockPath,
  fn,
  { waitMs = 10_000, staleMs = 60_000, pollMs = 35, op = "lock" } = {},
) {
  ensureDirSecure(path.dirname(lockPath));
  const ownerToken = `${process.pid}-${crypto.randomBytes(8).toString("hex")}`;
  const deadline = Date.now() + waitMs;
  let acquired = false;

  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeFileSync(
          fd,
          JSON.stringify({ pid: process.pid, token: ownerToken, createdAt: Date.now(), op }),
          "utf8",
        );
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
    }

    const existing = tryReadLock(lockPath);
    if (isLockStale(lockPath, existing, staleMs)) {
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // Another waiter beat us to cleanup.
      }
      continue;
    }

    if (Date.now() >= deadline) {
      throw new CliError(
        `Timed out waiting for lock (${path.basename(lockPath)}). Another zao command may still be running.`,
        EXIT.ERROR,
        "lock_timeout",
      );
    }

    const jitter = Math.floor(Math.random() * 20);
    await sleep(pollMs + jitter);
  }

  try {
    return await fn();
  } finally {
    const current = tryReadLock(lockPath);
    if (!current || current.token === ownerToken) {
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // Ignore if already removed.
      }
    }
  }
}
