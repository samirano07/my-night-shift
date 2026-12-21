import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import {
  CHECKPOINT_SCHEMA,
  CheckpointCorruptError,
  RunJournal,
  checksumOf,
  listStaleTempFiles,
  readCheckpoint,
  writeCheckpointAtomic
} from "../src/checkpoint.js";
import { reconcile, type CommandRunner, type GitSnapshot } from "../src/reconcile.js";

const scratchDirs: string[] = [];

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function scratch(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "night-shift-checkpoint-"));
  scratchDirs.push(dir);
  return dir;
}

after(async () => {
  for (const dir of scratchDirs) {
    await rm(dir, { recursive: true, force: true });
  }
});

interface RunPayload {
  readonly step: string;
  readonly completed: readonly string[];
}

const payload = (step: string, completed: string[]): RunPayload => ({ step, completed });
describe("atomic checkpoint writes", () => {
  it("persists an envelope with a checksum that verifies on read", async () => {
    const dir = await scratch();
    const path = join(dir, "run.json");
    const written = await writeCheckpointAtomic(path, {
      runId: "run-1",
      generation: 0,
      payload: payload("plan", [])
    });

    assert.equal(written.schema, CHECKPOINT_SCHEMA);
    assert.equal(written.generation, 0);
    const reread = await readCheckpoint<RunPayload>(path);
    assert.deepEqual(reread, written);
  });

  it("leaves no temp files behind after a successful write", async () => {
    const dir = await scratch();
    const path = join(dir, "run.json");
    await writeCheckpointAtomic(path, { runId: "run-1", generation: 0, payload: payload("a", []) });
    assert.deepEqual(await listStaleTempFiles(path), []);
    assert.deepEqual((await readdir(dir)).sort(), ["run.json"]);
  });

  it("returns null for a checkpoint that does not exist", async () => {
    const dir = await scratch();
    assert.equal(await readCheckpoint(join(dir, "absent.json")), null);
  });

  it("replaces the previous checkpoint wholesale rather than partially", async () => {
    const dir = await scratch();
    const path = join(dir, "run.json");
    await writeCheckpointAtomic(path, {
      runId: "run-1",
      generation: 0,
      payload: payload("first", ["one", "two", "three"])
    });
    await writeCheckpointAtomic(path, {
      runId: "run-1",
      generation: 1,
      payload: payload("second", [])
    });
    const latest = await readCheckpoint<RunPayload>(path);
    assert.equal(latest?.generation, 1);
    assert.deepEqual(latest?.payload, { step: "second", completed: [] });
  });

  it("rejects a corrupted payload instead of trusting it", async () => {
    const dir = await scratch();
    const path = join(dir, "run.json");
    await writeCheckpointAtomic(path, { runId: "run-1", generation: 3, payload: payload("a", ["b"]) });

    const original = JSON.parse(await readFile(path, "utf8"));
    original.payload.completed = ["b", "tampered"];
    await writeFile(path, JSON.stringify(original), "utf8");

    await assert.rejects(
      () => readCheckpoint<RunPayload>(path),
      (error: unknown) =>
        error instanceof CheckpointCorruptError && /checksum/.test((error as Error).message)
    );
  });

  it("rejects malformed JSON and unknown schemas", async () => {
    const dir = await scratch();
    const malformed = join(dir, "malformed.json");
    await writeFile(malformed, "{ not json", "utf8");
    await assert.rejects(
      () => readCheckpoint(malformed),
      (error: unknown) => error instanceof CheckpointCorruptError
    );

    const wrongSchema = join(dir, "wrong.json");
    await writeFile(wrongSchema, JSON.stringify({ schema: "something-else" }), "utf8");
    await assert.rejects(
      () => readCheckpoint(wrongSchema),
      (error: unknown) => error instanceof CheckpointCorruptError && /schema/.test((error as Error).message)
    );
  });

  it("rejects a checkpoint written by a different run", async () => {
    const dir = await scratch();
    const path = join(dir, "run.json");
    await writeCheckpointAtomic(path, { runId: "run-1", generation: 0, payload: payload("a", []) });
    const other = new RunJournal<RunPayload>(path, "run-2");
    await assert.rejects(
      () => other.recovery(),
      (error: unknown) => error instanceof CheckpointCorruptError && /belongs to run run-1/.test((error as Error).message)
    );
  });
});

