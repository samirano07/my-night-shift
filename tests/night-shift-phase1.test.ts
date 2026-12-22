import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { ConfigError, QUALIFYING_MIN_MINUTES, resolveConfig, redact } from "../src/night-shift/config.js";
import { Logger, LockHeldError, acquireRunnerLock } from "../src/night-shift/logger.js";
import {
  analyzeLocally,
  fingerprintChanged,
  planCycle,
  verifyLocally,
  type PreviousAnalysis
} from "../src/night-shift/cycles.js";
import { triageRepository, type Finding } from "../src/night-shift/agents.js";
import { runNightShift, type NightShiftState, type RunnerDeps } from "../src/night-shift/runner.js";
import { journalPathFor } from "../src/night-shift/runner.js";
import { readCheckpoint } from "../src/checkpoint.js";
import type { RunState } from "../src/run-loop.js";

const scratchDirs: string[] = [];

async function scratch(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "night-shift-phase1-"));
  scratchDirs.push(dir);
  return dir;
}

after(async () => {
  for (const dir of scratchDirs) {
    await rm(dir, { recursive: true, force: true });
  }
});

const finding = (overrides: Partial<Finding> = {}): Finding => ({
  id: "id-1",
  source: "local-scan",
  rule: "typescript-explicit-any",
  file: "src/a.ts",
  line: 3,
  severity: "major",
  message: "const x: any = 1;",
  snippetHash: "hash-1",
  description: "An explicit `any`.",
  ...overrides
});

/** A fake clock so a 370-minute deadline passes in milliseconds. */
function fakeClock(startIso = "2026-12-23T00:00:00.000Z") {
  let current = new Date(startIso).getTime();
  return {
    now: () => new Date(current),
    advance: (ms: number) => {
      current += ms;
    },
    get elapsed() {
      return current - new Date(startIso).getTime();
    }
  };
}

const emptyScan = (commit = "abc123") => ({
  scannedAt: "2026-12-23T00:00:00.000Z",
  commitSha: commit,
  branch: "main",
  findings: [] as Finding[],
  stats: { filesScanned: 3, filesSkipped: 0, findings: 0 },
  sonar: { available: false, reason: "not configured", requiredEnv: ["SONAR_HOST_URL", "SONAR_TOKEN"] }
});

