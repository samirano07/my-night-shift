import { createHash } from "node:crypto";

import type { Finding, Severity } from "./agents.js";
import { redact } from "./config.js";

// SonarQube/SonarCloud client. Read-only: it issues GET requests against the web API and never writes
// to the server. Every failure is reported as a status, never as "no findings", so an unreachable or
// unauthorised server can never look like a clean project.

export const SONAR_ENV = ["SONAR_HOST_URL", "SONAR_TOKEN", "SONAR_PROJECT_KEY"] as const;

export interface SonarConfig {
  readonly hostUrl: string;
  readonly token: string;
  readonly projectKey: string;
  readonly branch?: string;
}

export interface SonarConfigResult {
  readonly config: SonarConfig | null;
  /** Exactly which variables are missing, so the operator knows what to set. */
  readonly missing: readonly string[];
  readonly reason: string;
}

/** Reads SonarQube configuration. Never returns the token in `reason`. */
export function resolveSonarConfig(env: Readonly<Record<string, string | undefined>>): SonarConfigResult {
  const value = (name: string): string | undefined => {
    const raw = env[name];
    if (raw === undefined) return undefined;
    const trimmed = raw.trim();
    return trimmed.length === 0 ? undefined : trimmed;
  };
  const hostUrl = value("SONAR_HOST_URL");
  const token = value("SONAR_TOKEN");
  const projectKey = value("SONAR_PROJECT_KEY");
  const branch = value("SONAR_BRANCH");

  const missing: string[] = [];
  if (hostUrl === undefined) missing.push("SONAR_HOST_URL");
  if (token === undefined) missing.push("SONAR_TOKEN");
  if (projectKey === undefined) missing.push("SONAR_PROJECT_KEY");

  if (missing.length > 0) {
    return {
      config: null,
      missing,
      reason: `SonarQube integration not configured: ${missing.join(", ")} ${
        missing.length === 1 ? "is" : "are"
      } not set. Local repository analysis ran instead; no SonarQube findings are claimed.`
    };
  }
  return {
    config: { hostUrl: hostUrl as string, token: token as string, projectKey: projectKey as string, branch },
    missing: [],
    reason: ""
  };
}

export interface SonarHttpResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly body: unknown;
}

/** Injected in tests; the real one is a plain authenticated GET with a deadline. */
export type SonarFetch = (url: string, token: string, timeoutMs: number) => Promise<SonarHttpResponse>;

export const sonarFetch: SonarFetch = async (url, token, timeoutMs) => {
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs)
  });
  const body = await response.json().catch(() => null);
  return { ok: response.ok, status: response.status, body };
};

export interface SonarIssueQuery {
  readonly config: SonarConfig;
  readonly fetchImpl?: SonarFetch;
  readonly timeoutMs?: number;
  /** Cap on pages fetched, so a huge project cannot stall a cycle. */
  readonly maxPages?: number;
  readonly pageSize?: number;
  /** Called after each page, so a caller can log progress. */
  readonly onPage?: (page: number, fetched: number) => void;
}

export interface SonarQueryResult {
  readonly available: boolean;
  /** Why it is unavailable; empty when available. Never contains the token. */
  readonly reason: string;
  readonly findings: readonly Finding[];
  readonly pages: number;
  readonly total: number;
}

const SEVERITIES: readonly string[] = ["blocker", "critical", "major", "minor", "info"];

function normaliseSeverity(value: unknown): Severity {
  const text = String(value ?? "major").toLowerCase();
  return (SEVERITIES.includes(text) ? text : "major") as Severity;
}

function stripTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === "/") end--;
  return url.slice(0, end);
}

/** Strips the `projectKey:` prefix SonarQube puts on component keys. */
function componentPath(component: string, projectKey: string): string {
  const prefix = `${projectKey}:`;
  if (component.startsWith(prefix)) return component.slice(prefix.length);
  const colon = component.indexOf(":");
  return colon === -1 ? component : component.slice(colon + 1);
}

/**
 * Fetches every open issue for the project, following pagination. SonarQube caps `ps` at 500 and
 * reports `total`, so a partial result is detectable and never silently presented as complete.
 */
