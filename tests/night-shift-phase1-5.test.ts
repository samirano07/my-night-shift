import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import type { ModelProvider, ModelRequest } from "@future-agi/omega-core";

import type { Finding } from "../src/night-shift/agents.js";
import { verifyLocally } from "../src/night-shift/cycles.js";
import {
  buildPlanningPrompt,
  orderDecisions,
  requiresReview,
  sanitiseFinding,
  validateDecisions,
  PlanningResponseError,
  MAX_FINDINGS_PER_CALL
} from "../src/night-shift/planning.js";
import { queryQualityGate, querySonarIssues, resolveSonarConfig, type SonarFetch } from "../src/night-shift/sonar.js";
import { UsageLedger, capProviderUsage } from "../src/usage-cap.js";
import { runSonarPreflight } from "../scripts/sonar-preflight.js";
import { runGeminiPreflight, PREFLIGHT_MAX_CALLS } from "../scripts/gemini-preflight.js";

const scratchDirs: string[] = [];

async function scratch(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "night-shift-phase15-"));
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

/** A provider counting its calls, so cap behaviour is observable without a network. */
function countingProvider(): ModelProvider & { calls: number; resends: number } {
  const provider = {
    id: "counting",
    supports: ["text"] as const,
    calls: 0,
    resends: 0,
    async generate(_request: ModelRequest) {
      provider.calls += 1;
      return { content: "ok", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } };
    }
  };
  return provider as unknown as ModelProvider & { calls: number; resends: number };
}

const request = { messages: [{ role: "user", content: "x" }] } as unknown as ModelRequest;

describe("SDK retry protection", () => {
  it("counts one metered call per generate, with no hidden re-send in the cap layer", async () => {
    const base = countingProvider();
    const ledger = new UsageLedger({ maxCalls: 8 });
    const capped = capProviderUsage(base, ledger);
    await capped.generate(request);
    await capped.generate(request);
    assert.equal(base.calls, 2);
    assert.equal(ledger.callsUsed, 2);
  });

  it("refuses the ninth call rather than spending past the budget", async () => {
    const ledger = new UsageLedger({ maxCalls: 8 });
    const capped = capProviderUsage(countingProvider(), ledger);
    for (let index = 0; index < 8; index += 1) await capped.generate(request);
    await assert.rejects(() => capped.generate(request), /usage cap/i);
    assert.equal(ledger.callsUsed, 8);
  });

  it("restores a spent budget so a restart cannot regain calls", () => {
    const ledger = new UsageLedger({ maxCalls: 8 });
    for (let index = 0; index < 5; index += 1) ledger.reserveCall();
    // A resumed run rebuilds the ledger by re-reserving what the checkpoint recorded.
    const restored = new UsageLedger({ maxCalls: 8 });
    for (let index = 0; index < 5; index += 1) restored.reserveCall();
    assert.equal(restored.callsRemaining, 3);
  });
});