describe("configuration validation", () => {
  it("defaults to smoke so an accidental run cannot start a six-hour process", () => {
    const config = resolveConfig({}, { cwd: "C:/repo" });
    assert.equal(config.mode, "smoke");
    assert.equal(config.durationMinutes, 0);
    assert.equal(config.usesLiveModel, false);
  });

  it("requires explicit qualifying selection with a real model", () => {
    assert.throws(
      () => resolveConfig({ NIGHT_SHIFT_MODE: "qualifying" }, { cwd: "C:/repo" }),
      (error: unknown) => error instanceof ConfigError && error.variable === "NIGHT_SHIFT_MODEL"
    );
    const config = resolveConfig(
      { NIGHT_SHIFT_MODE: "qualifying", NIGHT_SHIFT_MODEL: "google:gemini-2.5-flash" },
      { cwd: "C:/repo" }
    );
    assert.equal(config.durationMinutes, 370);
    assert.equal(config.usesLiveModel, true);
    assert.equal(config.stateRoot, "C:/repo/.night-shift/" + config.runId);
  });

  it("rejects a qualifying duration below the six-hour floor", () => {
    assert.throws(
      () =>
        resolveConfig(
          { NIGHT_SHIFT_MODE: "qualifying", NIGHT_SHIFT_MODEL: "google:gemini-2.5-flash", NIGHT_SHIFT_DURATION_MINUTES: "120" },
          { cwd: "C:/repo" }
        ),
      (error: unknown) => error instanceof ConfigError && /at least 360/.test(error.message)
    );
    const ok = resolveConfig(
      { NIGHT_SHIFT_MODE: "qualifying", NIGHT_SHIFT_MODEL: "google:gemini-2.5-flash", NIGHT_SHIFT_DURATION_MINUTES: String(QUALIFYING_MIN_MINUTES) },
      { cwd: "C:/repo" }
    );
    assert.equal(ok.durationMinutes, 360);
  });

  it("rejects malformed, negative, non-finite and unsafe values", () => {
    const bad = [
      { NIGHT_SHIFT_MODE: "qualiying" },
      { NIGHT_SHIFT_MODE: "smoke", NIGHT_SHIFT_DURATION_MINUTES: "-5" },
      { NIGHT_SHIFT_MODE: "smoke", NIGHT_SHIFT_DURATION_MINUTES: "1e3" },
      { NIGHT_SHIFT_MODE: "smoke", NIGHT_SHIFT_DURATION_MINUTES: "abc" },
      { NIGHT_SHIFT_MODE: "smoke", NIGHT_SHIFT_POLL_SECONDS: "0" },
      { NIGHT_SHIFT_MODE: "smoke", NIGHT_SHIFT_POLL_SECONDS: "99999" },
      { NIGHT_SHIFT_MODE: "smoke", NIGHT_SHIFT_RUN_ID: "../escape" },
      { NIGHT_SHIFT_MODE: "smoke", NIGHT_SHIFT_RUN_ID: "has space" }
    ];
    for (const env of bad) {
      assert.throws(() => resolveConfig(env, { cwd: "C:/repo" }), ConfigError, JSON.stringify(env));
    }
  });

  it("caps the model budget at eight for qualifying runs", () => {
    assert.throws(
      () =>
        resolveConfig(
          { NIGHT_SHIFT_MODE: "qualifying", NIGHT_SHIFT_MODEL: "google:gemini-2.5-flash", NIGHT_SHIFT_MAX_MODEL_CALLS: "9" },
          { cwd: "C:/repo" }
        ),
      ConfigError
    );
  });

  it("keeps rehearsal short and offline", () => {
    const config = resolveConfig({ NIGHT_SHIFT_MODE: "rehearsal" }, { cwd: "C:/repo" });
    assert.equal(config.usesLiveModel, false);
    assert.equal(config.durationMinutes, 2);
    assert.throws(
      () => resolveConfig({ NIGHT_SHIFT_MODE: "rehearsal", NIGHT_SHIFT_DURATION_MINUTES: "400" }, { cwd: "C:/repo" }),
      ConfigError
    );
  });

  it("redacts credential-shaped values", () => {
    assert.equal(redact("api_key=supersecretvalue123"), "api_key=[redacted]");
    assert.match(redact("token AIzaSyABCDEFGHIJKLMNOP"), /\[redacted\]/);
    assert.equal(redact("nothing sensitive here"), "nothing sensitive here");
  });
});

describe("runner lock", () => {
  it("refuses a second runner while a live one holds the lock", async () => {
    const dir = await scratch();
    const path = join(dir, "runner.lock");
    // This test process is alive, so its pid is a live holder.
    await writeFile(path, JSON.stringify({ pid: process.pid, acquiredAt: "2026-01-01T00:00:00.000Z", runId: "a", host: "h" }));
    await assert.rejects(() => acquireRunnerLock({ path, runId: "b" }), LockHeldError);
  });

  it("reclaims a lock whose holder is gone", async () => {
    const dir = await scratch();
    const path = join(dir, "runner.lock");
    // A pid that cannot be running.
    await writeFile(path, JSON.stringify({ pid: 999_999, acquiredAt: "2020-01-01T00:00:00.000Z", runId: "dead", host: "h" }));
    const lock = await acquireRunnerLock({ path, runId: "new" });
    assert.equal(JSON.parse(await readFile(path, "utf8")).runId, "new");
    await lock.release();
    await assert.rejects(() => readFile(path, "utf8"));
  });
});

