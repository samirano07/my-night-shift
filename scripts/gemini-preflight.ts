import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { EchoModelProvider, type ModelProvider } from "@future-agi/omega-core";

import { createNightCrew, runCrewPass } from "../src/night-shift/crew.js";
import { triageRepository, type Finding } from "../src/night-shift/agents.js";
import { redact, resolveConfig } from "../src/night-shift/config.js";
import { buildPlanningPrompt, sanitiseFinding, validateDecisions } from "../src/night-shift/planning.js";
import { buildProvider } from "../src/night-shift/provider.js";

// One-request Gemini connectivity check. It uses the same provider construction as a qualifying run
// (`buildProvider` → `createProviderFromModel(model, { retry: false })` → `capProviderUsage`), sends a
// single sanitised repository finding to the real planning agent, validates the structured reply, and
// exits. It never starts the scheduler.
//
// The budget is pinned to ONE call regardless of configuration: a preflight must not be able to spend
// part of the eight-call run budget, and it must fail on the first call rather than retrying.

export const PREFLIGHT_MAX_CALLS = 1;
export interface GeminiPreflightOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly providerFactory?: (model: string, maxCalls: number) => { provider: ModelProvider; ledger: { callsUsed: number } };
  readonly evidenceDir?: string;
  readonly now?: () => Date;
  /** Injected finding, so the command is testable without reading the repository. */
  readonly finding?: Finding;
}

/**
 * A sanitised stack: file:line frames only, with any credential-shaped text redacted. Enough to locate
 * the failure without ever printing a key, a header or a request body.
 */
function sanitisedStack(error: unknown, maxFrames = 6): string[] {
  const stack = error instanceof Error ? error.stack ?? "" : "";
  return stack
    .split(/\r?\n/)
    .slice(1, maxFrames + 1)
    .map((frame) => redact(frame.trim()).slice(0, 200));
}

export interface GeminiPreflightResult {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly lines: readonly string[];
  readonly modelCallsUsed: number;
  readonly evidencePath: string;
}

/** Runs the real local scanner and returns its highest-severity finding, or null when there is none. */
async function scanRepoForSample(): Promise<Finding | null> {
  try {
    const result = await triageRepository({ repoRoot: process.cwd(), env: {} });
    if (result.findings.length === 0) return null;
    const rank: Record<string, number> = { blocker: 0, critical: 1, major: 2, minor: 3, info: 4 };
    return [...result.findings].sort(
      (left, right) =>
        (rank[left.severity] ?? 9) - (rank[right.severity] ?? 9) ||
        left.file.localeCompare(right.file) ||
        left.line - right.line
    )[0];
  } catch {
    return null;
  }
}

const SAMPLE_FINDING: Finding = {
  id: "preflight-sample-0001",
  source: "local-scan",
  rule: "typescript-explicit-any",
  file: "src/preflight-sample.ts",
  line: 1,
  severity: "major",
  message: "const payload: any = JSON.parse(raw);",
  snippetHash: "preflight-sample",
  description: "An explicit `any` erases type checking at this call site."
};

