import { appendFile, mkdir, open, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";

import { redact } from "./config.js";

// Durable evidence logging under runs/<run-id>/. Each line is one JSON record so the log can be
// tailed, grepped and parsed without a schema guess, and the same record is written in a readable
// form to night-shift.log for a human reading it in the morning.

export type LogLevel = "info" | "warn" | "error";

export interface LogRecord {
  /** ISO-8601 timestamp taken when the record was created. */
  readonly ts: string;
  readonly runId: string;
  readonly mode: string;
  /** The agent or component that produced the record. */
  readonly component: string;
  readonly operation: string;
  readonly outcome: string;
  readonly taskId?: string;
  readonly detail?: string;
  readonly level?: LogLevel;
}

export interface LoggerOptions {
  readonly runId: string;
  readonly mode: string;
  readonly evidenceDir: string;
  /** Injected clock, so tests are deterministic. */
  readonly now?: () => Date;
}

/**
 * Appends to both the human log and the JSON log. Writes are serialized through a promise chain so
 * concurrent agents cannot interleave partial lines, and `flush` waits for every write issued so far.
 */
export class Logger {
  private queue: Promise<void> = Promise.resolve();
  private readonly now: () => Date;
  readonly logPath: string;
  readonly jsonlPath: string;
  private closed = false;

  constructor(private readonly options: LoggerOptions) {
    this.now = options.now ?? (() => new Date());
    this.logPath = join(options.evidenceDir, "night-shift.log");
    this.jsonlPath = join(options.evidenceDir, "events.jsonl");
  }

  /** Creates the evidence directory. Call once before logging. */
  async init(): Promise<void> {
    await mkdir(this.options.evidenceDir, { recursive: true });
  }

  record(entry: Omit<LogRecord, "ts" | "runId" | "mode">): Promise<void> {
    if (this.closed) return Promise.resolve();
    const record: LogRecord = {
      ts: this.now().toISOString(),
      runId: this.options.runId,
      mode: this.options.mode,
      ...entry
    };
    const jsonLine = `${JSON.stringify(record)}\n`;
    const parts = [
      record.ts,
      `[${record.level ?? "info"}]`,
      record.component,
      record.operation,
      `-> ${record.outcome}`,
      record.taskId ? `task=${record.taskId}` : "",
      record.detail ? `| ${redact(record.detail)}` : ""
    ].filter((part) => part.length > 0);
    const humanLine = `${parts.join(" ")}\n`;

    this.queue = this.queue
      .then(() => appendFile(this.jsonlPath, jsonLine, "utf8"))
      .then(() => appendFile(this.logPath, humanLine, "utf8"))
      .catch((error: unknown) => {
        // A logging failure must not kill a six-hour run; surface it on stderr once and continue.
        process.stderr.write(`log write failed: ${(error as Error).message}\n`);
      });
    return this.queue;
  }

  info(component: string, operation: string, outcome: string, extra: Partial<LogRecord> = {}): Promise<void> {
    return this.record({ component, operation, outcome, level: "info", ...extra });
  }

  warn(component: string, operation: string, outcome: string, extra: Partial<LogRecord> = {}): Promise<void> {
    return this.record({ component, operation, outcome, level: "warn", ...extra });
  }

  error(component: string, operation: string, outcome: string, extra: Partial<LogRecord> = {}): Promise<void> {
    return this.record({ component, operation, outcome, level: "error", ...extra });
  }

  /** Waits for every queued write to land. */
  async flush(): Promise<void> {
    await this.queue;
  }

  async close(): Promise<void> {
    await this.flush();
    this.closed = true;
  }
}

/**
 * A single-writer lock so two runners cannot interleave writes into the same checkpoint. The lock
 * file holds the owner's pid and start time; a lock whose process is gone is treated as stale, which
 * is what makes recovery after a crash possible without a manual delete.
 */
export interface LockInfo {
  readonly pid: number;
  readonly acquiredAt: string;
  readonly runId: string;
  readonly host: string;
}

export class LockHeldError extends Error {
  readonly code = "LOCK_HELD";
  constructor(readonly path: string, readonly holder: LockInfo) {
    super(
      `Another runner already holds ${path} (pid ${holder.pid}, run ${holder.runId}, since ${holder.acquiredAt}). ` +
        "Stop it or wait for it to exit before starting another."
    );
    this.name = "LockHeldError";
  }
}

function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    // Signal 0 tests existence without delivering a signal.
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface AcquireLockOptions {
  readonly path: string;
  readonly runId: string;
  readonly now?: () => Date;
  /** Treat any existing lock as stale. Used by tests; never by the operator path. */
  readonly force?: boolean;
}

export interface RunnerLock {
  readonly path: string;
  release(): Promise<void>;
}

export async function acquireRunnerLock(options: AcquireLockOptions): Promise<RunnerLock> {
  const now = options.now ?? (() => new Date());
  await mkdir(join(options.path, ".."), { recursive: true });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      // "wx" fails when the file exists: an atomic create-and-own, no read-then-write race.
      const handle = await open(options.path, "wx");
      const info: LockInfo = {
        pid: process.pid,
        acquiredAt: now().toISOString(),
        runId: options.runId,
        host: process.env.COMPUTERNAME ?? "unknown"
      };
      await handle.writeFile(`${JSON.stringify(info)}\n`, "utf8");
      await handle.close();
      return {
        path: options.path,
        release: async () => {
          await unlink(options.path).catch(() => undefined);
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;

      let holder: LockInfo | null = null;
      try {
        holder = JSON.parse(await readFile(options.path, "utf8")) as LockInfo;
      } catch {
        holder = null;
      }

      const stale = options.force === true || holder === null || !isAlive(holder.pid);
      if (!stale) {
        throw new LockHeldError(
          options.path,
          holder ?? { pid: -1, acquiredAt: "unknown", runId: "unknown", host: "unknown" }
        );
      }
      // The holder is gone: reclaim the lock. Only reached once, so a live holder cannot be evicted.
      await unlink(options.path).catch(() => undefined);
    }
  }
  throw new LockHeldError(options.path, {
    pid: -1,
    acquiredAt: "unknown",
    runId: "unknown",
    host: "unknown"
  });
}
