import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import type { Analysis, VerificationOutcome, WorkQueueItem } from "./crew.js";
import type { Finding } from "./agents.js";
import { ruleById, type DetectionRule } from "./agents.js";

// Decides what one polling cycle actually does. This is where "meaningful work" is defined: findings
// are deduplicated against what was already analyzed, unchanged findings are never re-sent to a
// model, and model-free verification runs every cycle regardless of quota. Nothing here calls a model.

export interface CyclePlan {
  /** Findings never seen before, in priority order. */
  readonly newFindings: readonly Finding[];
  /** Findings whose code changed since the last analysis. */
  readonly changedFindings: readonly Finding[];
  /** Findings already analyzed with an unchanged snippet: no re-analysis needed. */
  readonly unchanged: readonly Finding[];
  /** True when there is genuine new work for the model. */
  readonly needsModel: boolean;
  readonly queued: number;
}

const SEVERITY_ORDER: Record<string, number> = {
  blocker: 0,
  critical: 1,
  major: 2,
  minor: 3,
  info: 4
};

export interface PreviousAnalysis {
  readonly findingId: string;
  readonly snippetHash: string;
  readonly analysis: Analysis;
}

/**
 * Builds the queue for this cycle. A finding is "new" when its id has never been seen, and "changed"
 * when the snippet hash moved (the code on that line was edited).
 */
export function planCycle(
  findings: readonly Finding[],
  previous: readonly PreviousAnalysis[]
): CyclePlan {
  const seen = new Map(previous.map((entry) => [entry.findingId, entry.snippetHash]));
  const newFindings: Finding[] = [];
  const changedFindings: Finding[] = [];
  const unchanged: Finding[] = [];

  for (const finding of findings) {
    const priorHash = seen.get(finding.id);
    if (priorHash === undefined) newFindings.push(finding);
    else if (priorHash !== finding.snippetHash) changedFindings.push(finding);
    else unchanged.push(finding);
  }

  const sortBySeverity = (left: Finding, right: Finding): number =>
    (SEVERITY_ORDER[left.severity] ?? 9) - (SEVERITY_ORDER[right.severity] ?? 9) ||
    left.file.localeCompare(right.file) ||
    left.line - right.line;

  const actionable = [...newFindings, ...changedFindings].sort(sortBySeverity);

  return {
    newFindings: [...newFindings].sort(sortBySeverity),
    changedFindings: [...changedFindings].sort(sortBySeverity),
    unchanged,
    needsModel: actionable.length > 0,
    queued: actionable.length
  };
}

const CATEGORY_RULES: ReadonlyArray<{ test: RegExp; category: Analysis["category"]; risk: Analysis["risk"] }> = [
  { test: /secret|credential|password|token|api[_-]?key/i, category: "security", risk: "high" },
  { test: /catch|throw|error|await|async|\.then/i, category: "correctness", risk: "high" },
  { test: /console\.|disable|@ts-|eslint/i, category: "maintainability", risk: "medium" },
  { test: /todo|fixme|hack|xxx|comment/i, category: "documentation", risk: "low" }
];

const RECOMMENDATIONS: Record<string, string> = {
  "typescript-explicit-any": "Replace the explicit `any` with the concrete type, or `unknown` plus a narrowing guard.",
  "typescript-as-any-cast": "Remove the `as any` cast by fixing the underlying type, or add a validated parser.",
  "non-null-assertion": "Replace the `!` assertion with an explicit null check that throws a descriptive error.",
  "console-log-in-source": "Remove the stray `console.log`, or route it through the project's logger.",
  "todo-or-fixme": "Convert the TODO/FIXME into a tracked issue with an owner, or resolve it.",
  "empty-catch-block": "Log or rethrow the caught error so the failure is not silent.",
  "disabled-test-or-lint": "Re-enable the check and fix the suppressed problem, or document why it is suppressed.",
  "hardcoded-secret-ish-literal": "Treat the literal as compromised if real: rotate it, then load it from configuration or a secret store."
};

/**
 * Deterministic analysis used when the model budget is exhausted or unchanged. It is genuinely
 * useful: it names the risk and the concrete fix for each rule, without pretending a model looked.
 */
export function analyzeLocally(finding: Finding): Analysis {
  const matched = CATEGORY_RULES.find((entry) => entry.test.test(finding.rule) || entry.test.test(finding.message));
  const fallbackRisk: Analysis["risk"] =
    finding.severity === "blocker" || finding.severity === "critical"
      ? "high"
      : finding.severity === "major"
        ? "medium"
        : "low";
  return {
    findingId: finding.id,
    category: matched?.category ?? "maintainability",
    risk: matched?.risk ?? fallbackRisk,
    rationale: `${finding.description} Reported at ${finding.file}:${finding.line} (${finding.rule}).`,
    recommendation: RECOMMENDATIONS[finding.rule] ?? "Review the line and apply the smallest safe change."
  };
}

