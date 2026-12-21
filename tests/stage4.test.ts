import { strict as assert } from "node:assert";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import type { ModelProvider, ModelRequest } from "@future-agi/omega-core";

import { ResumeBlockedError, runWithCheckpoints, type RunStep } from "../src/run-loop.js";
import type { GitSnapshot } from "../src/reconcile.js";
import {
  DEFAULT_GEMINI_USAGE_CAP,
  UsageCapExceededError,
  UsageLedger,
  assertCap,
  capProviderUsage
} from "../src/usage-cap.js";

const scratchDirs: string[] = [];

async function scratch(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "night-shift-runloop-"));
  scratchDirs.push(dir);
  return dir;
}

after(async () => {
  for (const dir of scratchDirs) {
    await rm(dir, { recursive: true, force: true });
  }
});

/** A provider that counts calls and returns a fixed usage, so the cap is observable. */
function countingProvider(): ModelProvider & { calls: number } {
  const provider = {
    id: "counting",
    supports: ["text"] as const,
    calls: 0,
    async generate(_request: ModelRequest) {
      provider.calls += 1;
      return {
        content: `reply ${provider.calls}`,
        toolCalls: [],
        usage: { inputTokens: 10, outputTokens: 5 }
      };
    }
  };
  return provider as unknown as ModelProvider & { calls: number };
}

const request: ModelRequest = {
  messages: [{ role: "user", content: "hello" }]
} as unknown as ModelRequest;

describe("gemini usage cap", () => {
  it("ships a small default cap that is valid", () => {
    assertCap(DEFAULT_GEMINI_USAGE_CAP);
    assert.equal(DEFAULT_GEMINI_USAGE_CAP.maxCalls, 8);
  });

  it("refuses an invalid cap instead of silently allowing unlimited calls", () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      assert.throws(() => assertCap({ maxCalls: bad }), /maxCalls/);
    }
    assert.throws(() => assertCap({ maxCalls: 4, maxRunTokens: -5 }), /maxRunTokens/);
    assert.throws(() => assertCap({ maxCalls: 4, maxRunUsd: 0 }), /maxRunUsd/);
  });

  it("allows exactly maxCalls calls and then fails closed", async () => {
    const ledger = new UsageLedger({ maxCalls: 3 });
    const capped = capProviderUsage(countingProvider(), ledger);

    for (let index = 0; index < 3; index += 1) {
      await capped.generate(request);
    }
    assert.equal(ledger.callsUsed, 3);
    assert.equal(ledger.callsRemaining, 0);

    await assert.rejects(
      () => capped.generate(request),
      (error: unknown) =>
        error instanceof UsageCapExceededError &&
        error.dimension === "calls" &&
        error.limit === 3 &&
        error.attempted === 4
    );
  });

  it("counts a streamed call against the cap too", async () => {
    const base = countingProvider();
    const streaming = {
      ...base,
      async *stream(_request: ModelRequest) {
        yield { type: "content", text: "chunk" };
      }
    } as unknown as ModelProvider;
    const ledger = new UsageLedger({ maxCalls: 1 });
    const capped = capProviderUsage(streaming, ledger);

    for await (const _event of capped.stream!(request)) {
      // drain
    }
    assert.equal(ledger.callsUsed, 1);
    await assert.rejects(async () => {
      for await (const _event of capped.stream!(request)) {
        // drain
      }
    }, UsageCapExceededError);
  });

  it("keeps counting across a resume because the ledger is shared", () => {
    const ledger = new UsageLedger({ maxCalls: 5 });
    ledger.reserveCall();
    ledger.reserveCall();
    // A resumed run hands the same ledger to the new provider wrapper.
    assert.equal(ledger.callsRemaining, 3);
  });
});

interface LoopPayload {
  readonly log: readonly string[];
}

const sumStep = (id: string, log: string[]): RunStep<LoopPayload> => ({
  id,
  async run(context) {
    log.push(`ran:${id}`);
    context.note({ log: [...context.payload.log, id] });
  }
});

