import { createProviderFromModel, type ModelProvider } from "@future-agi/omega-core";

import { UsageLedger, capProviderUsage, DEFAULT_GEMINI_USAGE_CAP } from "../usage-cap.js";

// The one place a live model provider is built. Both the qualifying runner and the Gemini preflight go
// through here, so the properties that matter are identical in both and provable offline.

export interface BuildProviderOptions {
  /** Model spec, e.g. `google:gemini-2.5-flash`. */
  readonly model: string;
  /** Total calls allowed. Defaults to the eight-call runtime budget. */
  readonly maxCalls?: number;
  /** Token ceiling where the SDK's spend ledger is used. */
  readonly maxRunTokens?: number;
  /** Injected transport for tests. Never set in a real run, so the SDK's own fetch is used. */
  readonly fetchImpl?: typeof fetch;
}

export interface BuiltProvider {
  readonly provider: ModelProvider;
  readonly ledger: UsageLedger;
  /** Reports exactly how the provider was constructed, for logs and preflight output. */
  readonly description: BuildDescription;
}

export interface BuildDescription {
  readonly model: string;
  readonly retriesDisabled: boolean;
  readonly maxCalls: number;
  /** The env var names the credential is read from, never the values. */
  readonly credentialEnv: readonly string[];
  readonly credentialPresent: boolean;
}

/**
 * Builds the live provider with SDK retries disabled.
 *
 * This is load-bearing for the eight-call budget. `createProviderFromModel` wraps the provider in a
 * retrying wrapper by default (three further attempts), and those retries happen *inside* one counted
 * `capProviderUsage` call. Without `retry: false` a single metered call could bill four provider
 * requests, so eight calls could mean up to thirty-two. Passing `retry: false` makes the SDK skip the
 * wrapper entirely rather than merely configuring it, so a failed request is not re-sent at all.
 */
export function buildProvider(options: BuildProviderOptions): BuiltProvider {
  const maxCalls = options.maxCalls ?? DEFAULT_GEMINI_USAGE_CAP.maxCalls;
  const provider = createProviderFromModel(options.model, {
    retry: false,
    ...(options.fetchImpl !== undefined ? { fetch: options.fetchImpl } : {})
  });
  const ledger = new UsageLedger({ maxCalls, maxRunTokens: options.maxRunTokens ?? DEFAULT_GEMINI_USAGE_CAP.maxRunTokens });

  const vendor = options.model.includes(":") ? options.model.slice(0, options.model.indexOf(":")) : "";
  const credentialEnv =
    vendor === "google" || vendor === "gemini" ? ["GEMINI_API_KEY", "GOOGLE_API_KEY"] : ["OPENAI_API_KEY"];
  const credentialPresent = credentialEnv.some((name) => {
    const value = process.env[name];
    return typeof value === "string" && value.trim().length > 0;
  });

  return {
    provider: capProviderUsage(provider, ledger),
    ledger,
    description: {
      model: options.model,
      retriesDisabled: true,
      maxCalls,
      credentialEnv,
      credentialPresent
    }
  };
}

/** True when the built provider will refuse its next call because the budget is spent. */
export function budgetExhausted(ledger: UsageLedger): boolean {
  return ledger.callsRemaining <= 0;
}