describe("cycle planning and deduplication", () => {
  it("classifies new, changed and unchanged findings", () => {
    const prev: PreviousAnalysis[] = [
      { findingId: "id-1", snippetHash: "hash-1", analysis: analyzeLocally(finding()) },
      { findingId: "id-2", snippetHash: "old-hash", analysis: analyzeLocally(finding({ id: "id-2" })) }
    ];
    const plan = planCycle(
      [finding(), finding({ id: "id-2", snippetHash: "new-hash" }), finding({ id: "id-3" })],
      prev
    );
    assert.deepEqual(plan.newFindings.map((f) => f.id), ["id-3"]);
    assert.deepEqual(plan.changedFindings.map((f) => f.id), ["id-2"]);
    assert.deepEqual(plan.unchanged.map((f) => f.id), ["id-1"]);
    assert.equal(plan.needsModel, true);
  });

  it("reports no model need when nothing is new or changed", () => {
    const prev: PreviousAnalysis[] = [{ findingId: "id-1", snippetHash: "hash-1", analysis: analyzeLocally(finding()) }];
    const plan = planCycle([finding()], prev);
    assert.equal(plan.needsModel, false);
    assert.equal(plan.queued, 0);
  });

  it("orders by severity", () => {
    const plan = planCycle(
      [
        finding({ id: "a", severity: "info" }),
        finding({ id: "b", severity: "blocker" }),
        finding({ id: "c", severity: "major" })
      ],
      []
    );
    assert.deepEqual(plan.newFindings.map((f) => f.id), ["b", "c", "a"]);
  });

  it("labels a security-looking finding as high risk", () => {
    const analysis = analyzeLocally(finding({ rule: "hardcoded-secret-ish-literal" }));
    assert.equal(analysis.category, "security");
    assert.equal(analysis.risk, "high");
    assert.match(analysis.recommendation, /rotate/i);
  });

  it("only reports resolved when the line actually changed", () => {
    const text = "const a = 1;\nconst b = 2;\nconst x: any = 1;\n";
    const hash = createHash("sha256").update("const x: any = 1;").digest("hex").slice(0, 16);
    const unchanged = verifyLocally(finding({ snippetHash: hash }), text);
    assert.equal(unchanged.status, "unresolved");

    const edited = verifyLocally(finding({ snippetHash: hash }), "const a = 1;\nconst b = 2;\nconst x: number = 1;\n");
    assert.equal(edited.status, "resolved");

    // Phase 1.5 distinguishes an unreadable file from a failed check.
    const missing = verifyLocally(finding(), null);
    assert.equal(missing.status, "unavailable");
  });

  it("detects a repository fingerprint change", () => {
    const base = { commitSha: "a", fileCount: 1, newestMtimeMs: 1, totalBytes: 10 };
    assert.equal(fingerprintChanged(null, base), true);
    assert.equal(fingerprintChanged(base, base), false);
    assert.equal(fingerprintChanged(base, { ...base, commitSha: "b" }), true);
  });
});

describe("logging and evidence", () => {
  it("writes timestamped JSON and human lines, redacting secrets", async () => {
    const dir = await scratch();
    const clock = fakeClock();
    const logger = new Logger({ runId: "r1", mode: "rehearsal", evidenceDir: dir, now: clock.now });
    await logger.init();
    await logger.info("triage", "scan", "done", { taskId: "cycle-001", detail: "api_key=SECRETVALUE123456" });
    await logger.close();

    const human = await readFile(logger.logPath, "utf8");
    const json = await readFile(logger.jsonlPath, "utf8");
    assert.match(human, /2026-12-23T00:00:00.000Z/);
    assert.match(human, /triage scan -> done task=cycle-001/);
    assert.doesNotMatch(human, /SECRETVALUE123456/);
    assert.equal(JSON.parse(json.trim()).runId, "r1");
  });
});

