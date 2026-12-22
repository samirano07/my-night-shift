import type { Analysis } from "./crew.js";
import type { Finding } from "./agents.js";
import { redact } from "./config.js";

// Turns a model response into a decision the workflow actually uses — but only after validating it
// against the findings it claims to describe. A response that names a finding we did not send, omits a
// field, or invents an enum value is rejected outright: the workflow then falls back to deterministic
// analysis rather than trusting text it cannot verify.

export type Priority = "p0" | "p1" | "p2" | "p3";
export type Risk = "high" | "medium" | "low";

export interface ModelDecision {
  readonly findingId: string;
  readonly priority: Priority;
  readonly risk: Risk;
  readonly recommendedAction: string;
  readonly rationale: string;
  readonly requiresHumanReview: boolean;
}

export interface ValidatedDecisions {
  readonly decisions: readonly ModelDecision[];
  /** Rejections, each naming the reason; recorded in the log so a bad model turn is visible. */
  readonly rejected: readonly { readonly index: number; readonly reason: string }[];
  /** Findings that had no decision, and so keep their deterministic analysis. */
  readonly uncovered: readonly string[];
}

/**
 * The JSON Schema handed to the agent as its `output` contract. Omega passes this to the vendor as a
 * native `response_format` on the Chat Completions route (which `google:` uses) and validates the reply
 * against it, so the model is constrained to this shape rather than merely asked for it.
 */
export const DECISION_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    decisions: {
      type: "array",
      items: {
        type: "object",
        properties: {
          findingId: { type: "string" },
          priority: { type: "string", enum: ["p0", "p1", "p2", "p3"] },
          risk: { type: "string", enum: ["high", "medium", "low"] },
          recommendedAction: { type: "string" },
          rationale: { type: "string" },
          requiresHumanReview: { type: "boolean" }
        },
        required: [
          "findingId",
          "priority",
          "risk",
          "recommendedAction",
          "rationale",
          "requiresHumanReview"
        ],
        additionalProperties: false
      }
    }
  },
  required: ["decisions"],
  additionalProperties: false
} as const;

const PRIORITIES: readonly Priority[] = ["p0", "p1", "p2", "p3"];
const RISKS: readonly Risk[] = ["high", "medium", "low"];
const MAX_ACTION_CHARS = 500;
const MAX_RATIONALE_CHARS = 800;
/** Findings sent per model call. Bounded so one call cannot be wasted on an oversized prompt. */
export const MAX_FINDINGS_PER_CALL = 8;

/**
 * Extracts the answer text from a run result.
 *
 * Omega keeps reasoning apart from the answer: `RunOutput.reasoning` holds the final turn's reasoning
 * blocks, and `RunOutput.content` holds the answer (a string, or content parts). Parsing reasoning would
 * read the model's thinking instead of its decision, so only text parts of `content` are used here.
 */
export function extractAnswerText(output: {
  readonly content?: string | readonly unknown[];
}): string {
  const content = output.content;
  if (content === undefined) return "";
  if (typeof content === "string") return content.trim();
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      const candidate = part as { type?: string; text?: unknown } | null;
      if (candidate !== null && candidate.type !== undefined && candidate.type !== "text") return "";
      return typeof candidate?.text === "string" ? candidate.text : "";
    })
    .join("")
    .trim();
}

export class PlanningResponseError extends Error {
  readonly code = "PLANNING_RESPONSE_INVALID";
  constructor(message: string) {
    super(message);
    this.name = "PlanningResponseError";
  }
}

/**
 * Redacts credential-shaped content from a finding before it is sent to any model, and truncates the
 * snippet. A scanner finding can quote a secret; the model must never receive it.
 */
export function sanitiseFinding(finding: Finding): Finding {
  return {
    ...finding,
    message: redact(finding.message).slice(0, 400),
    description: redact(finding.description).slice(0, 400),
    file: redact(finding.file).slice(0, 300)
  };
}

/**
 * The response contract, stated once and reused by the prompt, the agent's output schema and the
 * validator, so the three can never drift apart.
 */
