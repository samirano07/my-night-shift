import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { ModelProvider } from "@future-agi/omega-core";

import type { NightShiftConfig } from "./config.js";
import { Logger, acquireRunnerLock, LockHeldError, type RunnerLock } from "./logger.js";
import { triageRepository, type Finding, type TriageResult } from "./agents.js";
import { createNightCrew, runCrewPass, type Analysis, type VerificationOutcome } from "./crew.js";
import {
  analyzeLocally,
  fingerprintRepo,
  fingerprintChanged,
  planCycle,
  readRepoFile,
  verifyLocally,
  type PreviousAnalysis,
  type RepoFingerprint
} from "./cycles.js";
import {
  MAX_FINDINGS_PER_CALL,
  decisionToAnalysis,
  orderDecisions,
  requiresReview,
  sanitiseFinding,
  validateDecisions,
  type ModelDecision,
  type ValidatedDecisions
} from "./planning.js";
import { RunJournal } from "../checkpoint.js";
import { runWithCheckpoints, type RunState, type RunStep } from "../run-loop.js";
import { UsageLedger } from "../usage-cap.js";

// The qualifying executor: a scheduled loop of real triage -> planning -> verification cycles over the
// actual repository, checkpointed per cycle through the existing journal machinery. Model calls are
// scarce and counted; everything else (scanning, hashing, verifying, reporting) is model-free and keeps
// working after the quota is gone.

export interface NightShiftState {
  readonly runId: string;
  readonly mode: string;
  readonly startedAt: string;
  readonly lastCheckpointAt: string;
  readonly durationMinutes: number;
  readonly scheduledCompletionAt: string;
  /** Milliseconds of genuine loop time; downtime between a crash and its restart is excluded. */
  readonly activeMs: number;
  readonly stage: string;
  readonly currentTaskId: string;
  readonly completedTasks: readonly string[];
  readonly failedTasks: readonly string[];
  readonly deferredTasks: readonly string[];
  readonly pendingQueue: readonly string[];
  readonly modelCallsUsed: number;
  readonly modelBudget: number;
  readonly retryCount: number;
  readonly nextPollAt: string;
  readonly commitSha: string;
  readonly previousVerification: readonly VerificationOutcome[];
  readonly resumeCount: number;
  readonly status: "running" | "completed" | "failed";
  readonly cycles: number;
  readonly scans: number;
  readonly findingsDiscovered: number;
  readonly analyses: readonly PreviousAnalysis[];
  readonly checkpointsWritten: number;
  readonly crashes: number;
  readonly quotaExhausted: boolean;
  readonly sonarStatus: string;
  readonly fingerprint: RepoFingerprint | null;
  readonly lastCycleSummary: string;
}

export interface ScanLike {
  readonly scannedAt: string;
  readonly commitSha: string;
  readonly branch: string;
  readonly findings: readonly Finding[];
  readonly stats: { filesScanned: number; filesSkipped: number; findings: number };
  readonly sonar: { available: boolean; reason: string; requiredEnv: readonly string[] };
}

export interface RunnerDeps {
  readonly usageLedger?: UsageLedger;
  readonly now?: () => Date;
  readonly sleep?: (ms: number) => Promise<void>;
  /** Injected scanner, so tests never touch git or the network. */
  readonly scan?: () => Promise<TriageResult | ScanLike>;
  /** Injected agent invoker; when present no model is called at all. */
  readonly invokeAgent?: (agentId: string, input: string) => Promise<string>;
  readonly providers?: readonly ModelProvider[];
  /** Stop after this many cycles regardless of the clock. Bounded tests only. */
  readonly maxCycles?: number;
}

