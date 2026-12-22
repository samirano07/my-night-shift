import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { queryProject, queryQualityGate, querySonarIssues, resolveSonarConfig, type SonarFetch } from "../src/night-shift/sonar.js";

// Read-only SonarQube connectivity check. Performs GETs only, prints no credential, exits on its own,
// and never touches the qualifying scheduler. Run it with `npm.cmd run preflight:sonar`.

export interface SonarPreflightOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetchImpl?: SonarFetch;
  readonly evidenceDir?: string;
  readonly now?: () => Date;
}

export interface SonarPreflightResult {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly lines: readonly string[];
  readonly evidencePath: string;
}

export async function runSonarPreflight(options: SonarPreflightOptions = {}): Promise<SonarPreflightResult> {
  const env = options.env ?? process.env;
  const now = options.now ?? (() => new Date());
  const lines: string[] = [];
  const push = (line: string): void => {
    lines.push(line);
  };

  push("SonarQube preflight (read-only)");
  const resolved = resolveSonarConfig(env);
  if (resolved.config === null) {
    push(`FAIL  ${resolved.reason}`);
    push("      Set the variables above in your shell, then re-run. No findings are claimed.");
    return finish(false, 2, lines, options, now);
  }
  const config = resolved.config;
  push(`host        ${config.hostUrl}`);
  push(`project     ${config.projectKey}`);
  push(`branch      ${config.branch ?? "(server default)"}`);
  push(`token       present, ${config.token.length} characters (never printed)`);

  // 1. Project identity: proves the key and token resolve to a real project.
  const project = await queryProject({ config, fetchImpl: options.fetchImpl });
  if (!project.available) {
    push(`FAIL  project lookup: ${project.reason}`);
    return finish(false, 1, lines, options, now);
  }
  push(`PASS  project identity: ${project.key}${project.name.length > 0 ? ` (${project.name})` : ""}`);

  // 2. Issue retrieval with real counts.
  const issues = await querySonarIssues({ config, fetchImpl: options.fetchImpl });
  if (!issues.available) {
    push(`FAIL  issue search: ${issues.reason}`);
    return finish(false, 1, lines, options, now);
  }
  push(`PASS  issues: ${issues.findings.length} open${issues.reason.length > 0 ? ` — ${issues.reason}` : ""}`);
  const bySeverity = new Map<string, number>();
  for (const finding of issues.findings) {
    bySeverity.set(finding.severity, (bySeverity.get(finding.severity) ?? 0) + 1);
  }
  if (bySeverity.size > 0) {
    push(`      by severity: ${[...bySeverity.entries()].map(([key, count]) => `${key}=${count}`).join(", ")}`);
  }
  const sample = issues.findings.slice(0, 3);
  for (const finding of sample) {
    push(`      e.g. ${finding.rule} ${finding.file}:${finding.line}`);
  }

  // 3. Main-branch quality gate.
  const gate = await queryQualityGate({ config, fetchImpl: options.fetchImpl });
  if (!gate.available) {
    push(`FAIL  quality gate: ${gate.reason}`);
    return finish(false, 1, lines, options, now);
  }
  push(`PASS  quality gate: ${gate.status}`);
  for (const condition of gate.conditions.slice(0, 5)) {
    push(
      `      ${condition.metric}=${condition.actual ?? "?"} (${condition.status})${
        condition.threshold !== undefined ? ` threshold ${condition.threshold}` : ""
      }`
    );
  }

  return finish(true, 0, lines, options, now);
}

async function finish(
  ok: boolean,
  exitCode: number,
  lines: readonly string[],
  options: SonarPreflightOptions,
  now: () => Date
): Promise<SonarPreflightResult> {
  const evidenceDir = options.evidenceDir ?? join(process.cwd(), "runs", "preflight-sonar");
  const evidencePath = join(evidenceDir, "sonar-preflight.log");
  try {
    await mkdir(evidenceDir, { recursive: true });
    await writeFile(evidencePath, `${now().toISOString()} ${ok ? "PASS" : "FAIL"}\n${lines.join("\n")}\n`, "utf8");
  } catch {
    // Evidence is best-effort; the exit code is the contract.
  }
  return { ok, exitCode, lines, evidencePath };
}

if (process.argv[1]?.includes("sonar-preflight")) {
  runSonarPreflight()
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