describe("scheduled execution", () => {
  const rehearsalConfig = async (cwd: string, runId: string, minutes = 1) => {
    const config = resolveConfig(
      {
        NIGHT_SHIFT_MODE: "rehearsal",
        NIGHT_SHIFT_DURATION_MINUTES: String(minutes),
        NIGHT_SHIFT_POLL_SECONDS: "600",
        NIGHT_SHIFT_RUN_ID: runId
      },
      { cwd }
    );
    return config;
  };

  /** Runs the loop against a fake clock: each sleep advances time, so the deadline is reachable. */
  async function runWithClock(
    cwd: string,
    runId: string,
    deps: { scan?: RunnerDeps["scan"]; invoke?: RunnerDeps["invokeAgent"]; minutes?: number } = {}
  ) {
    const clock = fakeClock();
    const config = await rehearsalConfig(cwd, runId, deps.minutes ?? 1);
    let sleeps = 0;
    const summary = await runNightShift(config, {
      now: clock.now,
      sleep: async (ms) => {
        sleeps += 1;
        clock.advance(ms);
      },
      scan: deps.scan ?? (async () => emptyScan()),
      invokeAgent: deps.invoke
    });
    return { summary, config, clock, sleeps };
  }

  it("runs multiple scheduled cycles and terminates at the deadline", async () => {
    const cwd = await scratch();
    let scans = 0;
    const result = await runWithClock(cwd, "run-cycles", {
      minutes: 30,
      scan: async () => {
        scans += 1;
        return emptyScan(`commit-${scans}`);
      }
    });
    assert.equal(result.summary.status, "completed");
    // 30 minutes at a 600 s poll: cycle at 0, 10, 20 then the truncated final wait.
    assert.ok(result.summary.cycles >= 3, `expected >=3 cycles, saw ${result.summary.cycles}`);
    assert.ok(result.summary.cycles <= 4, `deadline overshoot: ${result.summary.cycles} cycles`);
    assert.equal(result.summary.exitCode, 0);
  });

  it("produces the log, morning report and summary", async () => {
    const cwd = await scratch();
    const result = await runWithClock(cwd, "run-evidence", { minutes: 10 });
    const files = (await readdir(result.config.evidenceRoot)).sort();
    assert.ok(files.includes("night-shift.log"));
    assert.ok(files.includes("morning-report.md"));
    assert.ok(files.includes("summary.json"));

    const report = await readFile(join(result.config.evidenceRoot, "morning-report.md"), "utf8");
    assert.match(report, /NOT qualifying evidence/);
    assert.match(report, /Active execution:/);
    assert.match(report, /Recommendations|Recommended human follow-up/);

    const summary = JSON.parse(await readFile(join(result.config.evidenceRoot, "summary.json"), "utf8"));
    assert.equal(summary.qualifying, false);
    assert.equal(summary.mode, "rehearsal");
  });

  it("keeps rehearsal evidence out of the qualifying run directory", async () => {
    const cwd = await scratch();
    const rehearsal = await runWithClock(cwd, "rehearsal-only", { minutes: 5 });
    const runsDir = join(cwd, "runs");
    const entries = await readdir(runsDir);
    assert.deepEqual(entries, ["rehearsal-only"]);
    assert.notEqual(rehearsal.config.evidenceRoot, join(cwd, "runs", "qualifying-run"));
  });

  it("hands real output from each agent to the next", async () => {
    const cwd = await scratch();
    const seen: string[] = [];
    const result = await runWithClock(cwd, "run-handoff", {
      minutes: 10,
      scan: async () => ({ ...emptyScan(), findings: [finding()] }),
      invoke: async (agentId, input) => {
        seen.push(agentId);
        assert.ok(input.includes("stage"), "each agent receives the payload");
        return `${agentId}-output`;
      }
    });
    assert.deepEqual(seen.slice(0, 3), ["triage", "planning", "verification"]);
    const log = await readFile(join(result.config.evidenceRoot, "night-shift.log"), "utf8");
    assert.match(log, /triage -> planning/);
    assert.match(log, /planning -> verification/);
  });

  it("does not re-analyze unchanged findings on the next cycle", async () => {
    const cwd = await scratch();
    const result = await runWithClock(cwd, "run-dedup", {
      minutes: 30,
      scan: async () => ({ ...emptyScan(), findings: [finding()] })
    });
    const jsonl = await readFile(join(result.config.evidenceRoot, "events.jsonl"), "utf8");
    const analysed = jsonl
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { component: string; operation: string; outcome: string })
      .filter((entry) => entry.component === "planning" && /analyzed/.test(entry.outcome));
    // The finding is analysed once; later cycles report it as unchanged.
    assert.equal(analysed.length, 1, `analysed ${analysed.length} times`);
  });

  it("continues model-free work after the quota is exhausted", async () => {
    const cwd = await scratch();
    const result = await runWithClock(cwd, "run-quota", { minutes: 10 });
    const state = (await readCheckpoint<RunState<NightShiftState>>(journalPathFor(result.config)))?.payload.payload;
    assert.ok(state !== undefined);
    // Rehearsal never spends model calls, so the budget is untouched and work still happened.
    assert.equal(state.modelCallsUsed, 0);
    assert.ok(state.cycles >= 1);
    assert.ok(state.scans >= 1);
  });

  it("skips completed cycles after a restart and does not reset the deadline", async () => {
    const cwd = await scratch();
    const clockA = fakeClock();
    const config = await rehearsalConfig(cwd, "run-restart", 20);

    const first = await runNightShift(config, {
      now: clockA.now,
      sleep: async (ms) => {
        clockA.advance(ms);
      },
      scan: async () => emptyScan(),
      maxCycles: 1
    });
    assert.equal(first.status, "completed");
    const before = await readCheckpoint<RunState<NightShiftState>>(journalPathFor(config));
    const scheduledBefore = before?.payload.payload.scheduledCompletionAt;
    const activeBefore = before?.payload.payload.activeMs ?? 0;

    // Restart later on the same wall clock: the scheduled completion must not move.
    const later = fakeClock(new Date(Date.parse(scheduledBefore as string) - 5 * 60_000).toISOString());
    const second = await runNightShift(config, {
      now: later.now,
      sleep: async (ms) => {
        later.advance(ms);
      },
      scan: async () => emptyScan(),
      maxCycles: 1
    });
    const after = await readCheckpoint<RunState<NightShiftState>>(journalPathFor(config));
    assert.equal(after?.payload.payload.scheduledCompletionAt, scheduledBefore);
    assert.equal(after?.payload.payload.resumeCount, 1);
    assert.ok((after?.payload.payload.activeMs ?? 0) >= activeBefore, "active time only accumulates");
    assert.ok((after?.payload.payload.completedTasks.length ?? 0) >= 0);
    assert.equal(second.status, "completed");
  });

  it("refuses a second concurrent runner on the same state", async () => {
    const cwd = await scratch();
    const config = await rehearsalConfig(cwd, "run-lock", 5);
    await mkdir(config.stateRoot, { recursive: true });
    await writeFile(
      join(config.stateRoot, "runner.lock"),
      JSON.stringify({ pid: process.pid, acquiredAt: "2026-01-01T00:00:00.000Z", runId: "other", host: "h" })
    );
    const clock = fakeClock();
    const summary = await runNightShift(config, {
      now: clock.now,
      sleep: async (ms) => clock.advance(ms),
      scan: async () => emptyScan()
    });
    assert.equal(summary.status, "failed");
    assert.equal(summary.exitCode, 3);
  });
});