export const DECISION_SCHEMA_HINT =
  '{"decisions":[{"findingId":string,"priority":"p0"|"p1"|"p2"|"p3","risk":"high"|"medium"|"low",' +
  '"recommendedAction":string,"rationale":string,"requiresHumanReview":boolean}]}';

/**
 * The instructions the planning agent runs under. They forbid the shapes a chat model falls back to
 * by default (prose, Markdown, code fences) because this output is parsed, not read.
 */
export const PLANNING_JSON_CONTRACT = [
  "Respond with exactly one JSON object and nothing else.",
  `The object must match this shape precisely: ${DECISION_SCHEMA_HINT}`,
  "Rules you must follow:",
  "- Do not use Markdown. Do not wrap the JSON in code fences.",
  "- Do not write any explanation, preamble, summary or closing remark outside the JSON.",
  "- Use only the findingId values you were given. Never invent, guess or reword a finding id.",
  "- Do not add fields that are not in the shape above.",
  "- priority must be one of p0, p1, p2, p3. risk must be one of high, medium, low.",
  "- requiresHumanReview must be the JSON literal true or false, not a string.",
  "- Return one decision per finding. If you cannot decide, use priority p3, risk low and a conservative action."
].join("\n");

/** The exact JSON payload handed to the planning agent. Deterministic, so it is reproducible. */
export function buildPlanningPrompt(findings: readonly Finding[], stage = "planning"): string {
  const payload = {
    stage,
    task: `For each finding, decide priority, risk, a concrete recommended action, a short rationale, and whether a human must review it. ${PLANNING_JSON_CONTRACT}`,
    findings: findings.slice(0, MAX_FINDINGS_PER_CALL).map((finding) => ({
      findingId: finding.id,
      rule: finding.rule,
      file: finding.file,
      line: finding.line,
      severity: finding.severity,
      source: finding.source,
      excerpt: redact(finding.message).slice(0, 300)
    }))
  };
  return JSON.stringify(payload);
}

/**
 * Extracts the JSON object from a reply that may wrap it in a code fence or in prose.
 *
 * Two strategies, in order: the first fenced block, then a balanced-brace scan from the first `{`.
 * The scan is needed because `lastIndexOf("}")` breaks on trailing prose ("...done. Hope that helps!")
 * and a greedy slice would swallow any brace that follows the object.
 */
function extractJson(content: string): unknown {
  const trimmed = content.trim();
  if (trimmed.length === 0) throw new PlanningResponseError("the response was empty");

  const opening = content.indexOf("```");
  const candidates: string[] = [];
  if (opening >= 0) {
    const start = opening + 3;
    const end = content.indexOf("```", start);
    if (end >= 0) {
      candidates.push(content.slice(start, end).replace(/^json/i, "").trimStart());
    }
  }
  candidates.push(content);

  for (const candidate of candidates) {
    const start = candidate.indexOf("{");
    if (start === -1) continue;
    for (const slice of balancedObjects(candidate, start)) {
      try {
        return JSON.parse(slice);
      } catch {
        // Keep trying: a later slice may be the complete object.
      }
    }
  }
  throw new PlanningResponseError("the response contained no JSON object");
}