describe("resumption after a torn write", () => {
  it("discards a leftover temp file and resumes from the last complete checkpoint", async () => {
    const dir = await scratch();
    const path = join(dir, "run.json");
    await writeCheckpointAtomic(path, {
      runId: "run-7",
      generation: 2,
      payload: payload("collect", ["read spec", "read tools"])
    });

    // A writer that died after creating its temp file and writing partial bytes.
    const orphan = join(dir, ".run.json.99999.deadbeef.tmp");
    await writeFile(orphan, '{ "schema": "omega-checkpoint/v1", "runId": "run-7", "payload"', "utf8");
    assert.equal((await listStaleTempFiles(path)).length, 1);

    const journal = new RunJournal<RunPayload>(path, "run-7");
    const recovered = await journal.recovery();

    assert.equal(recovered.staleTempsRemoved, 1);
    assert.equal(recovered.generation, 2);
    assert.deepEqual(recovered.checkpoint?.payload, {
      step: "collect",
      completed: ["read spec", "read tools"]
    });
    assert.deepEqual((await readdir(dir)).sort(), ["run.json"]);
  });

  it("continues the generation sequence after recovery instead of restarting it", async () => {
    const dir = await scratch();
    const path = join(dir, "run.json");
    await writeCheckpointAtomic(path, { runId: "run-9", generation: 4, payload: payload("a", []) });

    const journal = new RunJournal<RunPayload>(path, "run-9");
    await journal.recovery();
    const next = await journal.save(payload("b", ["a"]));

    assert.equal(next.generation, 5);
    assert.equal((await readCheckpoint<RunPayload>(path))?.generation, 5);
  });

  it("starts at generation 0 when there is nothing to resume", async () => {
    const dir = await scratch();
    const journal = new RunJournal<RunPayload>(join(dir, "fresh.json"), "run-new");
    const recovered = await journal.recovery();

    assert.equal(recovered.checkpoint, null);
    assert.equal(recovered.generation, -1);
    assert.equal((await journal.save(payload("start", []))).generation, 0);
  });

  it("survives an interrupted write by a real killed process", async () => {
    const dir = await scratch();
    const path = join(dir, "run.json");
    await writeCheckpointAtomic(path, { runId: "run-kill", generation: 0, payload: payload("before", []) });

    // The child writes checkpoint after checkpoint until it is killed, so termination lands at an
    // arbitrary point in the write/rename cycle rather than at a point we chose.
    const writer = join(dir, "writer.mjs");
    await writeFile(
      writer,
      [
        'import { writeFileSync, renameSync, mkdirSync } from "node:fs";',
        'import { join } from "node:path";',
        "const target = process.argv[2];",
        "mkdirSync(join(target, '..'), { recursive: true });",
        "let generation = 1;",
        "for (;;) {",
        "  const temp = join(target, `.run.json.${process.pid}.${generation}.tmp`);",
        "  const body = JSON.stringify({",
        '    schema: "omega-checkpoint/v1",',
        '    runId: "run-kill",',
        "    generation,",
        '    updatedAt: new Date().toISOString(),',
        '    checksum: "",',
        '    payload: { step: "loop", completed: Array(generation).fill("x") }',
        "  });",
        "  writeFileSync(temp, body);",
        "  renameSync(temp, target);",
        "  generation += 1;",
        "}",
        ""
      ].join("\n"),
      "utf8"
    );

    const child = spawn(process.execPath, [writer, path], { stdio: "ignore" });
    // Subscribe before the kill: if the child exits first, a listener attached afterwards would never
    // fire and the test would hang instead of failing.
    const exited = new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
    });
    await delay(400);
    child.kill("SIGKILL");
    await exited;

    // Recovery must produce a readable checkpoint (always one of its own writes) and no temp files.
    const journal = new RunJournal<RunPayload>(path, "run-kill");
    const recovered = await journal.recovery();
    assert.equal(recovered.staleTempsRemoved, 0);
    assert.notEqual(recovered.checkpoint, null);
    assert.equal(recovered.checkpoint?.runId, "run-kill");
    assert.deepEqual(await listStaleTempFiles(path), []);
  });
});

