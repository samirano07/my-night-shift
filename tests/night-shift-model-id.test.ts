import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { buildProvider } from "../src/night-shift/provider.js";
import { capProviderUsage, UsageLedger } from "../src/usage-cap.js";
import { createNightCrew, runCrewPass } from "../src/night-shift/crew.js";
import { runGeminiPreflight } from "../scripts/gemini-preflight.js";
import { createProviderFromModel } from "@future-agi/omega-core";

// Regression for the live preflight crash:
//   TypeError: Cannot read properties of undefined (reading 'split')
//   at configuredModels (model-selection.js:28) <- id.split(...)
//
// The provider's `id` is a getter on its class prototype. `capProviderUsage` used to build its wrapper
// with `{ ...provider }`, which copies only OWN enumerable properties, so `id` vanished and the runtime
// crashed while listing configured models — before any request was dispatched, which is why the usage
// counter stayed at 0.

const scratchDirs: string[] = [];

// The provider resolves its key from process.env at request time, before the injected transport runs.
// A dummy value keeps the key check satisfied while the mocked fetch handles the HTTP hop.
const DUMMY_KEY = "dummy-not-a-real-key";
process.env.GEMINI_API_KEY = DUMMY_KEY;

async function scratch(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "night-shift-modelid-"));
  scratchDirs.push(dir);
  return dir;
}

after(async () => {
  for (const dir of scratchDirs) {
    await rm(dir, { recursive: true, force: true });
  }
});

const MODEL = "google:gemini-3.5-flash-lite";