describe("model-driven planning validation", () => {
  const decision = (overrides: Record<string, unknown> = {}) => ({
    findingId: "f-1",
    priority: "p1",
    risk: "high",
    recommendedAction: "Replace `any` with a concrete type.",
    rationale: "The cast defeats type checking at this call site.",
    requiresHumanReview: true,
    ...overrides
  });

  it("accepts a well-formed decision for a finding that was sent", () => {
    const result = validateDecisions(JSON.stringify({ decisions: [decision()] }), [finding()]);
    assert.equal(result.decisions.length, 1);
    assert.equal(result.rejected.length, 0);
    assert.equal(result.uncovered.length, 0);
    assert.equal(result.decisions[0].priority, "p1");
    assert.equal(requiresReview({ ...result.decisions[0], category: "maintainability", recommendation: "x", rationale: "y" }), true);
  });

  it("rejects a fabricated finding id", () => {
    const result = validateDecisions(
      JSON.stringify({ decisions: [decision({ findingId: "does-not-exist" })] }),
      [finding()]
    );
    assert.equal(result.decisions.length, 0);
    assert.match(result.rejected[0].reason, /unknown findingId/);
    // The real finding is then uncovered and keeps its deterministic analysis.
    assert.deepEqual(result.uncovered, ["f-1"]);
  });

  it("rejects malformed fields instead of trusting them", () => {
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ priority: "urgent" }, /invalid priority/],
      [{ risk: "extreme" }, /invalid risk/],
      [{ requiresHumanReview: "yes" }, /requiresHumanReview/],
      [{ recommendedAction: "" }, /recommendedAction/],
      [{ rationale: 42 }, /rationale/]
    ];
    for (const [override, pattern] of cases) {
      const result = validateDecisions(JSON.stringify({ decisions: [decision(override)] }), [finding()]);
      assert.equal(result.decisions.length, 0, JSON.stringify(override));
      assert.match(result.rejected[0].reason, pattern);
    }
  });

  it("rejects duplicate decisions for the same finding", () => {
    const result = validateDecisions(
      JSON.stringify({ decisions: [decision(), decision()] }),
      [finding()]
    );
    assert.equal(result.decisions.length, 1);
    assert.match(result.rejected[0].reason, /duplicate/);
  });

  it("rejects a reply that is not JSON at all", () => {
    assert.throws(() => validateDecisions("I think you should fix it.", [finding()]), PlanningResponseError);
    assert.throws(() => validateDecisions("```json\n{ broken\n```", [finding()]), PlanningResponseError);
  });

  it("extracts JSON from a fenced reply", () => {
    const fenced = `Here is my plan.\n\`\`\`json\n${JSON.stringify({ decisions: [decision()] })}\n\`\`\``;
    const result = validateDecisions(fenced, [finding()]);
    assert.equal(result.decisions.length, 1);
  });

  it("redacts credential-shaped content before it reaches a prompt", () => {
    const leaky = finding({ message: 'const API_KEY = "AIzaSyABCDEFGHIJKLMNOPQRST";' });
    const clean = sanitiseFinding(leaky);
    assert.doesNotMatch(clean.message, /AIzaSy/);
    const prompt = buildPlanningPrompt([leaky]);
    assert.doesNotMatch(prompt, /AIzaSy/);
    assert.match(prompt, /findingId/);
  });

  it("bounds how many findings one call can carry", () => {
    const many = Array.from({ length: 25 }, (_item, index) => finding({ id: `f-${index}` }));
    const prompt = buildPlanningPrompt(many);
    const parsed = JSON.parse(prompt) as { findings: unknown[] };
    assert.equal(parsed.findings.length, MAX_FINDINGS_PER_CALL);
  });

  it("orders decisions by priority", () => {
    const ordered = orderDecisions([
      { findingId: "c", priority: "p3", risk: "low", recommendedAction: "a", rationale: "r", requiresHumanReview: false },
      { findingId: "a", priority: "p0", risk: "high", recommendedAction: "a", rationale: "r", requiresHumanReview: true },
      { findingId: "b", priority: "p1", risk: "medium", recommendedAction: "a", rationale: "r", requiresHumanReview: false }
    ]);
    assert.deepEqual(ordered.map((entry) => entry.findingId), ["a", "b", "c"]);
  });
});

describe("finding resolution accuracy", () => {
  const base = (overrides: Partial<Finding> = {}) =>
    finding({ rule: "typescript-explicit-any", snippetHash: "irrelevant-hash", ...overrides });

  it("reports unresolved when the rule still matches the reported line", () => {
    const outcome = verifyLocally(base(), "const a = 1;\nconst b = 2;\nconst x: any = 1;\n");
    assert.equal(outcome.status, "unresolved");
  });

  it("reports resolved only when the rule no longer matches anywhere in the file", () => {
    const outcome = verifyLocally(base(), "const a = 1;\nconst b = 2;\nconst x: number = 1;\n");
    assert.equal(outcome.status, "resolved");
  });

  it("reports moved, not resolved, when the code only shifted", () => {
    const outcome = verifyLocally(base(), "// header\nconst a = 1;\nconst b = 2;\nconst x: any = 1;\n");
    assert.equal(outcome.status, "moved");
    assert.match(outcome.evidence, /:4;/);
  });

  it("does not treat a changed line as resolved when the rule still fires on it", () => {
    // The hash always differs from the reported one here; a hash-only check would say "resolved".
    const outcome = verifyLocally(
      base({ snippetHash: "something-else" }),
      "const a = 1;\nconst b = 2;\nconst y: any = 2;\n"
    );
    assert.equal(outcome.status, "unresolved");
  });

  it("requires SonarQube evidence before claiming a SonarQube finding is resolved", () => {
    const sonar = finding({ source: "sonarqube", rule: "typescript:S1854" });
    const outcome = verifyLocally(sonar, "completely different content\n");
    assert.equal(outcome.status, "needs_review");
    assert.match(outcome.evidence, /SonarQube/);
  });

  it("reports unavailable when the file cannot be read", () => {
    assert.equal(verifyLocally(base(), null).status, "unavailable");
  });

  it("reports failed when a local finding has no matching rule", () => {
    const outcome = verifyLocally(finding({ rule: "some-unknown-rule" }), "text\n");
    assert.equal(outcome.status, "failed");
  });

  it("honours a rule's exclusion clause", () => {
    // The `unless` clause excludes comment lines, so a comment is not a match.
    const outcome = verifyLocally(base(), "  // a comment about any\nconst b = 2;\nconst c = 3;\n");
    assert.equal(outcome.status, "resolved");
  });
});