describe("git and github reconciliation", () => {
  const expected: GitSnapshot = {
    head: "a".repeat(40),
    branch: "main",
    modifiedFiles: [],
    untrackedFiles: [],
    upstream: "origin/main"
  };

  /** A runner that answers as a clean repository at `expected`. */
  function fakeRunner(overrides: Record<string, string> = {}, ghOk = false): CommandRunner {
    return async (file, args) => {
      const key = `${file} ${args.join(" ")}`;
      if (overrides[key] !== undefined) return { ok: true, stdout: overrides[key] };
      if (file === "gh") return ghOk ? { ok: true, stdout: "gh version 2.0.0" } : { ok: false, stdout: "" };
      if (key === "git rev-parse HEAD") return { ok: true, stdout: `${expected.head}\n` };
      if (key === "git rev-parse --abbrev-ref HEAD") return { ok: true, stdout: "main\n" };
      if (key === "git status --porcelain") return { ok: true, stdout: "" };
      if (key === "git rev-parse --abbrev-ref --symbolic-full-name @{u}")
        return { ok: true, stdout: "origin/main\n" };
      return { ok: false, stdout: "" };
    };
  }

  it("reports a consistent repository when nothing moved", async () => {
    const report = await reconcile({ cwd: process.cwd(), expected, run: fakeRunner() });
    assert.equal(report.consistent, true);
    assert.deepEqual(
      report.divergences.map((divergence) => divergence.kind),
      ["github_unavailable"]
    );
    assert.equal(report.divergences[0].severity, "info");
  });

  it("blocks resumption when HEAD moved", async () => {
    const moved = "b".repeat(40);
    const report = await reconcile({
      cwd: process.cwd(),
      expected,
      run: fakeRunner({ "git rev-parse HEAD": `${moved}\n` })
    });
    assert.equal(report.consistent, false);
    const blocking = report.divergences.filter((d) => d.severity === "blocking");
    assert.equal(blocking.length, 1);
    assert.equal(blocking[0].kind, "head_moved");
  });

  it("blocks resumption when the branch changed", async () => {
    const report = await reconcile({
      cwd: process.cwd(),
      expected,
      run: fakeRunner({ "git rev-parse --abbrev-ref HEAD": "stage3\n" })
    });
    assert.equal(report.consistent, false);
    assert.equal(report.divergences[0].kind, "branch_changed");
  });

  it("treats unrecorded worktree changes as a warning and honours allowDirtyPaths", async () => {
    const dirty = fakeRunner({
      "git status --porcelain": " M src/checkpoint.ts\n?? src/new.ts\n"
    });
    const warned = await reconcile({ cwd: process.cwd(), expected, run: dirty });
    assert.equal(warned.consistent, true);
    const dirtyWarning = warned.divergences.find((d) => d.kind === "worktree_dirty");
    assert.equal(dirtyWarning?.severity, "warning");

    const allowed = await reconcile({
      cwd: process.cwd(),
      expected,
      run: dirty,
      allowDirtyPaths: ["src/checkpoint.ts", "src/new.ts"]
    });
    assert.equal(allowed.divergences.some((d) => d.kind === "worktree_dirty"), false);
  });

  it("records GitHub as available when the CLI answers, without deciding on it", async () => {
    const report = await reconcile({ cwd: process.cwd(), expected, run: fakeRunner({}, true) });
    assert.equal(report.github.available, true);
    assert.equal(report.divergences.some((d) => d.kind === "github_unavailable"), false);
  });
});

describe("checkpoint checksum stability", () => {
  it("is stable across key order and sensitive to payload changes", () => {
    const body = {
      schema: CHECKPOINT_SCHEMA,
      runId: "r",
      generation: 1,
      updatedAt: "2026-01-01T00:00:00.000Z",
      payload: { a: 1, b: 2 }
    } as const;
    const reordered = { ...body, payload: { b: 2, a: 1 } } as typeof body;
    assert.equal(checksumOf(body), checksumOf(reordered));
    assert.notEqual(checksumOf(body), checksumOf({ ...body, payload: { a: 1, b: 3 } }));
  });
});
