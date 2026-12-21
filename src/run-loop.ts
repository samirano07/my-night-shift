import { randomUUID } from "node:crypto";

import { RunJournal, type CheckpointEnvelope } from "./checkpoint.js";
import { reconcile, readGitSnapshot, type Divergence, type GitSnapshot } from "./reconcile.js";

// Drives an agent run through a durable journal so an interrupted run can resume instead of starting
// over. Before each step the completed work is checkpointed; on restart, `resume` reloads that
// checkpoint, verifies the repository still matches what the checkpoint recorded, and continues from
// the first step that never finished. A step that was in flight when the process died was never
// recorded, so it re-runs: steps must therefore be idempotent, which `RunStep` states.

export interface RunStep<TPayload> {
  readonly id: string;
  /**
   * Does the work for this step. Must be safe to run twice: a crash between doing the work and
   * recording it re-runs the step on resume.
   */
  run(context: StepContext<TPayload>): Promise<void>;
}

export interface StepContext<TPayload> {
  readonly payload: TPayload;
  /** Records partial progress inside a step, so a long step can resume finer than its own boundary. */
  readonly note: (patch: Partial<TPayload>) => void;
}

export interface JournaledRunOptions<TPayload> {
  readonly journalPath: string;
  readonly steps: readonly RunStep<TPayload>[];
  readonly initial: TPayload;
  /** Run id; a fresh one is generated when absent. Reuse the same id to resume. */
  readonly runId?: string;
  /** Repository root reconciled on resume. Omit to skip reconciliation. */
  readonly repoRoot?: string;
  /** Files a resumed run legitimately leaves uncommitted. */
  readonly allowDirtyPaths?: readonly string[];
  readonly onDivergence?: (divergences: readonly Divergence[]) => void;
}

export interface RunState<TPayload> {
  readonly runId: string;
  readonly completedSteps: readonly string[];
  readonly payload: TPayload;
  readonly expectedGit: GitSnapshot | null;
}

export class ResumeBlockedError extends Error {
  readonly code = "RESUME_BLOCKED";
  constructor(readonly divergences: readonly Divergence[]) {
    super(
      `Resuming is blocked by ${divergences.length} repository divergence(s): ` +
        divergences.map((divergence) => `${divergence.kind} (${divergence.detail})`).join("; ")
    );
    this.name = "ResumeBlockedError";
  }
}

export interface RunResult<TPayload> {
  readonly runId: string;
  readonly resumed: boolean;
  readonly completedSteps: readonly string[];
  readonly payload: TPayload;
  /** Steps that were already finished before this invocation. */
  readonly skippedSteps: readonly string[];
  readonly generation: number;
}

const emptyState = <TPayload>(runId: string, initial: TPayload): RunState<TPayload> => ({
  runId,
  completedSteps: [],
  payload: initial,
  expectedGit: null
});

/**
 * Runs (or resumes) a journaled agent run. Pass the same `runId` and `journalPath` after a crash to
 * resume; finished steps are skipped and in-flight ones re-run.
 */
export async function runWithCheckpoints<TPayload extends object>(
  options: JournaledRunOptions<TPayload>
): Promise<RunResult<TPayload>> {
  if (options.steps.length === 0) {
    throw new Error("A journaled run needs at least one step.");
  }
  const journal = new RunJournal<RunState<TPayload>>(
    options.journalPath,
    options.runId ?? randomUUID()
  );
  const { checkpoint, staleTempsRemoved } = await journal.recovery();
  const runId = options.runId ?? checkpoint?.runId ?? journal.runId;

  const resumed = checkpoint !== null;
  let state: RunState<TPayload> = checkpoint?.payload
    ? { ...checkpoint.payload, runId }
    : emptyState(runId, options.initial);

  // A recovered run must still describe the same repository, or the completed steps are stale.
  if (resumed && options.repoRoot !== undefined) {
    const expected = state.expectedGit ?? (await readGitSnapshot(options.repoRoot));
    const report = await reconcile({
      cwd: options.repoRoot,
      expected,
      allowDirtyPaths: options.allowDirtyPaths
    });
    const blocking = report.divergences.filter((divergence) => divergence.severity === "blocking");
    options.onDivergence?.(report.divergences);
    if (blocking.length > 0) throw new ResumeBlockedError(blocking);
  }

  // Capture the repository state once, so a later resume has something to compare against.
  if (state.expectedGit === null && options.repoRoot !== undefined) {
    state = { ...state, expectedGit: await readGitSnapshot(options.repoRoot) };
  }

  const alreadyDone = new Set(state.completedSteps);
  const skippedSteps: string[] = [];
  let generation = checkpoint?.generation ?? -1;

  for (const step of options.steps) {
    if (alreadyDone.has(step.id)) {
      skippedSteps.push(step.id);
      continue;
    }
    let pending = state.payload;
    const context: StepContext<TPayload> = {
      get payload() {
        return pending;
      },
      note(patch) {
        pending = { ...pending, ...patch };
      }
    };

    await step.run(context);

    state = {
      ...state,
      payload: pending,
      completedSteps: [...state.completedSteps, step.id]
    };
    generation = (await journal.save(state)).generation;
  }

  return {
    runId,
    resumed,
    completedSteps: state.completedSteps,
    payload: state.payload,
    skippedSteps,
    generation
  };
}

export type { CheckpointEnvelope };
