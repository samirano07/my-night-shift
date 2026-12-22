import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import type { ModelProvider, ModelRequest } from "@future-agi/omega-core";

import type { Finding } from "../src/night-shift/agents.js";
import { createNightCrew, runCrewPass } from "../src/night-shift/crew.js";
import { UsageLedger, capProviderUsage } from "../src/usage-cap.js";
import { buildProvider } from "../src/night-shift/provider.js";
import { runGeminiPreflight } from "../scripts/gemini-preflight.js";
import { planCycle, analyzeLocally } from "../src/night-shift/cycles.js";

// Regression for: "Gemini usage cap reached: calls limit 1 would be exceeded by 2".
// The runtime itself can send a second request for one logical agent turn (structured-output repair,
// a final tool-free turn). `retry: false` and `modelRetry: false` cover the transport layers, not the
// runtime's turn budget, so the app now also sets `maxModelCalls`, which the runtime checks BEFORE
// sending.

const scratchDirs: string[] = [];

// The provider resolves its key from process.env at request time, before the injected transport runs.
const DUMMY_KEY = "dummy-not-a-real-key";
process.env.GEMINI_API_KEY = DUMMY_KEY;

async function scratch(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "night-shift-oneturn-"));
  scratchDirs.push(dir);
  return dir;
}

after(async () => {
  for (const dir of scratchDirs) {
    await rm(dir, { recursive: true, force: true });
  }
});

const finding: Finding = {
  id: "preflight-sample-0001",
  source: "local-scan",
  rule: "typescript-explicit-any",
  file: "src/preflight-sample.ts",
  line: 1,
  severity: "major",
  message: "const payload: any = JSON.parse(raw);",
  snippetHash: "x",
  description: "An explicit `any`."
};

