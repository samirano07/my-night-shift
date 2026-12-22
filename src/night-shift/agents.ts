import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { extname, join, relative } from "node:path";
import { execFile } from "node:child_process";

import {
  SONAR_ENV,
  querySonarIssues,
  resolveSonarConfig,
  type SonarConfig,
  type SonarFetch
} from "./sonar.js";

// Agent 1 input: a deterministic, model-free triage of the real repository plus an honest SonarQube
// status. Everything here is local analysis; no model call is made and nothing is invented. A finding
// is only reported when a concrete pattern matched a concrete line in a concrete file.

export type FindingSource = "local-scan" | "sonarqube";

export type Severity = "blocker" | "critical" | "major" | "minor" | "info";

export interface Finding {
  /** Stable identity: stable across runs while the file and rule stay the same. */
  readonly id: string;
  readonly source: FindingSource;
  readonly rule: string;
  readonly file: string;
  readonly line: number;
  readonly severity: Severity;
  readonly message: string;
  /** Hash of the matched line, so a change to the code is detected as new work. */
  readonly snippetHash: string;
  readonly description: string;
}

export interface ScanStats {
  readonly filesScanned: number;
  readonly filesSkipped: number;
  readonly findings: number;
}

export interface SonarStatus {
  readonly available: boolean;
  /** Why it is unavailable, naming the exact missing configuration. Empty when available. */
  readonly reason: string;
  /** The env vars that must be set to enable it. */
  readonly requiredEnv: readonly string[];
  readonly findings: readonly Finding[];
}

export interface TriageResult {
  readonly scannedAt: string;
  readonly commitSha: string;
  readonly branch: string;
  readonly findings: readonly Finding[];
  readonly stats: ScanStats;
  readonly sonar: SonarStatus;
}

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs", ".py", ".cs", ".java", ".go", ".rb"]);
const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".git",
  ".omega",
  ".smoke",
  ".tirion",
  ".night-shift",
  "runs",
  "tests",
  "test"
]);

/** Each rule matches one line; the finding carries the line and a hash of it. */
export interface DetectionRule {
  readonly rule: string;
  readonly severity: Severity;
  readonly description: string;
  readonly pattern: RegExp;
  /** Skip a match whose line also matches this, to avoid flagging the same thing twice. */
  readonly unless?: RegExp;
}

const RULES: readonly DetectionRule[] = [
  {
    rule: "typescript-explicit-any",
    severity: "major",
    description: "An explicit `any` erases type checking at this call site.",
    pattern: /:\s*any\b/,
    unless: /^\s*(\/\/|\*)/ // a comment mentioning `any` is not a type
  },
  {
    rule: "typescript-as-any-cast",
    severity: "major",
    description: "A cast to `any` disables the type system for the expression.",
    pattern: /\bas\s+any\b/,
    unless: /^\s*(\/\/|\*)/
  },
  {
    rule: "non-null-assertion",
    severity: "minor",
    description: "A `!` non-null assertion is unchecked at runtime; prefer an explicit guard.",
    pattern: /\w!\.(?!\s*$)/,
    unless: /(?:^\s*(?:\/\/|\*))|!=/
  },
  {
    rule: "console-log-in-source",
    severity: "minor",
    description: "A stray `console.log` in library code is usually leftover debugging.",
    pattern: /\bconsole\.log\(/
  },
  {
    rule: "todo-or-fixme",
    severity: "info",
    description: "An acknowledged TODO/FIXME marks deferred maintenance.",
    pattern: /\b(TODO|FIXME|HACK|XXX)\b/
  },
  {
    rule: "empty-catch-block",
    severity: "major",
    description: "An empty catch block swallows the error silently.",
    pattern: /catch\s*(?:\([^)]*\)\s*)?\{\s*\}/
  },
  {
    rule: "disabled-test-or-lint",
    severity: "major",
    description: "A disabled lint or test directive hides a check that would otherwise run.",
    pattern: /eslint-disable|@ts-ignore|@ts-nocheck|\.skip\(/
  },
  {
    rule: "hardcoded-secret-ish-literal",
    severity: "blocker",
    description: "A string literal that looks like a credential; verify and move it to configuration.",
    pattern: /(api[_-]?key|secret|password|token)\s*[:=]\s*["'][A-Za-z0-9_\-]{12,}["']/i
  }
];

/** Every local detection rule, exported so verification can re-evaluate the same rule later. */
export const DETECTION_RULES: readonly DetectionRule[] = RULES;

/** Looks a rule up by its stable id, or undefined when only SonarQube knows it. */
export function ruleById(id: string): DetectionRule | undefined {
  return RULES.find((rule) => rule.rule === id);
}

function stableId(source: FindingSource, rule: string, file: string, lineText: string): string {
  const snippetHash = createHash("sha256").update(lineText.trim()).digest("hex").slice(0, 16);
  const id = createHash("sha256").update(`${source}\u0000${rule}\u0000${file}`).digest("hex").slice(0, 16);
  return `${id}-${snippetHash.slice(0, 8)}`;
}

function snippetHashOf(lineText: string): string {
  return createHash("sha256").update(lineText.trim()).digest("hex").slice(0, 16);
}

async function collectSourceFiles(root: string, budget = 500): Promise<{ files: string[]; skipped: number }> {
  const files: string[] = [];
  let skipped = 0;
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
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) {
          skipped += 1;
          continue;
        }
        queue.push(full);
      } else if (SOURCE_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
        if (entry.name.endsWith(".test.ts") || entry.name.endsWith(".d.ts")) {
          skipped += 1;
          continue;
        }
        files.push(full);
      }
    }
  }
  return { files, skipped };
}