export async function runGeminiPreflight(options: GeminiPreflightOptions = {}): Promise<GeminiPreflightResult> {
  const env = options.env ?? process.env;
  const now = options.now ?? (() => new Date());
  const lines: string[] = [];
  const push = (line: string): void => {
    lines.push(line);
  };

  push("Gemini preflight (exactly one provider request)");

  let model = "echo";
  try {
    // Qualifying-mode config resolution, so the preflight validates the same rules a real run does.
    const config = resolveConfig(
      {
        ...env,
        NIGHT_SHIFT_MODE: "qualifying",
        NIGHT_SHIFT_MODEL: env.NIGHT_SHIFT_MODEL ?? "google:gemini-2.5-flash"
      },
      { cwd: process.cwd() }
    );
    model = config.model;
  } catch (error) {
    push(`FAIL  configuration: ${(error as Error).message}`);
    return finish(false, 2, lines, 0, options, now);
  }
  push(`model       ${model}`);
  push(`budget      1 call (preflight-pinned; the run budget of 8 is untouched)`);
  push(`retries     disabled (retry: false)`);

  const vendor = model.includes(":") ? model.slice(0, model.indexOf(":")) : "";
  const credentialEnv = vendor === "google" || vendor === "gemini" ? ["GEMINI_API_KEY", "GOOGLE_API_KEY"] : ["OPENAI_API_KEY"];
  const present = credentialEnv.filter((name) => (env[name] ?? "").trim().length > 0);
  if (present.length === 0) {
    push(`FAIL  no credential set. Expected one of: ${credentialEnv.join(", ")}`);
    push("      Set it in this shell and re-run. The value is never printed.");
    return finish(false, 2, lines, 0, options, now);
  }
  push(`credential  ${present[0]} is set (value not shown)`);

  // Prefer a finding the real scanner produced in this repository; fall back to a labelled sample
  // only when the scan yields nothing, so a connectivity check is never silently synthetic.
  let finding: Finding;
  let findingOrigin: string;
  if (options.finding !== undefined) {
    finding = sanitiseFinding(options.finding);
    findingOrigin = "injected";
  } else {
    const scanned = await scanRepoForSample();
    if (scanned !== null) {
      finding = sanitiseFinding(scanned);
      findingOrigin = "real repository scan";
    } else {
      finding = sanitiseFinding(SAMPLE_FINDING);
      findingOrigin = "FALLBACK SAMPLE (no scannable finding in this repository)";
    }
  }
  push(`finding     ${finding.rule} at ${finding.file}:${finding.line}`);
  push(`source      ${findingOrigin}`);

  let provider: ModelProvider;
  let ledger: { callsUsed: number };
  try {
    const built = options.providerFactory
      ? options.providerFactory(model, PREFLIGHT_MAX_CALLS)
      : buildProvider({ model, maxCalls: PREFLIGHT_MAX_CALLS });
    provider = built.provider;
    ledger = built.ledger;
  } catch (error) {
    push(`FAIL  provider construction: ${(error as Error).message}`);
    return finish(false, 2, lines, 0, options, now);
  }

  const crew = createNightCrew({ model, providers: [provider], liveModel: true });
  const prompt = buildPlanningPrompt([finding]);
  push(`prompt      ${prompt.length} characters (structured decision contract)`);
  let content = "";
  try {
    const result = await runCrewPass(
      crew,
      { scan: { findings: [finding] }, analyses: null, checks: null },
      // Only the planning agent runs: one provider request is the entire preflight cost.
      { providers: [provider], now, only: ["planning"] }
    );
    content = result.finalContent;
    push(`PASS  provider returned a reply (${content.length} characters)`);
    // Sanitised per-invocation diagnostics: invocation number, agent, answer size. Never a key.
    push(`invocations  ${result.invocations.length} (hard ceiling ${PREFLIGHT_MAX_CALLS})`);
    for (const record of result.invocations) {
      push(
        `      #${record.invocation} ${record.agent}: ${record.outcome}, ${record.answerChars} chars` +
          (record.httpStatus !== undefined ? `, http ${record.httpStatus}` : "") +
          (record.finishReason !== undefined ? `, finish ${record.finishReason}` : "")
      );
    }
  } catch (error) {
    // The message is sanitised by the provider layer; never echo a raw key or URL.
    const message = error instanceof Error ? error.message : String(error);
    push(`FAIL  provider request failed: ${message}`);
    push(`      model calls consumed: ${ledger.callsUsed}`);
    for (const frame of sanitisedStack(error)) push(`      ${frame}`);
    return finish(false, 1, lines, ledger.callsUsed, options, now);
  }

  // A reply that parses but yields no accepted decision is NOT a pass: the model answered, but the
  // workflow would fall back to deterministic analysis and the structured contract is unproven.
  // Exit code 4 is distinct from 1 (request failed) and 2 (config/credential), so the operator can tell
  // "could not connect" from "connected but produced nothing usable".
  let accepted = 0;
  try {
    const validated = validateDecisions(content, [finding]);
    accepted = validated.decisions.length;
    if (accepted === 0) {
      push("FAIL  connected, but the reply yielded zero accepted decisions");
      for (const rejection of validated.rejected.slice(0, 5)) {
        push(`      rejected[${rejection.index}]: ${rejection.reason}`);
      }
      if (validated.uncovered.length > 0) {
        push(`      uncovered findings: ${validated.uncovered.join(", ")} (would fall back to deterministic analysis)`);
      }
      push(`      first 300 chars of the answer: ${content.slice(0, 300)}`);
      push("      model calls consumed: " + String(ledger.callsUsed));
      return finish(false, 4, lines, ledger.callsUsed, options, now);
    }
    push(`PASS  structured decision validated for ${validated.decisions[0].findingId}`);
    push(
      `      priority=${validated.decisions[0].priority} risk=${validated.decisions[0].risk} ` +
        `review=${validated.decisions[0].requiresHumanReview}`
    );
    push(`      action: ${validated.decisions[0].recommendedAction.slice(0, 160)}`);
  } catch (error) {
    push(`FAIL  connected, but the reply yielded zero accepted decisions: ${(error as Error).message}`);
    push(`      first 300 chars of the answer: ${content.slice(0, 300)}`);
    push("      model calls consumed: " + String(ledger.callsUsed));
    return finish(false, 4, lines, ledger.callsUsed, options, now);
  }

  push(`model calls consumed: ${ledger.callsUsed} of ${PREFLIGHT_MAX_CALLS}`);
  return finish(true, 0, lines, ledger.callsUsed, options, now);
}

async function finish(
  ok: boolean,
  exitCode: number,
  lines: readonly string[],
  modelCallsUsed: number,
  options: GeminiPreflightOptions,
  now: () => Date
): Promise<GeminiPreflightResult> {
  const evidenceDir = options.evidenceDir ?? join(process.cwd(), "runs", "preflight-gemini");
  const evidencePath = join(evidenceDir, "gemini-preflight.log");
  try {
    await mkdir(evidenceDir, { recursive: true });
    await writeFile(
      evidencePath,
      `${now().toISOString()} ${ok ? "PASS" : "FAIL"} model_calls=${modelCallsUsed}\n${lines.join("\n")}\n`,
      "utf8"
    );
  } catch {
    // Evidence is best-effort; the exit code is the contract.
  }
  return { ok, exitCode, lines, modelCallsUsed, evidencePath };
}

if (process.argv[1]?.includes("gemini-preflight")) {
  runGeminiPreflight()
    .then((result) => {
      for (const line of result.lines) console.log(line);
      console.log(`evidence: ${result.evidencePath}`);
      process.exitCode = result.exitCode;
    })
    .catch((error: unknown) => {
      console.error(`FAIL  ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    });
}

export { buildPlanningPrompt, EchoModelProvider };
