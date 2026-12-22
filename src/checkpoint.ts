import { createHash, randomBytes } from "node:crypto";
import { open, readFile, readdir, rename, unlink, mkdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

// Durable run checkpoints. A checkpoint is written to a uniquely named temp file in the same
// directory, flushed to disk, then renamed over the target. Rename is atomic on both POSIX and
// Windows (MoveFileEx with replace), so a crash leaves either the previous checkpoint or the new
// one, never a half-written file.

export const CHECKPOINT_SCHEMA = "omega-checkpoint/v1" as const;

export interface CheckpointEnvelope<TPayload> {
  readonly schema: typeof CHECKPOINT_SCHEMA;
  readonly runId: string;
  readonly generation: number;
  readonly updatedAt: string;
  readonly checksum: string;
  readonly payload: TPayload;
}

export class CheckpointCorruptError extends Error {
  readonly code = "CHECKPOINT_CORRUPT";
  constructor(readonly path: string, readonly reason: string) {
    super(`Checkpoint at ${path} is not usable: ${reason}`);
    this.name = "CheckpointCorruptError";
  }
}

type EnvelopeBody<TPayload> = Omit<CheckpointEnvelope<TPayload>, "checksum">;

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** Preserve UTF-16 key ordering for compatibility with existing checksums. */
function compareCheckpointKeys(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** Orders object keys so two semantically equal payloads serialize identically. */
function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => sortKeys(item));
  if (value === null || typeof value !== "object") return value;
  const source = value as Record<string, unknown>;
  const ordered: Record<string, unknown> = {};
  for (const key of Object.keys(source).sort(compareCheckpointKeys)) {
    ordered[key] = sortKeys(source[key]);
  }
  return ordered;
}

/** Deterministic serialization of everything the checksum covers. */
function canonical<TPayload>(body: EnvelopeBody<TPayload>): string {
  return JSON.stringify({
    schema: body.schema,
    runId: body.runId,
    generation: body.generation,
    updatedAt: body.updatedAt,
    payload: sortKeys(body.payload)
  });
}

export function checksumOf<TPayload>(body: EnvelopeBody<TPayload>): string {
  return createHash("sha256").update(canonical(body), "utf8").digest("hex");
}

/** Temp siblings are hidden and include the pid, so two writers never share one. */
function tempPathFor(path: string): string {
  return join(dirname(path), `.${basename(path)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
}

/**
 * Rename onto the target, retrying briefly. On Windows a rename can fail with EPERM or EBUSY while
 * another process (an indexer, an antivirus scanner) holds the destination open for a moment.
 */
async function renameWithRetry(from: string, to: string): Promise<void> {
  const retryable = new Set(["EPERM", "EACCES", "EBUSY"]);
  let lastError: unknown;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (!retryable.has(code)) throw error;
      lastError = error;
      await delay(20 * (attempt + 1));
    }
  }
  throw lastError;
}

export interface SaveCheckpointOptions<TPayload> {
  readonly runId: string;
  readonly generation: number;
  readonly payload: TPayload;
  /** Overridable for tests that need a fixed timestamp. */
  readonly now?: Date;
}

/** Writes a checkpoint atomically and returns the envelope as persisted. */
export async function writeCheckpointAtomic<TPayload>(
  path: string,
  options: SaveCheckpointOptions<TPayload>
): Promise<CheckpointEnvelope<TPayload>> {
  const body: EnvelopeBody<TPayload> = {
    schema: CHECKPOINT_SCHEMA,
    runId: options.runId,
    generation: options.generation,
    updatedAt: (options.now ?? new Date()).toISOString(),
    payload: options.payload
  };
  const envelope: CheckpointEnvelope<TPayload> = { ...body, checksum: checksumOf(body) };
  const serialized = `${JSON.stringify(envelope, null, 2)}\n`;

  await mkdir(dirname(path), { recursive: true });
  const temp = tempPathFor(path);
  const handle = await open(temp, "w");
  try {
    await handle.writeFile(serialized, "utf8");
    // Flush before the rename: without this the rename can land while the bytes are still buffered,
    // so a power loss leaves a correctly named but empty checkpoint.
    await handle.sync();
  } finally {
    await handle.close();
  }

  try {
    await renameWithRetry(temp, path);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
  return envelope;
}

/** Reads and verifies a checkpoint. Returns null when it does not exist yet. */
export async function readCheckpoint<TPayload>(path: string): Promise<CheckpointEnvelope<TPayload> | null> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CheckpointCorruptError(path, "the file is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new CheckpointCorruptError(path, "the file does not contain an object");
  }

  const candidate = parsed as CheckpointEnvelope<TPayload>;
  if (candidate.schema !== CHECKPOINT_SCHEMA) {
    throw new CheckpointCorruptError(path, `unexpected schema ${String(candidate.schema)}`);
  }
  if (typeof candidate.runId !== "string" || candidate.runId.length === 0) {
    throw new CheckpointCorruptError(path, "missing runId");
  }
  if (!Number.isInteger(candidate.generation) || candidate.generation < 0) {
    throw new CheckpointCorruptError(path, "generation is not a non-negative integer");
  }
  if (typeof candidate.updatedAt !== "string") {
    throw new CheckpointCorruptError(path, "missing updatedAt");
  }

  const expected = checksumOf({
    schema: candidate.schema,
    runId: candidate.runId,
    generation: candidate.generation,
    updatedAt: candidate.updatedAt,
    payload: candidate.payload
  });
  if (expected !== candidate.checksum) {
    throw new CheckpointCorruptError(path, "checksum does not match the payload");
  }
  return candidate;
}

/** Temp files left behind by a writer that died before its rename. */
export async function listStaleTempFiles(path: string): Promise<string[]> {
  const dir = dirname(path);
  const prefix = `.${basename(path)}.`;
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return entries
    .filter((entry) => entry.startsWith(prefix) && entry.endsWith(".tmp"))
    .map((entry) => join(dir, entry));
}

/** Removes temp files whose writer never completed. Returns how many were removed. */
export async function discardStaleTempFiles(path: string): Promise<number> {
  const stale = await listStaleTempFiles(path);
  let removed = 0;
  for (const file of stale) {
    try {
      await unlink(file);
      removed += 1;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return removed;
}

/**
 * A checkpoint stream for one run. `recovery()` is what a restarted process calls: it loads the
 * last good checkpoint and sweeps temp files from the interrupted write.
 */
export class RunJournal<TPayload> {
  private generation = -1;

  constructor(readonly path: string, readonly runId: string) {}

  async recovery(): Promise<{
    checkpoint: CheckpointEnvelope<TPayload> | null;
    staleTempsRemoved: number;
    generation: number;
  }> {
    const staleTempsRemoved = await discardStaleTempFiles(this.path);
    const checkpoint = await readCheckpoint<TPayload>(this.path);
    if (checkpoint !== null && checkpoint.runId !== this.runId) {
      throw new CheckpointCorruptError(
        this.path,
        `checkpoint belongs to run ${checkpoint.runId}, not ${this.runId}`
      );
    }
    this.generation = checkpoint?.generation ?? -1;
    return { checkpoint, staleTempsRemoved, generation: this.generation };
  }

  async save(payload: TPayload): Promise<CheckpointEnvelope<TPayload>> {
    this.generation += 1;
    try {
      const envelope = await writeCheckpointAtomic(this.path, {
        runId: this.runId,
        generation: this.generation,
        payload
      });
      return envelope;
    } catch (error) {
      this.generation -= 1;
      throw error;
    }
  }
}