function run(file: string, args: readonly string[], cwd: string): Promise<{ ok: boolean; stdout: string }> {
  return new Promise((resolve) => {
    execFile(
      file,
      args as string[],
      { cwd, timeout: 10_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => resolve({ ok: error === null, stdout: typeof stdout === "string" ? stdout : "" })
    );
  });
}

export interface TriageOptions {
  readonly repoRoot: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly now?: () => Date;
  /** Injected so tests never touch the network. Signature matches the SonarQube client. */
  readonly sonarFetch?: SonarFetch;
  /** Overrides the SonarQube branch filter; defaults to the current git branch. */
  readonly sonarBranch?: string;
}

const SONAR_REQUIRED_ENV = SONAR_ENV;

/**
 * Retrieves real SonarQube findings through the completed client. Delegated rather than reimplemented
 * so pagination, timeouts, auth errors and project scoping live in one place.
 */
async function querySonar(
  options: TriageOptions,
  env: Readonly<Record<string, string | undefined>>,
  branch: string
): Promise<SonarStatus> {
  const resolved = resolveSonarConfig(env);
  if (resolved.config === null) {
    return {
      available: false,
      reason: resolved.reason,
      requiredEnv: SONAR_REQUIRED_ENV,
      findings: []
    };
  }
  const config: SonarConfig = {
    ...resolved.config,
    branch: options.sonarBranch ?? (config_branch(env) ?? (branch.length > 0 ? branch : undefined))
  };
  const result = await querySonarIssues({ config, fetchImpl: options.sonarFetch });
  return {
    available: result.available,
    reason: result.reason,
    requiredEnv: result.available ? [] : SONAR_REQUIRED_ENV,
    findings: result.available ? result.findings : []
  };
}

/** Optional explicit branch override; otherwise the repository's own branch is used. */
function config_branch(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const value = env.SONAR_BRANCH?.trim();
  return value !== undefined && value.length > 0 ? value : undefined;
}

/** The full triage: local rules over the real repo, plus SonarQube when it is configured. */
export async function triageRepository(options: TriageOptions): Promise<TriageResult> {
  const env = options.env ?? process.env;
  const now = options.now ?? (() => new Date());
  const root = options.repoRoot;

  const [head, branch] = await Promise.all([
    run("git", ["rev-parse", "HEAD"], root),
    run("git", ["rev-parse", "--abbrev-ref", "HEAD"], root)
  ]);

  const { files, skipped } = await collectSourceFiles(root);
  const findings: Finding[] = [];
  const branchName = branch.ok ? branch.stdout.trim() : "";

  for (const file of files) {
    let body: string;
    try {
      body = await readFile(file, "utf8");
    } catch {
      continue;
    }
    const relPath = relative(root, file).replace(/\\/g, "/");
    const lines = body.split(/\r?\n/);
    for (const rule of RULES) {
      for (let index = 0; index < lines.length; index += 1) {
        const text = lines[index];
        if (!rule.pattern.test(text)) continue;
        if (rule.unless?.test(text)) continue;
        findings.push({
          id: stableId("local-scan", rule.rule, relPath, text),
          source: "local-scan",
          rule: rule.rule,
          file: relPath,
          line: index + 1,
          severity: rule.severity,
          message: text.trim().slice(0, 200),
          snippetHash: snippetHashOf(text),
          description: rule.description
        });
      }
    }
  }

  const sonar = await querySonar(options, env, branchName);
  const all = [...findings, ...sonar.findings];

  return {
    scannedAt: now().toISOString(),
    commitSha: head.ok ? head.stdout.trim() : "",
    branch: branch.ok ? branch.stdout.trim() : "",
    findings: all,
    stats: { filesScanned: files.length, filesSkipped: skipped, findings: all.length },
    sonar
  };
}