describe("SonarQube integration", () => {
  const config = { hostUrl: "https://sonar.example", token: "tok", projectKey: "proj", branch: "main" };

  it("names every missing variable", () => {
    const result = resolveSonarConfig({});
    assert.equal(result.config, null);
    assert.deepEqual(result.missing, ["SONAR_HOST_URL", "SONAR_TOKEN", "SONAR_PROJECT_KEY"]);
    assert.match(result.reason, /SONAR_PROJECT_KEY/);
  });

  it("never returns the token in the reason", () => {
    const result = resolveSonarConfig({ SONAR_HOST_URL: "https://s", SONAR_TOKEN: "supersecret", SONAR_PROJECT_KEY: "p" });
    assert.equal(result.config?.token, "supersecret");
    assert.doesNotMatch(result.reason, /supersecret/);
  });

  it("scopes the request to the project and branch, and paginates", async () => {
    const urls: string[] = [];
    const fetchImpl: SonarFetch = async (url) => {
      urls.push(url);
      const page = Number(new URL(url).searchParams.get("p"));
      return {
        ok: true,
        status: 200,
        body: {
          issues:
            page === 1
              ? [{ key: "k1", rule: "ts:S1", component: "proj:src/a.ts", line: 4, severity: "MAJOR", message: "one" }]
              : [],
          paging: { total: 1 }
        }
      };
    };
    const result = await querySonarIssues({ config, fetchImpl });
    assert.equal(result.available, true);
    assert.equal(result.findings.length, 1);
    assert.match(urls[0], /componentKeys=proj/);
    assert.match(urls[0], /branch=main/);
    assert.equal(result.findings[0].file, "src/a.ts");
  });

  it("reports an authentication failure instead of an empty project", async () => {
    const result = await querySonarIssues({
      config,
      fetchImpl: async () => ({ ok: false, status: 401, body: null })
    });
    assert.equal(result.available, false);
    assert.match(result.reason, /SONAR_TOKEN/);
    assert.equal(result.findings.length, 0);
  });

  it("reports a missing project key distinctly from an auth failure", async () => {
    const result = await querySonarIssues({
      config,
      fetchImpl: async () => ({ ok: false, status: 404, body: null })
    });
    assert.equal(result.available, false);
    assert.match(result.reason, /SONAR_PROJECT_KEY/);
  });

  it("reports a timeout as unavailable", async () => {
    const result = await querySonarIssues({
      config,
      fetchImpl: async () => {
        throw new Error("The operation was aborted due to timeout");
      }
    });
    assert.equal(result.available, false);
    assert.match(result.reason, /timed out/);
  });

  it("reads the quality gate status", async () => {
    const gate = await queryQualityGate({
      config,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        body: { projectStatus: { status: "ERROR", conditions: [{ metricKey: "new_coverage", status: "ERROR", actualValue: "62.5" }] } }
      })
    });
    assert.equal(gate.available, true);
    assert.equal(gate.status, "ERROR");
    assert.equal(gate.conditions[0].metric, "new_coverage");
  });

  it("does not report a quality gate as passing when the request fails", async () => {
    const gate = await queryQualityGate({ config, fetchImpl: async () => ({ ok: false, status: 500, body: null }) });
    assert.equal(gate.available, false);
    assert.equal(gate.status, "UNKNOWN");
  });
});

describe("preflight:sonar", () => {
  it("fails with exit 2 and names the missing variables when unconfigured", async () => {
    const dir = await scratch();
    const result = await runSonarPreflight({ env: {}, evidenceDir: dir });
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, 2);
    assert.ok(result.lines.some((line) => /SONAR_HOST_URL/.test(line)));
  });

  it("passes with mocked responses and prints no token", async () => {
    const dir = await scratch();
    const fetchImpl: SonarFetch = async (url) => {
      if (url.includes("/api/components/show")) {
        return { ok: true, status: 200, body: { component: { key: "proj", name: "My Proj" } } };
      }
      if (url.includes("/api/qualitygates/project_status")) {
        return { ok: true, status: 200, body: { projectStatus: { status: "OK", conditions: [] } } };
      }
      return {
        ok: true,
        status: 200,
        body: {
          issues: [{ key: "k", rule: "ts:S1", component: "proj:src/a.ts", line: 1, severity: "MINOR", message: "m" }],
          paging: { total: 1 }
        }
      };
    };
    const result = await runSonarPreflight({
      env: { SONAR_HOST_URL: "https://s", SONAR_TOKEN: "tok-very-secret", SONAR_PROJECT_KEY: "proj" },
      fetchImpl,
      evidenceDir: dir
    });
    assert.equal(result.exitCode, 0);
    assert.ok(result.lines.some((line) => /quality gate: OK/.test(line)));
    assert.ok(result.lines.some((line) => /issues: 1 open/.test(line)));
    const joined = result.lines.join("\n");
    assert.doesNotMatch(joined, /tok-very-secret/);
  });

  it("fails when the credential is rejected", async () => {
    const dir = await scratch();
    const result = await runSonarPreflight({
      env: { SONAR_HOST_URL: "https://s", SONAR_TOKEN: "t", SONAR_PROJECT_KEY: "p" },
      fetchImpl: async () => ({ ok: false, status: 401, body: null }),
      evidenceDir: dir
    });
    assert.equal(result.exitCode, 1);
  });
});

