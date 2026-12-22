import type { ModelProvider, ModelRequest } from "@future-agi/omega-core";

// Gemini usage cap. Two independent limits, both enforced in-process and offline:
//   * maxCalls      -- hard count of model calls, checked before each one is dispatched.
//   * maxRunTokens  -- hard token ceiling when the SDK's spend ledger is available, so the cap holds
//                      even when a call returns more tokens than the count-based limit anticipated.
// The cap fails closed: an exhausted cap throws instead of returning a partial or empty response, so a
// qualifying run cannot silently continue spending after the ceiling is reached.

export interface GeminiUsageCap {
  /** The most model calls the run may make. */
  readonly maxCalls: number;
  /** Optional total-token ceiling for the run, when a priced ledger is used. */
  readonly maxRunTokens?: number;
  /** Cost ceiling in USD for the run, when a priced route is used. */
  readonly maxRunUsd?: number;
}

/** The cap for this repository's qualifying run. Deliberately small: one plan, a few tool turns. */
export const DEFAULT_GEMINI_USAGE_CAP: GeminiUsageCap = {
  maxCalls: 8,
  maxRunTokens: 60_000
};

export class UsageCapExceededError extends Error {
  readonly code = "USAGE_CAP_EXCEEDED";
  constructor(
    readonly dimension: "calls" | "tokens" | "usd",
    readonly limit: number,
    readonly attempted: number
  ) {
    super(
      `Gemini usage cap reached: ${dimension} limit ${limit} would be exceeded by ${attempted}. ` +
        "The run is stopped instead of continuing without a ceiling."
    );
    this.name = "UsageCapExceededError";
  }
}

export function assertCap(cap: GeminiUsageCap): void {
  if (!Number.isInteger(cap.maxCalls) || cap.maxCalls < 1) {
    throw new Error(`maxCalls must be a positive integer, received ${String(cap.maxCalls)}.`);
  }
  for (const key of ["maxRunTokens", "maxRunUsd"] as const) {
    const value = cap[key];
    if (value !== undefined && (!Number.isFinite(value) || value <= 0)) {
      throw new Error(`${key} must be a positive number, received ${String(value)}.`);
    }
  }
}

/** Calls made so far against the cap. Shared by the provider wrapper and the app's own accounting. */
export class UsageLedger {
  private calls = 0;

  constructor(readonly cap: GeminiUsageCap) {
    assertCap(cap);
  }

  /** Reserves one call. Throws when the cap would be exceeded. */
  reserveCall(): number {
    const attempted = this.calls + 1;
    if (attempted > this.cap.maxCalls) {
      throw new UsageCapExceededError("calls", this.cap.maxCalls, attempted);
    }
    this.calls = attempted;
    return this.calls;
  }

  get callsUsed(): number {
    return this.calls;
  }

  get callsRemaining(): number {
    return Math.max(0, this.cap.maxCalls - this.calls);
  }
}

/**
 * Wraps a provider so every call is counted against `ledger` before it is dispatched. The ledger is
 * shared with the caller, so a resumed run keeps counting rather than restarting at zero.
 *
 * The wrapper is built on a prototype of `provider`, NOT as a spread copy. A real provider carries
 * most of its state on its class prototype — `id`, and the symbol-keyed declarations the runtime reads
 * (`OMEGA_MODEL_PROVIDER_PHYSICAL_MAP`, the spend-budget binding, the server-tool route). Spreading
 * copies only own enumerable properties, so a spread wrapper silently loses `id`, and the runtime then
 * throws `Cannot read properties of undefined (reading 'split')` while listing configured models —
 * before any request is dispatched. Delegating through the prototype keeps every getter intact and
 * still lets `generate`/`stream` be counted.
 */
export function capProviderUsage(provider: ModelProvider, ledger: UsageLedger): ModelProvider {
  const wrapper = Object.create(provider) as ModelProvider;
  Object.defineProperty(wrapper, "generate", {
    value: async (request: ModelRequest) => {
      ledger.reserveCall();
      return provider.generate(request);
    },
    enumerable: true,
    configurable: true,
    writable: true
  });
  if (typeof provider.stream === "function") {
    Object.defineProperty(wrapper, "stream", {
      value: async function* (request: ModelRequest) {
        ledger.reserveCall();
        yield* provider.stream!(request);
      },
      enumerable: true,
      configurable: true,
      writable: true
    });
  }
  return wrapper;
}

/**
 * Builds the optional token/USD ledger the SDK provides, when it is importable. Kept separate from
 * `capProviderUsage` so the call cap works even on a build without the spend-budget module.
 */
export async function createTokenLedger(cap: GeminiUsageCap, id: string): Promise<unknown | null> {
  if (cap.maxRunTokens === undefined && cap.maxRunUsd === undefined) return null;
  const moduleName = "@future-agi/omega-core";
  const sdk = (await import(moduleName)) as {
    createSpendBudgetLedger?: (options: unknown) => unknown;
  };
  if (typeof sdk.createSpendBudgetLedger !== "function") return null;
  return sdk.createSpendBudgetLedger({
    id,
    policy: {
      ...(cap.maxRunTokens !== undefined ? { maxRunTokens: cap.maxRunTokens } : {}),
      ...(cap.maxRunUsd !== undefined ? { maxRunUsd: cap.maxRunUsd } : {}),
      mode: "block"
    }
  });
}
