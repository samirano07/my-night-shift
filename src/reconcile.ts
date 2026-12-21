import { execFile } from "node:child_process";

// Reconciles what a checkpoint recorded about the repository against what the repository now says.
// Git is the source of truth for local state; GitHub is consulted only to report whether it could be
// reached, never to make a decision that git alone cannot justify.

export interface GitSnapshot {
  /** HEAD commit, or "" in a repository with no commits. */
  readonly head: string;
  /** Current branch, or "" when HEAD is detached. */
  readonly branch: string;
  /** Tracked files with uncommitted modifications, staged or not. */
  readonly modifiedFiles: readonly string[];
  /** Untracked, non-ignored files. */
  readonly untrackedFiles: readonly string[];
  /** Configured upstream such as `origin/main`, or "" when none is set. */
  readonly upstream: string;
}

export interface GithubSnapshot {
  readonly available: boolean;
  readonly reason: string;
}

export type Severity = "info" | "warning" | "blocking";

export interface Divergence {
  readonly kind:
    | "head_moved"
    | "branch_changed"
    | "upstream_changed"
    | "worktree_dirty"
    | "github_unavailable";
  readonly severity: Severity;
  readonly detail: string;
}

export interface ReconcileReport {
  readonly consistent: boolean;
  readonly divergences: readonly Divergence[];
  readonly live: GitSnapshot;
  readonly github: GithubSnapshot;
}

export type CommandRunner = (
  file: string,
  args: readonly string[],
  cwd: string
) => Promise<{ ok: boolean; stdout: string }>;

/** Runs a command with a deadline so a hung git hook cannot stall reconciliation. */
export const defaultRunner: CommandRunner = (file, args, cwd) =>
  new Promise((resolve) => {
    execFile(
      file,
      args as string[],
      { cwd, timeout: 10_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => {
        resolve({ ok: error === null, stdout: typeof stdout === "string" ? stdout : "" });
      }
    );
  });

function lines(output: string): string[] {
  // Keep leading whitespace: porcelain v1 status columns are position-significant, so " M path"
  // (unstaged) must not become "M path" (staged) before the columns are read.
  return output.split(/\r?\n/).filter((line) => line.trim().length > 0);
}
export async function readGitSnapshot(
  cwd: string,
  run: CommandRunner = defaultRunner
): Promise<GitSnapshot> {
  const head = await run("git", ["rev-parse", "HEAD"], cwd);
  const branch = await run("git", ["rev-parse", "--abbrev-ref", "HEAD"], cwd);
  const status = await run("git", ["status", "--porcelain"], cwd);
  const upstream = await run("git", ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], cwd);

  const modifiedFiles: string[] = [];
  const untrackedFiles: string[] = [];
  for (const line of lines(status.ok ? status.stdout : "")) {
    // Porcelain v1: two status columns, a space, then the path.
    const code = line.slice(0, 2);
    const path = line.slice(3).trim();
    if (path.length === 0) continue;
    if (code === "??") untrackedFiles.push(path);
    else modifiedFiles.push(path);
  }

  const branchName = branch.ok ? branch.stdout.trim() : "";
  return {
    head: head.ok ? head.stdout.trim() : "",
    branch: branchName === "HEAD" ? "" : branchName,
    modifiedFiles,
    untrackedFiles,
    upstream: upstream.ok ? upstream.stdout.trim() : ""
  };
}

/** GitHub is optional here: its absence is reported, never treated as a repository failure. */
export async function readGithubSnapshot(
  cwd: string,
  run: CommandRunner = defaultRunner
): Promise<GithubSnapshot> {
  const version = await run("gh", ["--version"], cwd);
  if (!version.ok) {
    return { available: false, reason: "the GitHub CLI (gh) is not installed or not runnable" };
  }
  const auth = await run("gh", ["auth", "status"], cwd);
  if (!auth.ok) {
    return { available: false, reason: "the GitHub CLI is installed but not authenticated" };
  }
  return { available: true, reason: "the GitHub CLI is installed and authenticated" };
}

export interface ReconcileOptions {
  /** Repository root. */
  readonly cwd: string;
  /** The git state recorded when the run checkpointed. */
  readonly expected: GitSnapshot;
  /** Files a run is expected to still have uncommitted, such as its own artifacts. */
  readonly allowDirtyPaths?: readonly string[];
  readonly run?: CommandRunner;
}

/**
 * Compares the checkpointed repository state with the live one. Worktree dirt is reported but is not
 * blocking by default: a resumed run commonly starts with changes from the interrupted one.
 */
export async function reconcile(
  options: ReconcileOptions
): Promise<ReconcileReport> {
  const run = options.run ?? defaultRunner;
  const live = await readGitSnapshot(options.cwd, run);
  const github = await readGithubSnapshot(options.cwd, run);
  const divergences: Divergence[] = [];

  if (options.expected.head.length > 0 && live.head !== options.expected.head) {
    divergences.push({
      kind: "head_moved",
      severity: "blocking",
      detail: `HEAD moved from ${options.expected.head.slice(0, 12)} to ${live.head.slice(0, 12)} while the run was interrupted; the checkpoint describes a different commit`
    });
  }

  if (options.expected.branch !== live.branch) {
    divergences.push({
      kind: "branch_changed",
      severity: "blocking",
      detail: `branch changed from ${options.expected.branch || "(detached)"} to ${live.branch || "(detached)"}`
    });
  }

  if (options.expected.upstream !== live.upstream) {
    divergences.push({
      kind: "upstream_changed",
      severity: "warning",
      detail: `upstream changed from ${options.expected.upstream || "(none)"} to ${live.upstream || "(none)"}`
    });
  }

  const allowed = new Set(options.allowDirtyPaths ?? []);
  const unexpected = [...live.modifiedFiles, ...live.untrackedFiles].filter(
    (path) => !allowed.has(path)
  );
  if (unexpected.length > 0) {
    divergences.push({
      kind: "worktree_dirty",
      severity: "warning",
      detail: `worktree has changes the checkpoint did not record: ${unexpected.slice(0, 5).join(", ")}${
        unexpected.length > 5 ? ` (+${unexpected.length - 5} more)` : ""
      }`
    });
  }

  if (!github.available) {
    divergences.push({
      kind: "github_unavailable",
      severity: "info",
      detail: `GitHub state not reconciled: ${github.reason}`
    });
  }

  return {
    consistent: divergences.every((divergence) => divergence.severity !== "blocking"),
    divergences,
    live,
    github
  };
}
