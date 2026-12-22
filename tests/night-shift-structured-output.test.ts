import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import type { ModelProvider, ModelRequest } from "@future-agi/omega-core";

import type { Finding } from "../src/night-shift/agents.js";
import {
  DECISION_OUTPUT_SCHEMA,
  PLANNING_JSON_CONTRACT,
  PlanningResponseError,
  buildPlanningPrompt,
  extractAnswerText,
  validateDecisions
} from "../src/night-shift/planning.js";
import { UsageLedger, capProviderUsage } from "../src/usage-cap.js";
import { runGeminiPreflight } from "../scripts/gemini-preflight.js";

const scratchDirs: string[] = [];

async function scratch(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "night-shift-structured-"));
  scratchDirs.push(dir);
  return dir;
}

after(async () => {
  for (const dir of scratchDirs) {
    await rm(dir, { recursive: true, force: true });
  }
});

const finding = (overrides: Partial<Finding> = {}): Finding => ({
  id: "f-1",
  source: "local-scan",
  rule: "typescript-explicit-any",
  file: "src/a.ts",
  line: 3,
  severity: "major",
  message: "const x: any = 1;",
  snippetHash: "h1",
  description: "An explicit `any`.",
  ...overrides
});

const decision = (overrides: Record<string, unknown> = {}) => ({
  findingId: "f-1",
  priority: "p1",
  risk: "high",
  recommendedAction: "Replace `any` with a concrete type.",
  rationale: "The cast defeats type checking.",
  requiresHumanReview: true,
  ...overrides
});

const json = (payload: unknown): string => JSON.stringify(payload);

describe("structured output contract", () => {
  it("declares a schema that exactly matches the validator's fields", () => {
    const properties = Object.keys(
      (DECISION_OUTPUT_SCHEMA.properties.decisions.items.properties as Record<string, unknown>) ?? {}
    ).sort();
    assert.deepEqual(properties, [
      "findingId",
      "priority",
      "rationale",
      "recommendedAction",
      "requiresHumanReview",
      "risk"
    ]);
    assert.deepEqual([...DECISION_OUTPUT_SCHEMA.required], ["decisions"]);
    assert.deepEqual(
      [...DECISION_OUTPUT_SCHEMA.properties.decisions.items.required].sort(),
      properties
    );
    // No extra top-level or per-decision fields are permitted.
    assert.equal(DECISION_OUTPUT_SCHEMA.additionalProperties, false);
    assert.equal(DECISION_OUTPUT_SCHEMA.properties.decisions.items.additionalProperties, false);
  });

  it("states the prohibitions the parser depends on", () => {
    for (const phrase of [/Markdown/i, /code fences/i, /explanation/i, /invent/i, /Do not add fields/i]) {
      assert.match(PLANNING_JSON_CONTRACT, phrase);
    }
  });

  it("puts the contract inside the prompt payload", () => {
    const parsed = JSON.parse(buildPlanningPrompt([finding()])) as { task: string };
    assert.match(parsed.task, /exactly one JSON object/i);
    assert.match(parsed.task, /p0/);
  });
});

describe("answer extraction separates reasoning from the final answer", () => {
  it("returns the answer string as-is", () => {
    assert.equal(extractAnswerText({ content: "  {\"a\":1}\n " }), "{\"a\":1}");
  });

  it("uses text parts of content and ignores non-text parts", () => {
    const text = extractAnswerText({
      content: [
        { type: "text", text: "{\"de" },
        { type: "image", url: "x" },
        { type: "text", text: "cisions\":[]}" }
      ]
    });
    assert.equal(text, "{\"decisions\":[]}");
  });

  it("never reads reasoning: content only", () => {
    // A result carrying reasoning but an empty answer must yield nothing, not the reasoning text.
    const output = { content: "", reasoning: [{ text: "the model was thinking about split()" }] };
    assert.equal(extractAnswerText(output as { content: string }), "");
  });

  it("tolerates a missing content field", () => {
    assert.equal(extractAnswerText({}), "");
  });
});