/** Every balanced `{...}` substring that begins at or after `start`, outermost first. */
function balancedObjects(text: string, start: number): string[] {
  const found: string[] = [];
  let from = start;
  while (from !== -1) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = from; index < text.length; index += 1) {
      const char = text[index];
      if (inString) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') inString = true;
      else if (char === "{") depth += 1;
      else if (char === "}") {
        depth -= 1;
        if (depth === 0) {
          found.push(text.slice(from, index + 1));
          break;
        }
      }
    }
    from = text.indexOf("{", from + 1);
  }
  return found;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedText(value: unknown, field: string, max: number): string {
  if (typeof value !== "string") throw new PlanningResponseError(`${field} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length === 0) throw new PlanningResponseError(`${field} must not be empty`);
  return trimmed.slice(0, max);
}

/**
 * Validates a model response against the findings that were actually sent. Anything that cannot be
 * matched to a sent finding is rejected, never silently trusted.
 */
export function validateDecisions(
  content: string,
  sentFindings: readonly Finding[]
): ValidatedDecisions {
  const parsed = extractJson(content);
  if (!isRecord(parsed)) throw new PlanningResponseError("the response was not a JSON object");
  const raw = parsed.decisions;
  if (!Array.isArray(raw)) throw new PlanningResponseError("the response had no `decisions` array");

  const known = new Set(sentFindings.map((finding) => finding.id));
  const decisions: ModelDecision[] = [];
  const rejected: { index: number; reason: string }[] = [];
  const seen = new Set<string>();

  raw.forEach((entry, index) => {
    if (!isRecord(entry)) {
      rejected.push({ index, reason: "entry was not an object" });
      return;
    }
    const findingId = typeof entry.findingId === "string" ? entry.findingId.trim() : "";
    if (findingId.length === 0) {
      rejected.push({ index, reason: "missing findingId" });
      return;
    }
    if (!known.has(findingId)) {
      // The model invented a finding, or answered about a finding that was not sent.
      rejected.push({ index, reason: `unknown findingId ${findingId}` });
      return;
    }
    if (seen.has(findingId)) {
      rejected.push({ index, reason: `duplicate decision for ${findingId}` });
      return;
    }
    const priority = typeof entry.priority === "string" ? entry.priority.trim().toLowerCase() : "";
    if (!(PRIORITIES as readonly string[]).includes(priority)) {
      rejected.push({ index, reason: `invalid priority ${String(entry.priority)}` });
      return;
    }
    const risk = typeof entry.risk === "string" ? entry.risk.trim().toLowerCase() : "";
    if (!(RISKS as readonly string[]).includes(risk)) {
      rejected.push({ index, reason: `invalid risk ${String(entry.risk)}` });
      return;
    }
    if (typeof entry.requiresHumanReview !== "boolean") {
      rejected.push({ index, reason: "requiresHumanReview must be a boolean" });
      return;
    }
    try {
      const recommendedAction = redact(boundedText(entry.recommendedAction, "recommendedAction", MAX_ACTION_CHARS));
      const rationale = redact(boundedText(entry.rationale, "rationale", MAX_RATIONALE_CHARS));
      seen.add(findingId);
      decisions.push({
        findingId,
        priority: priority as Priority,
        risk: risk as Risk,
        recommendedAction,
        rationale,
        requiresHumanReview: entry.requiresHumanReview
      });
    } catch (error) {
      rejected.push({ index, reason: (error as Error).message });
    }
  });

  const uncovered = sentFindings.filter((finding) => !seen.has(finding.id)).map((finding) => finding.id);
  return { decisions, rejected, uncovered };
}

const PRIORITY_ORDER: Record<Priority, number> = { p0: 0, p1: 1, p2: 2, p3: 3 };

/** A model decision folded into the workflow's analysis type, so cycles can use it directly. */
export function decisionToAnalysis(decision: ModelDecision, finding: Finding): Analysis {
  return {
    findingId: decision.findingId,
    category: categoriseFromRule(finding.rule),
    risk: decision.risk,
    rationale: decision.rationale,
    recommendation: decision.recommendedAction,
    priority: decision.priority,
    requiresHumanReview: decision.requiresHumanReview,
    source: "model"
  };
}

function categoriseFromRule(rule: string): Analysis["category"] {
  if (/secret|credential|password|token|api[_-]?key/i.test(rule)) return "security";
  if (/catch|throw|error|await|async/i.test(rule)) return "correctness";
  if (/todo|fixme|hack|xxx|comment/i.test(rule)) return "documentation";
  return "maintainability";
}

/** Orders decisions so the highest priority is handled first, with ties broken by the finding. */
export function orderDecisions(decisions: readonly ModelDecision[]): readonly ModelDecision[] {
  return [...decisions].sort(
    (left, right) =>
      PRIORITY_ORDER[left.priority] - PRIORITY_ORDER[right.priority] ||
      left.findingId.localeCompare(right.findingId)
  );
}

/** True when the model raised something a human must confirm. */
export function requiresReview(analysis: Analysis): boolean {
  return analysis.requiresHumanReview === true || analysis.risk === "high";
}
