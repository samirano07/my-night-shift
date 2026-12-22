// Validated configuration for the night-shift entrypoint. Every value comes from the environment,
// is parsed strictly, and is rejected rather than silently defaulted when malformed: a qualifying run
// that quietly ran for the wrong duration or spent past its model budget would be worse than no run.

export type NightShiftMode = "smoke" | "rehearsal" | "qualifying";

export const MODES: readonly NightShiftMode[] = ["smoke", "rehearsal", "qualifying"];

/** The qualifying target: 6 hours 10 minutes, matching the six-hour requirement with margin. */
export const QUALIFYING_TARGET_MINUTES = 370;
/** A qualifying run shorter than this is not a qualifying run. */
export const QUALIFYING_MIN_MINUTES = 360;
/** Total live model calls allowed across a whole qualifying run. */
export const QUALIFYING_MAX_MODEL_CALLS = 8;
export const DEFAULT_POLL_SECONDS = 600;

export interface NightShiftConfig {
  readonly mode: NightShiftMode;
  readonly durationMinutes: number;
  readonly pollSeconds: number;
  readonly maxModelCalls: number;
  readonly runId: string;
  /** True when the run may call a real (non-echo) model. False for rehearsal and smoke. */
  readonly usesLiveModel: boolean;
  /** Model spec for live execution, e.g. `google:gemini-2.5-flash`. */
  readonly model: string;
  /** Root directory for this run's evidence. */
  readonly evidenceRoot: string;
  /** Root directory for mutable checkpoint state (kept out of committed evidence). */
  readonly stateRoot: string;
}

export class ConfigError extends Error {
  readonly code = "CONFIG_INVALID";
  constructor(readonly variable: string, readonly reason: string) {
    super(`Invalid ${variable}: ${reason}`);
    this.name = "ConfigError";
  }
}

export type EnvLike = Readonly<Record<string, string | undefined>>;

function raw(env: EnvLike, name: string): string | undefined {
  const value = env[name];
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function parseIntStrict(env: EnvLike, name: string, fallback: number): number {
  const text = raw(env, name);
  if (text === undefined) return fallback;
  // Number() accepts "0x10", "1e3" and leading "+"; require plain decimal digits.
  if (!/^\d+$/.test(text)) {
    throw new ConfigError(name, `expected a whole number of at least 0, received "${text}"`);
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value)) {
    throw new ConfigError(name, `number too large to be safe: ${text}`);
  }
  return value;
}

function parseRunId(env: EnvLike): string {
  const text = raw(env, "NIGHT_SHIFT_RUN_ID");
  if (text === undefined) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    return `run-${stamp}`;
  }
  // Used as a directory name and a Markdown heading: keep it to a safe, portable subset.
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(text)) {
    throw new ConfigError(
      "NIGHT_SHIFT_RUN_ID",
      `must be 1-64 characters of letters, digits, dot, underscore or hyphen (got "${text}")`
    );
  }
  return text;
}

export interface ResolveConfigOptions {
  /** Base directory for `runs/` and state. Defaults to the working directory. */
  readonly cwd?: string;
}

export function resolveConfig(env: EnvLike = process.env, options: ResolveConfigOptions = {}): NightShiftConfig {
  const cwd = options.cwd ?? process.cwd();
  const modeText = raw(env, "NIGHT_SHIFT_MODE") ?? "smoke";
  if (!(MODES as readonly string[]).includes(modeText)) {
    throw new ConfigError("NIGHT_SHIFT_MODE", `must be one of ${MODES.join(", ")}; received "${modeText}"`);
  }
  const mode = modeText as NightShiftMode;
  const runId = parseRunId(env);
  const pollSeconds = parseIntStrict(env, "NIGHT_SHIFT_POLL_SECONDS", DEFAULT_POLL_SECONDS);
  if (pollSeconds < 1 || pollSeconds > 3600) {
    throw new ConfigError("NIGHT_SHIFT_POLL_SECONDS", `must be between 1 and 3600, received ${pollSeconds}`);
  }
  const maxModelCalls = parseIntStrict(env, "NIGHT_SHIFT_MAX_MODEL_CALLS", QUALIFYING_MAX_MODEL_CALLS);

  let durationMinutes: number;
  if (mode === "qualifying") {
    durationMinutes = parseIntStrict(env, "NIGHT_SHIFT_DURATION_MINUTES", QUALIFYING_TARGET_MINUTES);
    if (durationMinutes < QUALIFYING_MIN_MINUTES) {
      throw new ConfigError(
        "NIGHT_SHIFT_DURATION_MINUTES",
        `a qualifying run needs at least ${QUALIFYING_MIN_MINUTES} minutes, received ${durationMinutes}`
      );
    }
    if (durationMinutes > 24 * 60) {
      throw new ConfigError("NIGHT_SHIFT_DURATION_MINUTES", `must not exceed 1440 minutes (24 h), received ${durationMinutes}`);
    }
    if (maxModelCalls > QUALIFYING_MAX_MODEL_CALLS) {
      throw new ConfigError(
        "NIGHT_SHIFT_MAX_MODEL_CALLS",
        `a qualifying run may make at most ${QUALIFYING_MAX_MODEL_CALLS} live model calls, received ${maxModelCalls}`
      );
    }
  } else {
    // Rehearsal and smoke: short by design, so the default must never become hours long.
    const fallback = mode === "smoke" ? 0 : 2;
    durationMinutes = parseIntStrict(env, "NIGHT_SHIFT_DURATION_MINUTES", fallback);
    if (durationMinutes > QUALIFYING_MIN_MINUTES) {
      throw new ConfigError(
        "NIGHT_SHIFT_DURATION_MINUTES",
        `${mode} runs are limited to under ${QUALIFYING_MIN_MINUTES} minutes; use NIGHT_SHIFT_MODE=qualifying for a long run`
      );
    }
  }

  const model = raw(env, "NIGHT_SHIFT_MODEL") ?? "echo";
  // Rehearsal is deterministic and offline by contract: never a live model, never live spend.
  const usesLiveModel = mode === "qualifying" && model !== "echo";
  if (mode === "qualifying" && model === "echo") {
    throw new ConfigError(
      "NIGHT_SHIFT_MODEL",
      "qualifying mode needs a real model spec (for example google:gemini-2.5-flash); echo performs no model work"
    );
  }

  return {
    mode,
    durationMinutes,
    pollSeconds,
    maxModelCalls,
    runId,
    usesLiveModel,
    model,
    evidenceRoot: `${cwd}/runs/${runId}`,
    stateRoot: `${cwd}/.night-shift/${runId}`
  };
}

/** Redacts values that look like credentials before anything reaches a log or report. */
export function redact(value: string): string {
  return value
    .replace(/\b(AIza|AQ\.|sk-)[A-Za-z0-9_\-]{8,}/g, "[redacted]")
    .replace(/(api[_-]?key|token|secret|password)\s*[=:]\s*\S+/gi, "$1=[redacted]");
}