describe("parser tolerance and strict validation", () => {
  it("accepts valid structured JSON", () => {
    const result = validateDecisions(json({ decisions: [decision()] }), [finding()]);
    assert.equal(result.decisions.length, 1);
    assert.equal(result.rejected.length, 0);
  });

  it("accepts JSON wrapped in a Markdown code fence", () => {
    const fenced = `\`\`\`json\n${json({ decisions: [decision()] })}\n\`\`\``;
    const result = validateDecisions(fenced, [finding()]);
    assert.equal(result.decisions.length, 1);
  });

  it("accepts JSON surrounded by prose, including a trailing sentence", () => {
    const prose = `Here is my assessment.\n\n${json({ decisions: [decision()] })}\n\nHope that helps!`;
    const result = validateDecisions(prose, [finding()]);
    assert.equal(result.decisions.length, 1);
  });

  it("is not confused by braces that follow the object", () => {
    const messy = `${json({ decisions: [decision()] })} (see also {note: not json})`;
    const result = validateDecisions(messy, [finding()]);
    assert.equal(result.decisions.length, 1);
  });

  it("rejects plain prose with no JSON", () => {
    assert.throws(
      () => validateDecisions("I would replace the any with a concrete type.", [finding()]),
      (error: unknown) => error instanceof PlanningResponseError && /no JSON object/.test(error.message)
    );
  });

  it("rejects malformed JSON", () => {
    assert.throws(
      () => validateDecisions('{ "decisions": [ { "findingId": "f-1", ', [finding()]),
      (error: unknown) => error instanceof PlanningResponseError && /no JSON object/.test(error.message)
    );
  });

  it("rejects an invented finding id and reports the real one uncovered", () => {
    const result = validateDecisions(json({ decisions: [decision({ findingId: "made-up" })] }), [finding()]);
    assert.equal(result.decisions.length, 0);
    assert.match(result.rejected[0].reason, /unknown findingId/);
    assert.deepEqual(result.uncovered, ["f-1"]);
  });

  it("rejects a decision missing a required field", () => {
    const { rationale: _omitted, ...partial } = decision();
    const result = validateDecisions(json({ decisions: [partial] }), [finding()]);
    assert.equal(result.decisions.length, 0);
    assert.match(result.rejected[0].reason, /rationale/);
  });

  it("rejects an empty decisions array as zero accepted decisions", () => {
    const result = validateDecisions(json({ decisions: [] }), [finding()]);
    assert.equal(result.decisions.length, 0);
    assert.deepEqual(result.uncovered, ["f-1"]);
  });

  it("rejects a non-boolean requiresHumanReview", () => {
    const result = validateDecisions(json({ decisions: [decision({ requiresHumanReview: "true" })] }), [finding()]);
    assert.equal(result.decisions.length, 0);
    assert.match(result.rejected[0].reason, /requiresHumanReview/);
  });
});

/** A provider that returns a fixed answer for whatever the runtime sends. */
function replyingProvider(answer: string): ModelProvider {
  return {
    id: "google:gemini-3.5-flash-lite",
    supports: ["text"] as const,
    async generate(_request: ModelRequest) {
      return { content: answer, toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } };
    }
  } as unknown as ModelProvider;
}

async function runPreflightWith(answer: string) {
  const dir = await scratch();
  const ledger = new UsageLedger({ maxCalls: 1 });
  const capped = capProviderUsage(replyingProvider(answer), ledger);
  const result = await runGeminiPreflight({
    env: { GEMINI_API_KEY: "dummy-not-a-real-key", NIGHT_SHIFT_MODEL: "google:gemini-3.5-flash-lite" },
    evidenceDir: dir,
    finding: finding({ id: "preflight-sample-0001" }),
    providerFactory: () => ({ provider: capped, ledger })
  });
  return { result, ledger };
}

describe("preflight status distinguishes connected from usable", () => {
  it("passes with exit 0 when a decision is accepted", async () => {
    const { result } = await runPreflightWith(
      json({ decisions: [decision({ findingId: "preflight-sample-0001" })] })
    );
    assert.equal(result.exitCode, 0, result.lines.join("\n"));
    assert.ok(result.lines.some((line) => /^PASS {2}structured decision validated/.test(line)));
  });

  it("fails with exit 4 when connected but zero decisions are accepted", async () => {
    const { result, ledger } = await runPreflightWith("I would fix that by typing the value.");
    assert.equal(result.exitCode, 4, result.lines.join("\n"));
    assert.ok(result.lines.some((line) => /zero accepted decisions/.test(line)));
    assert.match(result.lines.join("\n"), /zero accepted decisions/);
    assert.match(result.lines.join("\n"), /no JSON object/);
    assert.equal(ledger.callsUsed, 1, "the call was still consumed and accounted for");
    // Connectivity is genuinely reportable as PASS; what must never be reported is an accepted decision.
    assert.ok(
      !result.lines.some((line) => /structured decision validated/.test(line)),
      "must not claim a validated decision"
    );
  });

  it("fails with exit 4 when the answer is JSON but names an invented finding", async () => {
    const { result } = await runPreflightWith(json({ decisions: [decision({ findingId: "ghost" })] }));
    assert.equal(result.exitCode, 4);
    assert.ok(result.lines.some((line) => /unknown findingId/.test(line)));
  });

  it("does not leak the credential in any status", async () => {
    const { result } = await runPreflightWith("prose only");
    assert.doesNotMatch(result.lines.join("\n"), /dummy-not-a-real-key/);
  });
});