export interface RunSummary {
  readonly runId: string;
  readonly mode: string;
  readonly status: "completed" | "failed";
  readonly exitCode: number;
  readonly durationMs: number;
  readonly activeMs: number;
  readonly cycles: number;
  readonly modelCallsUsed: number;
  readonly reportPath: string;
  readonly summaryPath: string;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const JOURNAL_FILE = "state.json";

export function journalPathFor(config: NightShiftConfig): string {
  return join(config.stateRoot, JOURNAL_FILE);
}

function freshState(config: NightShiftConfig, now: Date): NightShiftState {
  const scheduled = new Date(now.getTime() + config.durationMinutes * 60_000);
  return {
    runId: config.runId,
    mode: config.mode,
    startedAt: now.toISOString(),
    lastCheckpointAt: now.toISOString(),
    durationMinutes: config.durationMinutes,
    scheduledCompletionAt: scheduled.toISOString(),
    activeMs: 0,
    stage: "initialized",
    currentTaskId: "",
    completedTasks: [],
    failedTasks: [],
    deferredTasks: [],
    pendingQueue: [],
    modelCallsUsed: 0,
    modelBudget: config.maxModelCalls,
    retryCount: 0,
    nextPollAt: now.toISOString(),
    commitSha: "",
    previousVerification: [],
    resumeCount: 0,
    status: "running",
    cycles: 0,
    scans: 0,
    findingsDiscovered: 0,
    analyses: [],
    checkpointsWritten: 0,
    crashes: 0,
    quotaExhausted: false,
    sonarStatus: "not checked",
    fingerprint: null,
    lastCycleSummary: ""
  };
}

/** Rebuilds the in-memory ledger so the cap survives a restart. */
function restoreLedger(
  state: NightShiftState,
  config: NightShiftConfig,
  shared?: UsageLedger
): UsageLedger {
  const ledger = shared ?? new UsageLedger({ maxCalls: config.maxModelCalls });
  const used = Math.min(state.modelCallsUsed, config.maxModelCalls);
  for (let index = ledger.callsUsed; index < used; index += 1) ledger.reserveCall();
  return ledger;
}

export interface NightShiftRunner {
  readonly summary: RunSummary;
}

/**
 * Runs (or resumes) the night shift. The journal is keyed by run id, so an interrupted run resumes
 * when the same NIGHT_SHIFT_RUN_ID is supplied again.
 */
export async function runNightShift(
  config: NightShiftConfig,
  deps: RunnerDeps = {}
): Promise<RunSummary> {
  const now = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? defaultSleep;

  await mkdir(config.evidenceRoot, { recursive: true });
  await mkdir(config.stateRoot, { recursive: true });

  const logger = new Logger({ runId: config.runId, mode: config.mode, evidenceDir: config.evidenceRoot, now });
  await logger.init();

  let lock: RunnerLock | null = null;
  try {
    lock = await acquireRunnerLock({ path: join(config.stateRoot, "runner.lock"), runId: config.runId, now });
  } catch (error) {
    if (error instanceof LockHeldError) {
      await logger.error("runner", "acquire-lock", `refused: ${error.message}`);
      await logger.close();
      return {
        runId: config.runId,
        mode: config.mode,
        status: "failed",
        exitCode: 3,
        durationMs: 0,
        activeMs: 0,
        cycles: 0,
        modelCallsUsed: 0,
        reportPath: "",
        summaryPath: ""
      };
    }
    throw error;
  }

  const startedAtMs = now().getTime();
  let state: NightShiftState;
  let ledger: UsageLedger;
  let resumeEvents = 0;
  let initialized = false;

  try {
    // Recovery: detect whether this run already has durable state. The journal payload is the run
    // loop's RunState wrapper, whose `payload` is the night-shift state itself.
    const probe = new RunJournal<RunState<NightShiftState>>(journalPathFor(config), config.runId);
    const recovered = await probe.recovery();
    const resuming = recovered.checkpoint !== null;
    if (resuming) {
      resumeEvents += 1;
      const prior = recovered.checkpoint!.payload.payload;
      state = {
        ...prior,
        resumeCount: prior.resumeCount + 1,
        // The gap between the last checkpoint and now is downtime: it is not counted as active time.
        lastCheckpointAt: now().toISOString()
      };
      await logger.warn("runner", "resume", `resuming run ${config.runId} at generation ${recovered.generation}`, {
        detail: `stale temp files discarded: ${recovered.staleTempsRemoved}; completed cycles: ${prior.cycles}`
      });
    } else {
      state = freshState(config, now());
      await logger.info("runner", "init", `starting ${config.mode} run ${config.runId}`, {
        detail: `duration ${config.durationMinutes} min, poll ${config.pollSeconds}s, model budget ${config.maxModelCalls}`
      });
    }
    initialized = true;
    ledger = restoreLedger(state, config, deps.usageLedger);
    if (state.modelCallsUsed > 0) {
      await logger.info("runner", "restore-budget", `model calls already consumed: ${state.modelCallsUsed}`);
    }

    const crew = createNightCrew({ model: config.model, providers: deps.providers ?? [], liveModel: config.usesLiveModel });

    // `runWithCheckpoints` restores the payload a previous cycle checkpointed and ignores `initial`,
    // so the newest state is written through the step's own `note`, which is what gets journaled.
    const runStep = async (cycleId: string, next: NightShiftState): Promise<NightShiftState> => {
      const step: RunStep<NightShiftState> = {
        id: cycleId,
        async run(context) {
          // The cycle's real work is finished before this runs; recording is the point.
          context.note(next);
        }
      };
      const result = await runWithCheckpoints<NightShiftState>({
        journalPath: journalPathFor(config),
        runId: config.runId,
        initial: next,
        steps: [step]
      });
      return {
        ...result.payload,
        checkpointsWritten: result.generation + 1,
        lastCheckpointAt: now().toISOString()
      };
    };

    const deadline = new Date(state.scheduledCompletionAt).getTime();
    let cycleNumber = state.cycles;

    while (now().getTime() < deadline) {
      if (deps.maxCycles !== undefined && cycleNumber - state.cycles >= deps.maxCycles) break;
      cycleNumber += 1;
      const cycleId = `cycle-${String(cycleNumber).padStart(3, "0")}`;
      const cycleStartedMs = now().getTime();

      const scan = deps.scan
        ? await deps.scan()
        : await triageRepository({ repoRoot: process.cwd(), now });

      const plan = planCycle(scan.findings, state.analyses);
      await logger.info("triage", "scan", `scanned ${scan.stats.filesScanned} files, ${plan.queued} actionable`, {
        taskId: cycleId,
        detail: `new ${plan.newFindings.length}, changed ${plan.changedFindings.length}, unchanged ${plan.unchanged.length}`
      });
      if (scan.sonar.available) {
        await logger.info("triage", "sonarqube", "findings retrieved", { taskId: cycleId });
      } else {
        await logger.warn("triage", "sonarqube", "unavailable", {
          taskId: cycleId,
          detail: scan.sonar.reason
        });
      }

      const actionable = [...plan.newFindings, ...plan.changedFindings];
      const newAnalyses: PreviousAnalysis[] = [];
      const verification: VerificationOutcome[] = [];

      if (actionable.length === 0) {
        await logger.info("planning", "analyze", "no new findings; deferring analysis until the next poll", {
          taskId: cycleId
        });
      }

      // Model path: only for genuinely new/changed findings, only while budget remains.
      let modelCallsThisCycle = 0;
      const callsBeforeCycle = ledger.callsUsed;
      let validated: ValidatedDecisions = { decisions: [], rejected: [], uncovered: [] };
      if (plan.needsModel && !state.quotaExhausted && !deps.invokeAgent && config.usesLiveModel) {
        try {
          const sent = actionable.slice(0, MAX_FINDINGS_PER_CALL).map(sanitiseFinding);
          const crewResult = await runCrewPass(
            crew,
            {
              scan: { commit: scan.commitSha, findings: sent },
              analyses: null,
              checks: null
            },
            {
              providers: deps.providers ?? [],
              now,
              ...(deps.usageLedger && config.mode === "qualifying"
                ? {
                    recovery: {
                      callsRemaining: () => ledger.callsRemaining,
                      delayMs: 15000,
                      onRetry: async (agentId: string) => {
                        await logger.warn(
                          "crew",
                          "transient-retry",
                          "Temporary model failure; retrying " +
                            agentId + " once after 15 seconds",
                          {
                            taskId: cycleId,
                            detail: "Remaining model calls: " +
                              ledger.callsRemaining
                          }
                        );
                      }
                    }
                  }
                : {})
            }
          );
          modelCallsThisCycle = crewResult.modelCalls;
          for (const handoff of crewResult.handoffs) {
            await logger.info("crew", "handoff", `${handoff.from} -> ${handoff.to}`, {
              taskId: cycleId,
              detail: `delivered ${handoff.deliveredBytes} bytes`
            });
          }
          // The planning agent's reply is validated against the findings actually sent, so the
          // workflow only ever acts on decisions it can tie back to a real finding.
          validated = validateDecisions(crewResult.planningContent ?? "", sent);
          if (validated.decisions.length > 0) {
            await logger.info(
              "planning",
              "model-decisions",
              `accepted ${validated.decisions.length} model decisions`,
              { taskId: cycleId, detail: orderDecisions(validated.decisions).map((d) => `${d.findingId}:${d.priority}`).join(", ") }
            );
          }
          for (const rejection of validated.rejected) {
            await logger.warn("planning", "model-decision", `rejected: ${rejection.reason}`, {
              taskId: cycleId,
              detail: `decision index ${rejection.index}`
            });
          }
          if (validated.uncovered.length > 0) {
            await logger.warn(
              "planning",
              "model-decision",
              `${validated.uncovered.length} findings fell back to deterministic analysis`,
              { taskId: cycleId }
            );
          }
        } catch (error) {
          const message = (error as Error).message;
          if ((error as { code?: string }).code === "USAGE_CAP_EXCEEDED" || /usage cap/i.test(message)) {
            await logger.warn("runner", "quota", "model budget exhausted; continuing model-free", {
              taskId: cycleId,
              detail: message
            });
            state = { ...state, quotaExhausted: true };
          } else if ((error as { code?: string }).code === "PLANNING_RESPONSE_INVALID") {
            await logger.warn("planning", "model-decisions", `response rejected: ${message}`, { taskId: cycleId });
          } else {
            await logger.error("crew", "model-pass", `model pass failed: ${message}`, { taskId: cycleId });
          }
        } finally {
          if (deps.usageLedger) {
            modelCallsThisCycle = ledger.callsUsed - callsBeforeCycle;
            if (ledger.callsRemaining <= 0) {
              state = { ...state, quotaExhausted: true };
            }
          }
        }
      } else if (plan.needsModel && deps.invokeAgent) {
        // Deterministic offline pass: real orchestration, injected agent outputs.
        const crewResult = await runCrewPass(
          crew,
          { scan: { commit: scan.commitSha, findings: actionable }, analyses: null, checks: null },
          { providers: [], now, invoke: deps.invokeAgent }
        );
        for (const handoff of crewResult.handoffs) {
          await logger.info("crew", "handoff", `${handoff.from} -> ${handoff.to}`, {
            taskId: cycleId,
            detail: `delivered ${handoff.deliveredBytes} bytes`
          });
        }
      } else if (plan.needsModel && state.quotaExhausted) {
        await logger.warn("planning", "analyze", "quota exhausted; using deterministic local analysis", {
          taskId: cycleId
        });
      }

      // Analysis: deterministic by default; a validated model decision replaces it when one exists.
      const decisionByFinding = new Map<string, ModelDecision>();
      for (const decision of validated.decisions) decisionByFinding.set(decision.findingId, decision);

      for (const finding of actionable) {
        const decision = decisionByFinding.get(finding.id);
        const analysis: Analysis =
          decision !== undefined ? decisionToAnalysis(decision, finding) : analyzeLocally(finding);
        newAnalyses.push({ findingId: finding.id, snippetHash: finding.snippetHash, analysis });
      }
      const fromModel = actionable.filter((finding) => decisionByFinding.has(finding.id)).length;
      const needingReview = newAnalyses.filter((entry) => requiresReview(entry.analysis)).length;
      if (newAnalyses.length > 0) {
        await logger.info(
          "planning",
          "analyze",
          `analyzed ${newAnalyses.length} findings (${fromModel} by model, ${
            newAnalyses.length - fromModel
          } deterministic; ${needingReview} need human review)`,
          { taskId: cycleId }
        );
      }

      // Verification: model-free, every cycle.
      for (const entry of newAnalyses) {
        const finding = actionable.find((item) => item.id === entry.findingId);
        if (!finding) continue;
        const text = await readRepoFile(process.cwd(), finding.file);
        verification.push(verifyLocally(finding, text));
      }
      for (const outcome of verification) {
        await logger.info("verification", "check", `${outcome.findingId}: ${outcome.status}`, {
          taskId: cycleId,
          detail: outcome.evidence
        });
      }

      const fingerprint = await fingerprintRepo(
        process.cwd(),
        [...new Set(scan.findings.map((finding) => finding.file))],
        scan.commitSha
      );
      const changed = fingerprintChanged(state.fingerprint, fingerprint);

      const allAnalyses = [...state.analyses, ...newAnalyses];
      const cycleEndedMs = now().getTime();
      const nextPollAt = new Date(cycleEndedMs + config.pollSeconds * 1000).toISOString();

      const completed = [...state.completedTasks];
      const failed = [...state.failedTasks];
      const deferred = [...state.deferredTasks];
      for (const outcome of verification) {
        if (outcome.status === "resolved") completed.push(outcome.findingId);
        else if (outcome.status === "failed") failed.push(outcome.findingId);
        else if (outcome.status === "deferred") deferred.push(outcome.findingId);
      }

      state = {
        ...state,
        cycles: cycleNumber,
        scans: state.scans + 1,
        findingsDiscovered: state.findingsDiscovered + plan.newFindings.length,
        analyses: allAnalyses,
        previousVerification: [...state.previousVerification, ...verification].slice(-500),
        commitSha: scan.commitSha,
        sonarStatus: scan.sonar.available ? "available" : scan.sonar.reason,
        fingerprint,
        activeMs: state.activeMs + (cycleEndedMs - cycleStartedMs),
        nextPollAt,
        modelCallsUsed: state.modelCallsUsed + modelCallsThisCycle,
        completedTasks: [...new Set(completed)],
        failedTasks: [...new Set(failed)],
        deferredTasks: [...new Set(deferred)],
        pendingQueue: plan.newFindings.map((finding) => finding.id),
        lastCycleSummary: `${actionable.length} actionable, ${verification.length} verified, repo ${
          changed ? "changed" : "unchanged"
        }`
      };

      state = await runStep(cycleId, state);
      await logger.info("runner", "checkpoint", `saved ${cycleId}`, {
        taskId: cycleId,
        detail: `generation ${state.checkpointsWritten - 1}, active ${Math.round(state.activeMs / 1000)}s, model calls ${state.modelCallsUsed}/${state.modelBudget}`
      });

      const remainingMs = deadline - now().getTime();
      if (remainingMs <= 0) break;
      // Never sleep past the deadline: the final poll is truncated rather than overshooting.
      const waitMs = Math.min(config.pollSeconds * 1000, remainingMs);
      await logger.info("runner", "wait", `sleeping ${Math.round(waitMs / 1000)}s until the next poll`);
      await sleep(waitMs);
    }

    // Finalize: deterministic report from recorded state.
    const finishedAt = now();
    state = {
      ...state,
      status: "completed",
      stage: "finalized",
      lastCheckpointAt: finishedAt.toISOString()
    };
    const reportPaths = await writeReport(config, state, now());

    await logger.info("runner", "finalize", `run ${config.mode} completed`, {
      detail: `cycles ${state.cycles}, model calls ${state.modelCallsUsed}/${state.modelBudget}`
    });
    await logger.close();

    return {
      runId: config.runId,
      mode: config.mode,
      status: "completed",
      exitCode: 0,
      durationMs: finishedAt.getTime() - startedAtMs,
      activeMs: state.activeMs,
      cycles: state.cycles,
      modelCallsUsed: state.modelCallsUsed,
      reportPath: reportPaths.reportPath,
      summaryPath: reportPaths.summaryPath
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await logger.error("runner", "run", `failed: ${message}`);
    await logger.close();
    return {
      runId: config.runId,
      mode: config.mode,
      status: "failed",
      exitCode: 1,
      durationMs: now().getTime() - startedAtMs,
      activeMs: 0,
      cycles: 0,
      modelCallsUsed: 0,
      reportPath: "",
      summaryPath: ""
    };
  } finally {
    await lock.release();
  }
}


export interface ReportPaths {
  readonly reportPath: string;
  readonly summaryPath: string;
}

export async function writeReport(
  config: NightShiftConfig,
  state: NightShiftState,
  now: Date
): Promise<ReportPaths> {
  const started = new Date(state.startedAt);
  const wallMs = now.getTime() - started.getTime();
  const activeMinutes = state.activeMs / 60_000;

  const summary = {
    runId: state.runId,
    mode: state.mode,
    qualifying: state.mode === "qualifying",
    startedAt: state.startedAt,
    finishedAt: now.toISOString(),
    wallClockMinutes: Math.round(wallMs / 60_000),
    activeMinutes: Math.round(activeMinutes * 10) / 10,
    durationMinutesConfigured: state.durationMinutes,
    scheduledCompletionAt: state.scheduledCompletionAt,
    resumedCount: state.resumeCount,
    cycles: state.cycles,
    scans: state.scans,
    findingsDiscovered: state.findingsDiscovered,
    findingsAnalyzed: state.analyses.length,
    completedTasks: state.completedTasks.length,
    deferredTasks: state.deferredTasks.length,
    failedTasks: state.failedTasks.length,
    modelCallsUsed: state.modelCallsUsed,
    modelBudget: state.modelBudget,
    quotaExhausted: state.quotaExhausted,
    checkpointsWritten: state.checkpointsWritten,
    commitSha: state.commitSha,
    sonarStatus: state.sonarStatus,
    status: state.status
  };

  const report = [
    `# Night Shift Morning Report — ${state.runId}`,
    "",
    `**Mode:** ${state.mode}${state.mode === "qualifying" ? "" : ` (NOT qualifying evidence)`}`,
    `**Status:** ${state.status}`,
    `**Started:** ${state.startedAt}`,
    `**Finished:** ${now.toISOString()}`,
    `**Configured duration:** ${state.durationMinutes} minutes`,
    `**Scheduled completion:** ${state.scheduledCompletionAt}`,
    `**Wall clock:** ${summary.wallClockMinutes} minutes`,
    `**Active execution:** ${summary.activeMinutes} minutes`,
    `**Resumes:** ${state.resumeCount}`,
    "",
    "## Agents",
    "",
    "Triage → Planning → Verification (isolated Omega runtimes with explicit, recorded handoffs).",
    "",
    "## Totals",
    "",
    `- Repository scans: ${state.scans}`,
    `- Findings discovered: ${state.findingsDiscovered}`,
    `- Findings analyzed: ${state.analyses.length}`,
    `- Completed tasks: ${state.completedTasks.length}`,
    `- Deferred tasks: ${state.deferredTasks.length}`,
    `- Failed tasks: ${state.failedTasks.length}`,
    `- Model calls consumed: ${state.modelCallsUsed} of ${state.modelBudget}`,
    `- Model quota exhausted: ${state.quotaExhausted ? "yes (model-free monitoring continued)" : "no"}`,
    `- Checkpoints written: ${state.checkpointsWritten}`,
    `- Repository commit: ${state.commitSha || "unknown"}`,
    "",
    "## SonarQube",
    "",
    state.sonarStatus,
    "",
    "## Verification outcomes",
    "",
    state.previousVerification.length === 0
      ? "No findings were verified in this run."
      : state.previousVerification
          .slice(-25)
          .map((outcome) => `- \`${outcome.findingId}\`: **${outcome.status}** — ${outcome.evidence}`)
          .join("\n"),
    "",
    "## Recommended human follow-up",
    "",
    state.analyses.length === 0
      ? "No new findings this run. No action proposed."
      : state.analyses
          .slice(-25)
          .map(
            (entry) =>
              `- \`${entry.findingId}\` (${entry.analysis.category}, risk ${entry.analysis.risk}): ${entry.analysis.recommendation}`
          )
          .join("\n"),
    "",
    "No item is marked fixed without evidence: only a changed source line yields `resolved`.",
    ""
  ].join("\n");

  const reportPath = join(config.evidenceRoot, "morning-report.md");
  const summaryPath = join(config.evidenceRoot, "summary.json");
  await writeFile(reportPath, report, "utf8");
  await writeFile(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  return { reportPath, summaryPath };
}