/** Captures the request URL and returns a plausible OpenAI-compatible reply. */
function mockTransport(): { fetchImpl: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, _init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push(url);
    const body = {
      id: "mock-1",
      object: "chat.completion",
      created: 0,
      model: "gemini-3.5-flash-lite",
      choices: [
        {
          index: 0,
          finish_reason: "stop",
          message: {
            role: "assistant",
            content: JSON.stringify({
              decisions: [
                {
                  findingId: "preflight-sample-0001",
                  priority: "p1",
                  risk: "medium",
                  recommendedAction: "Type the value instead of using `any`.",
                  rationale: "The explicit any removes type checking.",
                  requiresHumanReview: true
                }
              ]
            })
          }
        }
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
    };
    // The runtime drives providers through `stream()`, so the mock must answer with SSE frames,
    // ending in a finish_reason and [DONE], exactly as an OpenAI-compatible endpoint would.
    const message = (body.choices[0] as { message: { content: string } }).message.content;
    const chunk = (delta: Record<string, unknown>, finish: string | null) =>
      `data: ${JSON.stringify({ ...body, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    const sse =
      chunk({ role: "assistant", content: message }, null) +
      chunk({}, "stop") +
      "data: [DONE]\n\n";
    return new Response(sse, {
      status: 200,
      headers: { "content-type": "text/event-stream" }
    });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

describe("provider identity survives the usage wrapper", () => {
  it("keeps `id` on a real SDK provider, which lives on the prototype", () => {
    const raw = createProviderFromModel(MODEL, { retry: false });
    // Guard the premise of the bug: `id` is NOT an own property, so a spread would drop it.
    assert.equal(Object.prototype.hasOwnProperty.call(raw, "id"), false);
    assert.equal(typeof raw.id, "string");

    const wrapped = capProviderUsage(raw, new UsageLedger({ maxCalls: 1 }));
    assert.equal(wrapped.id, raw.id, "the wrapper must expose the same provider id");
    assert.equal(Object.getPrototypeOf(wrapped), raw);
  });

  it("buildProvider returns a provider whose id matches the requested model", () => {
    const built = buildProvider({ model: MODEL, maxCalls: 1 });
    assert.equal(built.provider.id, MODEL);
    assert.equal(built.description.retriesDisabled, true);
    assert.equal(built.description.maxCalls, 1);
  });

  it("does not let a second registered provider duplicate or hide the id", () => {
    const a = buildProvider({ model: MODEL, maxCalls: 1 });
    const b = buildProvider({ model: MODEL, maxCalls: 1 });
    assert.equal(a.provider.id, b.provider.id);
    assert.notEqual(a.provider, b.provider);
  });
});

describe("real SDK invocation path with mocked transport", () => {
  it("drives triage -> planning through the runtime without the id crash", async () => {
    const { fetchImpl, calls } = mockTransport();
    const built = buildProvider({ model: MODEL, maxCalls: 2, fetchImpl });
    const crew = createNightCrew({ model: MODEL, providers: [built.provider], liveModel: true });

    const finding = {
      id: "preflight-sample-0001",
      source: "local-scan" as const,
      rule: "typescript-explicit-any",
      file: "src/preflight-sample.ts",
      line: 1,
      severity: "major" as const,
      message: "const payload: any = JSON.parse(raw);",
      snippetHash: "x",
      description: "An explicit `any`."
    };

    const result = await runCrewPass(
      crew,
      { scan: { findings: [finding] }, analyses: null, checks: null },
      // Triage and planning only: two real model turns through the SDK.
      { providers: [built.provider], only: ["triage", "planning"] }
    );

    assert.ok(result.finalContent.length > 0, "the runtime returned content");
    // Only triage and planning execute, producing one genuine handoff.
    assert.equal(result.handoffs.length, 1);
    assert.equal(result.handoffs[0].from, "triage");
    assert.equal(result.handoffs[0].to, "planning");
    assert.equal(calls.length, 2, `expected 2 transport calls, saw ${calls.length}`);
    for (const url of calls) {
      assert.match(url, /generativelanguage\.googleapis\.com/);
    }
    assert.equal(built.ledger.callsUsed, 2);
  });

  it("counts each runtime turn exactly once against the cap", async () => {
    const { fetchImpl, calls } = mockTransport();
    const built = buildProvider({ model: MODEL, maxCalls: 1, fetchImpl });
    const crew = createNightCrew({ model: MODEL, providers: [built.provider], liveModel: true });

    const finding = {
      id: "preflight-sample-0001",
      source: "local-scan" as const,
      rule: "typescript-explicit-any",
      file: "src/preflight-sample.ts",
      line: 1,
      severity: "major" as const,
      message: "const x: any = 1;",
      snippetHash: "x",
      description: "An explicit `any`."
    };

    // Budget of one: the second turn must be refused before dispatch, so only one request goes out.
    await assert.rejects(
      () =>
        runCrewPass(
          crew,
          { scan: { findings: [finding] }, analyses: null, checks: null },
          { providers: [built.provider], only: ["triage", "planning"] }
        ),
      /usage cap/i
    );
    assert.equal(calls.length, 1, "the refused turn must not reach the transport");
    assert.equal(built.ledger.callsUsed, 1);
  });
});

describe("preflight runs the real provider path end to end", () => {
  it("succeeds with a real OpenAI-compatible mocked reply and validates the decision", async () => {
    const dir = await scratch();
    const { fetchImpl, calls } = mockTransport();
    const result = await runGeminiPreflight({
      env: { GEMINI_API_KEY: "dummy-not-a-real-key", NIGHT_SHIFT_MODEL: MODEL },
      evidenceDir: dir,
      finding: {
        id: "preflight-sample-0001",
        source: "local-scan",
        rule: "typescript-explicit-any",
        file: "src/preflight-sample.ts",
        line: 1,
        severity: "major",
        message: "const payload: any = JSON.parse(raw);",
        snippetHash: "x",
        description: "An explicit `any`."
      },
      providerFactory: () => {
        const built = buildProvider({ model: MODEL, maxCalls: 1, fetchImpl });
        return { provider: built.provider, ledger: built.ledger };
      }
    });

    assert.equal(result.exitCode, 0, result.lines.join("\n"));
    assert.equal(result.modelCallsUsed, 1);
    assert.equal(calls.length, 1);
    assert.ok(result.lines.some((line) => /structured decision validated/.test(line)));
    const joined = result.lines.join("\n");
    assert.doesNotMatch(joined, /dummy-not-a-real-key/);
  });

  it("reports a sanitised stack when the runtime fails, excluding the credential", async () => {
    const dir = await scratch();
    const failing = (async () => new Response("denied", { status: 403 })) as unknown as typeof fetch;
    const result = await runGeminiPreflight({
      env: { GEMINI_API_KEY: "dummy-not-a-real-key", NIGHT_SHIFT_MODEL: MODEL },
      evidenceDir: dir,
      finding: {
        id: "preflight-sample-0001",
        source: "local-scan",
        rule: "typescript-explicit-any",
        file: "src/preflight-sample.ts",
        line: 1,
        severity: "major",
        message: "const x: any = 1;",
        snippetHash: "x",
        description: "An explicit `any`."
      },
      providerFactory: () => {
        const built = buildProvider({ model: MODEL, maxCalls: 1, fetchImpl: failing });
        return { provider: built.provider, ledger: built.ledger };
      }
    });
    assert.equal(result.exitCode, 1);
    const joined = result.lines.join("\n");
    assert.doesNotMatch(joined, /dummy-not-a-real-key/);
    assert.match(joined, /403|failed/i);
  });

  it("labels the origin of the finding it sends", async () => {
    const dir = await scratch();
    const { fetchImpl } = mockTransport();
    const result = await runGeminiPreflight({
      env: { GEMINI_API_KEY: "dummy-not-a-real-key", NIGHT_SHIFT_MODEL: MODEL },
      evidenceDir: dir,
      providerFactory: () => {
        const built = buildProvider({ model: MODEL, maxCalls: 1, fetchImpl });
        return { provider: built.provider, ledger: built.ledger };
      }
    });
    const sourceLine = result.lines.find((line) => line.startsWith("source"));
    assert.ok(sourceLine !== undefined, "the preflight must state where its finding came from");
  });
});