/** Counts transport requests and answers with a fixed body, valid or not. */
function transport(answer: string, status = 200) {
  const calls: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    calls.push(String(input));
    if (status !== 200) return new Response("upstream error", { status });
    const chunk = (delta: Record<string, unknown>, finish: string | null) =>
      `data: ${JSON.stringify({
        id: "m",
        object: "chat.completion",
        created: 0,
        model: "gemini-3.5-flash-lite",
        choices: [{ index: 0, delta, finish_reason: finish }],
        usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 }
      })}\n\n`;
    const sse = chunk({ role: "assistant", content: answer }, null) + chunk({}, "stop") + "data: [DONE]\n\n";
    return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

const validAnswer = JSON.stringify({
  decisions: [
    {
      findingId: "preflight-sample-0001",
      priority: "p1",
      risk: "medium",
      recommendedAction: "Type the payload.",
      rationale: "The cast defeats checking.",
      requiresHumanReview: true
    }
  ]
});

async function preflightWith(answer: string, status = 200) {
  const dir = await scratch();
  const { fetchImpl, calls } = transport(answer, status);
  let ledger: UsageLedger | undefined;
  let builtCalls = 0;

  const result = await runGeminiPreflight({
    env: {
      GEMINI_API_KEY: "dummy-not-a-real-key",
      NIGHT_SHIFT_MODEL: "google:gemini-3.5-flash-lite"
    },
    evidenceDir: dir,
    finding,
    providerFactory: () => {
      builtCalls += 1;

      const built = buildProvider({
        model: "google:gemini-3.5-flash-lite",
        maxCalls: 1,
        fetchImpl
      });

      ledger = built.ledger;

      return {
        provider: built.provider,
        ledger: built.ledger
      };
    }
  });

  assert.ok(ledger, "Expected the provider factory to create a ledger");

  return { result, calls, ledger, builtCalls };
}

describe("one request per agent turn", () => {
  it("sends exactly one request for a valid structured answer", async () => {
    const { result, calls } = await preflightWith(validAnswer);
    assert.equal(result.exitCode, 0, result.lines.join("\n"));
    assert.equal(calls.length, 1, `expected 1 outbound request, saw ${calls.length}`);
    assert.equal(result.modelCallsUsed, 1);
  });

  it("does not attempt a repair request when the answer is prose", async () => {
    const { result, calls } = await preflightWith("I would fix it by typing the value.");
    // The old failure: a second request attempted, tripping the local cap. Now: exit 4, one request.
    assert.equal(result.exitCode, 4, result.lines.join("\n"));
    assert.equal(calls.length, 1, `must not send a repair request, saw ${calls.length}`);
    assert.equal(result.modelCallsUsed, 1);
  });

  it("does not attempt a repair request when the JSON names an unknown finding", async () => {
    const answer = JSON.stringify({ decisions: [{ ...JSON.parse(validAnswer).decisions[0], findingId: "ghost" }] });
    const { result, calls } = await preflightWith(answer);
    assert.equal(result.exitCode, 4);
    assert.equal(calls.length, 1);
  });

  it("does not attempt a repair request when the JSON is malformed", async () => {
    const { result, calls } = await preflightWith('{ "decisions": [ { "findingId": "x", ');
    assert.equal(result.exitCode, 4);
    assert.equal(calls.length, 1);
  });

  it("never exceeds the one-call preflight budget", async () => {
    const { result, ledger } = await preflightWith(validAnswer);
    assert.equal(ledger.callsUsed, 1);
    assert.equal(result.exitCode, 0);  });

  it("reports a provider failure as exit 1 without a retry" , async () => {
    const { result, calls } = await preflightWith("", 500);
    assert.equal(result.exitCode, 1);
    assert.equal(calls.length, 1, "a failed request is not re-sent (retry:false, modelRetry:false)");
  });

  it("records invocation diagnostics", async () => {
    const { result } = await preflightWith(validAnswer);
    const line = result.lines.find((entry) => entry.startsWith("invocations"));
    assert.ok(line !== undefined, "the preflight reports its invocation count");
    assert.match(line, /1 \(hard ceiling 1\)/);
  });
});

describe("the runtime ceiling is wired into the app", () => {
  it("keeps the default at one request per run", async () => {
    // A provider that would answer prose: without maxModelCalls the runtime could ask for a repair.
    const { fetchImpl, calls } = transport("prose, no json here");
    process.env.GEMINI_API_KEY = "dummy-not-a-real-key";
    const built = buildProvider({ model: "google:gemini-3.5-flash-lite", maxCalls: 1, fetchImpl });
    const crew = createNightCrew({ model: "google:gemini-3.5-flash-lite", providers: [built.provider], liveModel: true });
    const result = await runCrewPass(
      crew,
      { scan: { findings: [finding] }, analyses: null, checks: null },
      { providers: [built.provider], only: ["planning"] }
    );
    assert.equal(calls.length, 1, `runtime sent ${calls.length} requests for one turn`);
    assert.equal(result.invocations.length, 1);
    assert.equal(result.invocations[0].agent, "planning");
  });

  it("allows an explicit higher ceiling when a caller asks for one", async () => {
    const { fetchImpl, calls } = transport(validAnswer);
    process.env.GEMINI_API_KEY = "dummy-not-a-real-key";
    const built = buildProvider({ model: "google:gemini-3.5-flash-lite", maxCalls: 2, fetchImpl });
    const crew = createNightCrew({ model: "google:gemini-3.5-flash-lite", providers: [built.provider], liveModel: true });
    await runCrewPass(
      crew,
      { scan: { findings: [finding] }, analyses: null, checks: null },
      { providers: [built.provider], only: ["triage", "planning"], maxModelCallsPerRun: 1 }
    );
    // Two stages, one request each: the ceiling is per run, not per pass.
    assert.equal(calls.length, 2);
  });
});

describe("deterministic work continues without model budget", () => {
  it("still produces a plan and analyses when the ledger is exhausted", () => {
    const ledger = new UsageLedger({ maxCalls: 1 });
    ledger.reserveCall();
    assert.equal(ledger.callsRemaining, 0);
    // The cycle planner and local analysis never touch the ledger.
    const plan = planCycle([finding], []);
    assert.equal(plan.needsModel, true);
    assert.equal(plan.queued, 1);
    const analysis = analyzeLocally(finding);
    assert.equal(analysis.findingId, finding.id);
    assert.ok(analysis.recommendation.length > 0);
  });
});