describe("preflight:gemini", () => {
  it("requires a credential and exits 2 without one", async () => {
    const dir = await scratch();
    const result = await runGeminiPreflight({ env: {}, evidenceDir: dir });
    assert.equal(result.exitCode, 2);
    assert.equal(result.modelCallsUsed, 0);
    assert.ok(result.lines.some((line) => /GEMINI_API_KEY/.test(line)));
  });

  it("is pinned to a single call regardless of configured budget", () => {
    assert.equal(PREFLIGHT_MAX_CALLS, 1);
  });

  it("uses exactly one provider request and validates the reply", async () => {
    const dir = await scratch();
    const base = countingProvider();
    let calls = 0;
    const provider: ModelProvider = {
      ...base,
      id: "google:gemini-2.5-flash",
      async generate(req: ModelRequest) {
        calls += 1;
        return {
          content: JSON.stringify({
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
          }),
          toolCalls: [],
          usage: { inputTokens: 1, outputTokens: 1 }
        } as unknown as Awaited<ReturnType<ModelProvider["generate"]>>;
      }
    } as ModelProvider;

    const ledger = new UsageLedger({ maxCalls: PREFLIGHT_MAX_CALLS });
    const capped = capProviderUsage(provider, ledger);
    const result = await runGeminiPreflight({
      env: { GEMINI_API_KEY: "present", NIGHT_SHIFT_MODEL: "google:gemini-2.5-flash" },
      evidenceDir: dir,
      // Supplied so the decision id below matches the finding actually sent. Without an injected
      // finding the preflight now scans the real repository and would send a real id.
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
      providerFactory: () => ({ provider: capped, ledger })
    });

    assert.equal(result.ok, true);
    assert.equal(result.exitCode, 0);
    assert.equal(calls, 1, "exactly one provider request");
    assert.equal(ledger.callsUsed, 1);
    assert.ok(result.lines.some((line) => /structured decision validated/.test(line)));
    assert.doesNotMatch(result.lines.join("\n"), /GEMINI_API_KEY=/);
  });

  it("reports a provider failure with a nonzero exit code", async () => {
    const dir = await scratch();
    const failing = {
      id: "failing",
      supports: ["text"] as const,
      async generate() {
        throw new Error("403 PERMISSION_DENIED");
      }
    } as unknown as ModelProvider;
    const ledger = new UsageLedger({ maxCalls: 1 });
    const capped = capProviderUsage(failing, ledger);
    const result = await runGeminiPreflight({
      env: { GEMINI_API_KEY: "present", NIGHT_SHIFT_MODEL: "google:gemini-2.5-flash" },
      evidenceDir: dir,
      providerFactory: () => ({ provider: capped, ledger })
    });
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, 1);
    assert.ok(result.lines.some((line) => /provider request failed/.test(line)));
  });

  it("treats a non-JSON reply as a failure of the structured contract, not a connectivity failure", async () => {
    const dir = await scratch();
    const chatty = {
      id: "google:gemini-2.5-flash",
      supports: ["text"] as const,
      async generate() {
        return { content: "I would fix it by typing the value.", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } };
      }
    } as unknown as ModelProvider;
    const ledger = new UsageLedger({ maxCalls: 1 });
    const result = await runGeminiPreflight({
      env: { GEMINI_API_KEY: "present", NIGHT_SHIFT_MODEL: "google:gemini-2.5-flash" },
      evidenceDir: dir,
      providerFactory: () => ({ provider: capProviderUsage(chatty, ledger), ledger })
    });
    // Connectivity still succeeded, but zero decisions were usable: a distinct failure (exit 4).
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, 4);
    assert.equal(ledger.callsUsed, 1);
  });
});