describe("journaled run resumption", () => {
  it("records every completed step and reports them in order", async () => {
    const dir = await scratch();
    const log: string[] = [];
    const result = await runWithCheckpoints<LoopPayload>({
      journalPath: join(dir, "run.json"),
      runId: "run-a",
      initial: { log: [] },
      steps: [sumStep("one", log), sumStep("two", log), sumStep("three", log)]
    });

    assert.equal(result.resumed, false);
    assert.deepEqual(result.completedSteps, ["one", "two", "three"]);
    assert.deepEqual(result.payload.log, ["one", "two", "three"]);
    assert.equal(result.generation, 2);
  });

  it("skips finished steps when the same run is invoked again", async () => {
    const dir = await scratch();
    const journalPath = join(dir, "run.json");
    const first: string[] = [];
    await runWithCheckpoints<LoopPayload>({
      journalPath,
      runId: "run-b",
      initial: { log: [] },
      steps: [sumStep("one", first), sumStep("two", first)]
    });

    const second: string[] = [];
    const resumedRun = await runWithCheckpoints<LoopPayload>({
      journalPath,
      runId: "run-b",
      initial: { log: [] },
      steps: [sumStep("one", second), sumStep("two", second), sumStep("three", second)]
    });

    assert.equal(resumedRun.resumed, true);
    assert.deepEqual(resumedRun.skippedSteps, ["one", "two"]);
    assert.deepEqual(second, ["ran:three"]);
    assert.deepEqual(resumedRun.payload.log, ["one", "two", "three"]);
  });

  it("re-runs the step that was in flight when the process died", async () => {
    const dir = await scratch();
    const journalPath = join(dir, "run.json");

    // The first attempt dies inside "two": "one" was checkpointed, "two" never was.
    const attempt = [sumStep("one", [])];
    let failed = false;
    await runWithCheckpoints<LoopPayload>({
      journalPath,
      runId: "run-c",
      initial: { log: [] },
      steps: [
        ...attempt,
        {
          id: "two",
          async run() {
            failed = true;
            throw new Error("simulated crash inside step two");
          }
        }
      ]
    }).catch(() => undefined);
    assert.equal(failed, true);

    const retried: string[] = [];
    const result = await runWithCheckpoints<LoopPayload>({
      journalPath,
      runId: "run-c",
      initial: { log: [] },
      steps: [sumStep("one", retried), sumStep("two", retried)]
    });

    assert.deepEqual(result.skippedSteps, ["one"]);
    assert.deepEqual(retried, ["ran:two"]);
    assert.deepEqual(result.completedSteps, ["one", "two"]);
  });

  it("blocks resumption when the repository HEAD moved", async () => {
    const dir = await scratch();
    const journalPath = join(dir, "run.json");
    const repo = join(dir, "repo");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(repo, { recursive: true });

    // A minimal git repository, so the reconciler runs against real git.
    const { execFile } = await import("node:child_process");
    const git = (args: string[]) =>
      new Promise<void>((resolve, reject) => {
        execFile("git", args, { cwd: repo }, (error) => (error ? reject(error) : resolve()));
      });
    await git(["init", "-q"]);
    await git(["config", "user.email", "test@example.com"]);
    await git(["config", "user.name", "Test"]);
    await git(["config", "commit.gpgsign", "false"]);
    await writeFile(join(repo, "file.txt"), "one\n", "utf8");
    await git(["add", "."]);
    await git(["commit", "-qm", "first"]);

    await runWithCheckpoints<LoopPayload>({
      journalPath,
      runId: "run-d",
      initial: { log: [] },
      repoRoot: repo,
      steps: [sumStep("one", [])]
    });

    // The repository moves on while the run is interrupted.
    await writeFile(join(repo, "file.txt"), "two\n", "utf8");
    await git(["commit", "-qam", "second"]);

    const retried: string[] = [];
    await assert.rejects(
      () =>
        runWithCheckpoints<LoopPayload>({
          journalPath,
          runId: "run-d",
          initial: { log: [] },
          repoRoot: repo,
          steps: [sumStep("one", retried), sumStep("two", retried)]
        }),
      (error: unknown) => {
        if (!(error instanceof ResumeBlockedError)) return false;
        assert.ok(error.divergences.some((divergence) => divergence.kind === "head_moved"));
        return true;
      }
    );
    assert.deepEqual(retried, [], "no step should run when resumption is blocked");
  });

  it("resumes normally when the repository has not moved", async () => {
    const dir = await scratch();
    const journalPath = join(dir, "run.json");
    const snapshot: GitSnapshot = {
      head: "c".repeat(40),
      branch: "main",
      modifiedFiles: [],
      untrackedFiles: [],
      upstream: "origin/main"
    };
    // Seed a checkpoint that already carries a matching repository snapshot.
    const { writeCheckpointAtomic } = await import("../src/checkpoint.js");
    await writeCheckpointAtomic(journalPath, {
      runId: "run-e",
      generation: 0,
      payload: { runId: "run-e", completedSteps: ["one"], payload: { log: ["one"] }, expectedGit: snapshot }
    });

    const log: string[] = [];
    const result = await runWithCheckpoints<LoopPayload>({
      journalPath,
      runId: "run-e",
      initial: { log: [] },
      steps: [sumStep("one", log), sumStep("two", log)]
    });

    assert.deepEqual(result.skippedSteps, ["one"]);
    assert.deepEqual(log, ["ran:two"]);
    assert.deepEqual((await readdir(dir)).sort(), ["run.json"]);
  });
});