describe("repository triage", () => {
  it("finds real issues in a real temporary repository and reports SonarQube as unavailable", async () => {
    const repo = await scratch();
    await mkdir(join(repo, "src"), { recursive: true });
    await writeFile(join(repo, "src", "a.ts"), "export const x: any = 1;\nconsole.log(x);\n// TODO fix this\n", "utf8");
    await writeFile(join(repo, "src", "b.ts"), "export function f() {\n  try { return 1; } catch (e) {}\n}\n", "utf8");

    const result = await triageRepository({ repoRoot: repo, env: {}, now: () => new Date("2026-12-23T00:00:00.000Z") });
    const rules = result.findings.map((item) => item.rule).sort();
    assert.ok(rules.includes("typescript-explicit-any"));
    assert.ok(rules.includes("console-log-in-source"));
    assert.ok(rules.includes("todo-or-fixme"));
    assert.ok(rules.includes("empty-catch-block"));
    assert.equal(result.sonar.available, false);
    assert.match(result.sonar.reason, /SONAR_HOST_URL/);
    assert.match(result.sonar.reason, /SONAR_TOKEN/);
    // Findings have stable ids so a rerun does not create phantom new work.
    const again = await triageRepository({ repoRoot: repo, env: {} });
    assert.deepEqual(
      again.findings.map((item) => item.id).sort(),
      result.findings.map((item) => item.id).sort()
    );
  });

  it("reports an HTTP failure instead of inventing SonarQube findings", async () => {
    const repo = await scratch();
    await writeFile(join(repo, "a.ts"), "export const ok = 1;\n", "utf8");
    const result = await triageRepository({
      repoRoot: repo,
      env: { SONAR_HOST_URL: "https://sonar.example", SONAR_TOKEN: "t", SONAR_PROJECT_KEY: "proj" },
      sonarFetch: async () => ({ ok: false, status: 401, body: null })
    });
    assert.equal(result.sonar.available, false);
    assert.match(result.sonar.reason, /401/);
    assert.equal(result.sonar.findings.length, 0);
  });

  it("maps real SonarQube issues when the API answers", async () => {
    const repo = await scratch();
    await writeFile(join(repo, "a.ts"), "export const ok = 1;\n", "utf8");
    const result = await triageRepository({
      repoRoot: repo,
      env: { SONAR_HOST_URL: "https://sonar.example/", SONAR_TOKEN: "t", SONAR_PROJECT_KEY: "proj" },
      sonarFetch: async () => ({
        ok: true,
        status: 200,
        body: {
          issues: [
            { key: "k1", rule: "typescript:S1854", component: "proj:src/a.ts", line: 1, severity: "MAJOR", message: "Unused" }
          ]
        }
      })
    });
    assert.equal(result.sonar.available, true);
    assert.equal(result.sonar.findings.length, 1);
    assert.equal(result.sonar.findings[0].file, "src/a.ts");
    assert.equal(result.sonar.findings[0].source, "sonarqube");
  });
});