export async function querySonarIssues(options: SonarIssueQuery): Promise<SonarQueryResult> {
  const { config } = options;
  const fetchImpl = options.fetchImpl ?? sonarFetch;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const pageSize = Math.min(options.pageSize ?? 100, 500);
  const maxPages = options.maxPages ?? 20;
  const base = stripTrailingSlashes(config.hostUrl);
  const branchParam = config.branch ? `&branch=${encodeURIComponent(config.branch)}` : "";

  const findings: Finding[] = [];
  let page = 1;
  let total = 0;

  for (; page <= maxPages; page += 1) {
    const url =
      `${base}/api/issues/search?resolved=false&types=CODE_SMELL,BUG,VULNERABILITY` +
      `&componentKeys=${encodeURIComponent(config.projectKey)}&ps=${pageSize}&p=${page}${branchParam}`;

    let response: SonarHttpResponse;
    try {
      response = await fetchImpl(url, config.token, timeoutMs);
    } catch (error) {
      const message = (error as Error).message;
      const timedOut = /abort|timeout/i.test(message);
      return {
        available: false,
        reason: timedOut
          ? `SonarQube request timed out after ${timeoutMs} ms; findings are unavailable for this cycle.`
          : `SonarQube request failed: ${redact(message)}. Findings are unavailable for this cycle.`,
        findings: [],
        pages: page - 1,
        total: 0
      };
    }

    if (response.status === 401 || response.status === 403) {
      return {
        available: false,
        reason: `SonarQube rejected the credential (HTTP ${response.status}). Check SONAR_TOKEN; no findings are claimed.`,
        findings: [],
        pages: page - 1,
        total: 0
      };
    }
    if (response.status === 404) {
      return {
        available: false,
        reason: `SonarQube project "${config.projectKey}" was not found (HTTP 404). Check SONAR_PROJECT_KEY.`,
        findings: [],
        pages: page - 1,
        total: 0
      };
    }
    if (!response.ok) {
      return {
        available: false,
        reason: `SonarQube answered HTTP ${response.status}; findings are unavailable for this cycle.`,
        findings: [],
        pages: page - 1,
        total: 0
      };
    }

    const body = response.body as { issues?: unknown[]; total?: number; paging?: { total?: number } } | null;
    const issues = Array.isArray(body?.issues) ? body.issues : [];
    total = Number(body?.paging?.total ?? body?.total ?? issues.length) || issues.length;

    for (const raw of issues) {
      const issue = raw as Record<string, unknown>;
      const file = componentPath(String(issue.component ?? ""), config.projectKey);
      const rule = String(issue.rule ?? "sonar-unknown");
      const message = redact(String(issue.message ?? "")).slice(0, 400);
      const line = Number(issue.line ?? 0) || 0;
      findings.push({
        id: createHash("sha256")
          .update(`sonarqube\u0000${rule}\u0000${file}\u0000${String(issue.key ?? "")}`)
          .digest("hex")
          .slice(0, 16),
        source: "sonarqube",
        rule,
        file,
        line,
        severity: normaliseSeverity(issue.severity),
        message,
        // SonarQube has its own fingerprint; local re-evaluation is not possible for these rules.
        snippetHash: createHash("sha256").update(`${rule}\u0000${message}`).digest("hex").slice(0, 16),
        description: "Reported by SonarQube; the local scan does not re-derive it."
      });
    }

    options.onPage?.(page, findings.length);
    if (issues.length === 0 || findings.length >= total) break;
  }

  const truncated = findings.length < total;
  return {
    available: true,
    reason: truncated
      ? `SonarQube returned ${findings.length} of ${total} issues within the page limit.`
      : "",
    findings,
    pages: Math.min(page, maxPages),
    total
  };
}

export interface QualityGateResult {
  readonly available: boolean;
  readonly status: string;
  readonly reason: string;
  readonly conditions: readonly { metric: string; status: string; actual?: string; threshold?: string }[];
}

/** Reads the project's quality gate status. Reports unavailable honestly rather than assuming PASS. */
export async function queryQualityGate(options: {
  readonly config: SonarConfig;
  readonly fetchImpl?: SonarFetch;
  readonly timeoutMs?: number;
}): Promise<QualityGateResult> {
  const { config } = options;
  const fetchImpl = options.fetchImpl ?? sonarFetch;
  const base = stripTrailingSlashes(config.hostUrl);
  const branchParam = config.branch ? `&branch=${encodeURIComponent(config.branch)}` : "";
  const url = `${base}/api/qualitygates/project_status?projectKey=${encodeURIComponent(config.projectKey)}${branchParam}`;

  try {
    const response = await fetchImpl(url, config.token, options.timeoutMs ?? 15_000);
    if (!response.ok) {
      return {
        available: false,
        status: "UNKNOWN",
        reason: `quality gate request answered HTTP ${response.status}`,
        conditions: []
      };
    }
    const body = response.body as {
      projectStatus?: { status?: string; conditions?: Array<Record<string, unknown>> };
    } | null;
    const status = String(body?.projectStatus?.status ?? "UNKNOWN");
    const conditions = Array.isArray(body?.projectStatus?.conditions)
      ? body!.projectStatus!.conditions!.map((condition) => ({
          metric: String(condition.metricKey ?? "unknown"),
          status: String(condition.status ?? "UNKNOWN"),
          ...(condition.actualValue !== undefined ? { actual: String(condition.actualValue) } : {}),
          ...(condition.errorThreshold !== undefined ? { threshold: String(condition.errorThreshold) } : {})
        }))
      : [];
    return { available: true, status, reason: "", conditions };
  } catch (error) {
    return {
      available: false,
      status: "UNKNOWN",
      reason: `quality gate request failed: ${redact((error as Error).message)}`,
      conditions: []
    };
  }
}

/** The project identity, used by the preflight to prove the key and token match a real project. */
export async function queryProject(options: {
  readonly config: SonarConfig;
  readonly fetchImpl?: SonarFetch;
  readonly timeoutMs?: number;
}): Promise<{ available: boolean; key: string; name: string; reason: string }> {
  const { config } = options;
  const fetchImpl = options.fetchImpl ?? sonarFetch;
  const base = stripTrailingSlashes(config.hostUrl);
  const url = `${base}/api/components/show?component=${encodeURIComponent(config.projectKey)}`;
  try {
    const response = await fetchImpl(url, config.token, options.timeoutMs ?? 10_000);
    if (!response.ok) {
      return {
        available: false,
        key: config.projectKey,
        name: "",
        reason: `project lookup answered HTTP ${response.status}`
      };
    }
    const body = response.body as { component?: { key?: string; name?: string } } | null;
    return {
      available: true,
      key: String(body?.component?.key ?? config.projectKey),
      name: String(body?.component?.name ?? ""),
      reason: ""
    };
  } catch (error) {
    return {
      available: false,
      key: config.projectKey,
      name: "",
      reason: `project lookup failed: ${redact((error as Error).message)}`
    };
  }
}