/**
 * Verifies a finding by re-evaluating its own detection rule against the current file, not by
 * comparing a hash. A changed line proves only that the text changed — the same rule may still fire
 * on the new text, or fire further down the file if the code merely moved.
 *
 * - resolved      the rule no longer matches this file at all
 * - moved         the same rule now matches at another line in the same file
 * - unresolved    the rule still matches the reported line
 * - needs_review  the rule fired for SonarQube, whose own confirmation is required
 * - unavailable   the file could not be read (deleted or outside the workspace)
 * - failed        the finding carried no usable rule to re-evaluate
 */
export function verifyLocally(finding: Finding, currentText: string | null): VerificationOutcome {
  if (currentText === null) {
    return {
      findingId: finding.id,
      status: "unavailable",
      evidence: `Could not read ${finding.file}; the finding cannot be verified without its source.`
    };
  }

  const rule = ruleById(finding.rule);
  if (rule === undefined) {
    // A SonarQube rule has no local re-evaluation, so it needs SonarQube's own evidence.
    if (finding.source === "sonarqube") {
      return {
        findingId: finding.id,
        status: "needs_review",
        evidence: `SonarQube rule ${finding.rule} has no local equivalent; confirming it needs SonarQube evidence for this issue.`
      };
    }
    return {
      findingId: finding.id,
      status: "failed",
      evidence: `No local rule matches ${finding.rule}, so the finding cannot be re-evaluated.`
    };
  }

  const lines = currentText.split(/\r?\n/);
  const atReportedLine = lines[finding.line - 1] ?? "";
  const reportedStillMatches = matchesRule(rule, atReportedLine);
  if (reportedStillMatches) {
    return {
      findingId: finding.id,
      status: "unresolved",
      evidence: `Rule ${finding.rule} still matches ${finding.file}:${finding.line}.`
    };
  }

  const movedTo = lines.findIndex((line) => matchesRule(rule, line));
  if (movedTo !== -1) {
    return {
      findingId: finding.id,
      status: "moved",
      evidence: `Rule ${finding.rule} no longer matches line ${finding.line}, but now matches ${finding.file}:${
        movedTo + 1
      }; the code moved rather than being fixed.`
    };
  }

  return {
    findingId: finding.id,
    status: "resolved",
    evidence: `Rule ${finding.rule} no longer matches anywhere in ${finding.file}.`
  };
}

function matchesRule(rule: DetectionRule, text: string): boolean {
  // Recreate the regex so a stateful `g` flag on a shared pattern cannot leak between lines.
  const pattern = new RegExp(rule.pattern.source, rule.pattern.flags.replace(/g/g, ""));
  if (!pattern.test(text)) return false;
  return rule.unless === undefined || !rule.unless.test(text);
}

// Local copy of the snippet hash so verification does not depend on the scanner's internals.
function hashOf(text: string): string {
  return createHash("sha256").update(text.trim()).digest("hex").slice(0, 16);
}

export interface RepoFingerprint {
  readonly commitSha: string;
  readonly fileCount: number;
  readonly newestMtimeMs: number;
  readonly totalBytes: number;
}

/** Cheap change detection: a new commit or any newer/removed source file changes the fingerprint. */
export async function fingerprintRepo(
  root: string,
  files: readonly string[],
  commitSha: string
): Promise<RepoFingerprint> {
  let newestMtimeMs = 0;
  let totalBytes = 0;
  let fileCount = 0;
  for (const file of files) {
    try {
      const info = await stat(join(root, file));
      fileCount += 1;
      totalBytes += info.size;
      if (info.mtimeMs > newestMtimeMs) newestMtimeMs = info.mtimeMs;
    } catch {
      // A file that vanished is itself a change; leave it out of the counts.
    }
  }
  return { commitSha, fileCount, newestMtimeMs, totalBytes };
}

export function fingerprintChanged(previous: RepoFingerprint | null, next: RepoFingerprint): boolean {
  if (previous === null) return true;
  return (
    previous.commitSha !== next.commitSha ||
    previous.fileCount !== next.fileCount ||
    previous.newestMtimeMs !== next.newestMtimeMs ||
    previous.totalBytes !== next.totalBytes
  );
}

/** Reads a workspace file for verification, refusing paths outside the repository. */
export async function readRepoFile(root: string, relativePath: string): Promise<string | null> {
  const normalised = relativePath.replace(/\\/g, "/");
  if (normalised.startsWith("/") || normalised.includes("..")) return null;
  try {
    return await readFile(join(root, normalised), "utf8");
  } catch {
    return null;
  }
}

export type { WorkQueueItem };
