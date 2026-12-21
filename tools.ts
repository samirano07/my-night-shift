import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { extname, join, relative } from "node:path";
import { jsonObjectSchema, tool, type JsonObject } from "@future-agi/omega-core";

// Real implementations for the three capabilities `omega.agent.json` declares. Each runs locally,
// makes no network call and performs no external side effect: `create_ticket` produces a draft that is
// never submitted, so the guardrail that gates external actions stays with the caller.

const provenance = { kind: "local", source: "my-night-shift/tools.ts" } as const;

const evidence = {
  required: true,
  kinds: ["argument_keys", "content_preview"],
  maxPreviewChars: 1200
} as const;

const DOC_EXTENSIONS = new Set([".md", ".mdx", ".txt"]);
const SKIP_DIRS = new Set(["node_modules", "dist", "coverage"]);

function stableId(prefix: string, payload: string): string {
  return `${prefix}_${createHash("sha256").update(payload).digest("hex").slice(0, 16)}`;
}

function text(input: JsonObject, key: string): string {
  const value = input[key];
  return typeof value === "string" ? value.trim() : "";
}

function clamp(value: number, low: number, high: number): number {
  if (!Number.isFinite(value)) return low;
  return Math.min(high, Math.max(low, Math.trunc(value)));
}

/** Walks `root` for documentation files, skipping dependencies, build output and hidden directories. */
async function collectDocFiles(root: string, budget = 400): Promise<string[]> {
  const files: string[] = [];
  const queue = [root];
  while (queue.length > 0 && files.length < budget) {
    const dir = queue.shift() as string;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (files.length >= budget) break;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
        queue.push(full);
      } else if (DOC_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
        files.push(full);
      }
    }
  }
  return files;
}

function countOccurrences(haystack: string, term: string): number {
  if (term.length === 0) return 0;
  let count = 0;
  let index = haystack.indexOf(term);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(term, index + term.length);
  }
  return count;
}

/** A short single-line window around the first matching term, so a hit is readable evidence. */
function excerptFor(source: string, terms: readonly string[], radius = 90): string {
  const lower = source.toLowerCase();
  const starts = terms.map((term) => lower.indexOf(term)).filter((index) => index >= 0);
  const first = starts.length > 0 ? Math.min(...starts) : 0;
  const start = Math.max(0, first - radius);
  const end = Math.min(source.length, first + radius);
  const snippet = source.slice(start, end).replace(/\s+/g, " ").trim();
  return `${start > 0 ? "…" : ""}${snippet}${end < source.length ? "…" : ""}`;
}

export const agentTools = [
  tool({
    name: "approval_request",
    description:
      "Record a reviewable approval request for a high-risk action. Makes no external change: it returns the request a human must review before that action runs.",
    inputSchema: jsonObjectSchema({ action: "string", reason: "string" }, { required: ["action"] }),
    annotations: {
      title: "Approval Request",
      readOnly: true,
      destructive: false,
      idempotent: true,
      risk: "low",
      approval: {
        mode: "never",
        reason:
          "Writes no external state. The high-risk action this request describes is what a reviewer approves, so gating the request itself would only loop."
      },
      evidence,
      provenance
    },
    async execute(input, context) {
      const action = text(input, "action");
      if (action.length === 0) throw new Error("approval_request needs a non-empty `action`.");
      const reason = text(input, "reason");
      const request = {
        id: stableId("apr", `${action}\n${reason}`),
        action,
        reason: reason.length > 0 ? reason : "no reason supplied",
        requestedAt: new Date().toISOString(),
        status: "pending_review"
      };
      await context.learn({
        kind: "tool_success",
        content: `Recorded approval request ${request.id} for review of: ${action}`,
        confidence: 0.9,
        source: "approval_request",
        tags: ["approval", "review"]
      });
      return { request, requiresHumanReview: true };
    }
  }),
  tool({
    name: "search_docs",
    description:
      "Search the reviewed documentation in this workspace (Markdown and plain-text files) and return the best matching excerpts.",
    inputSchema: jsonObjectSchema({ query: "string", limit: "integer" }, { required: ["query"] }),
    annotations: {
      title: "Search Docs",
      readOnly: true,
      destructive: false,
      idempotent: true,
      risk: "low",
      approval: { mode: "never", reason: "Read-only search over local documentation." },
      evidence,
      provenance
    },
    async execute(input) {
      const query = text(input, "query");
      if (query.length === 0) throw new Error("search_docs needs a non-empty `query`.");
      const terms = [...new Set(query.toLowerCase().split(/\s+/).filter((term) => term.length > 0))];
      const limit = clamp(Number(input.limit ?? 5), 1, 20);
      const root = process.cwd();
      const files = await collectDocFiles(root);
      const hits: { score: number; path: string; excerpt: string }[] = [];
      for (const file of files) {
        let body: string;
        try {
          body = await readFile(file, "utf8");
        } catch {
          continue;
        }
        const haystack = body.toLowerCase();
        let score = 0;
        for (const term of terms) score += countOccurrences(haystack, term);
        if (score === 0) continue;
        hits.push({
          score,
          path: relative(root, file).replace(/\\/g, "/"),
          excerpt: excerptFor(body, terms)
        });
      }
      hits.sort((left, right) => right.score - left.score || left.path.localeCompare(right.path));
      return {
        query,
        searchedFiles: files.length,
        matches: hits.slice(0, limit)
      };
    }
  }),
  tool({
    name: "create_ticket",
    description:
      "Draft a support ticket from a summary. Returns a draft only: nothing is submitted to an external tracker.",
    inputSchema: jsonObjectSchema(
      {
        summary: "string",
        details: "string",
        priority: { type: "string", enum: ["low", "normal", "high"] }
      },
      { required: ["summary"] }
    ),
    annotations: {
      title: "Create Ticket",
      readOnly: true,
      destructive: false,
      idempotent: true,
      risk: "low",
      approval: {
        mode: "never",
        reason:
          "Produces a local draft and submits nothing. Filing it in a real tracker is an external action a caller must approve separately."
      },
      evidence,
      provenance
    },
    async execute(input) {
      const summary = text(input, "summary");
      if (summary.length === 0) throw new Error("create_ticket needs a non-empty `summary`.");
      const details = text(input, "details");
      const requested = text(input, "priority");
      const priority = ["low", "normal", "high"].includes(requested) ? requested : "normal";
      const ticket = {
        id: stableId("tkt", `${summary}\n${details}`),
        summary,
        details: details.length > 0 ? details : "no details supplied",
        priority,
        status: "draft"
      };
      return {
        ticket,
        submitted: false,
        note: "Draft only. Submitting to an external tracker is a separate, approval-gated action."
      };
    }
  })
];
