import { EchoModelProvider, OmegaRuntime, ProviderRegistry, SkillRegistry, ToolRegistry, createProviderFromModel, type AgentSpec, type ModelProvider } from "@future-agi/omega-core";
import agentJson from "./omega.agent.json" with { type: "json" };
import { agentTools } from "./tools.js";
import { scaffoldSkills } from "./skills.js";
import { ConfigError, resolveConfig, QUALIFYING_MIN_MINUTES } from "./src/night-shift/config.js";
import { Logger } from "./src/night-shift/logger.js";
import { runNightShift } from "./src/night-shift/runner.js";
import { DEFAULT_GEMINI_USAGE_CAP, UsageLedger, capProviderUsage } from "./src/usage-cap.js";

// The single entrypoint for this project. `NIGHT_SHIFT_MODE` selects what it does:
//   smoke      (default) one capped echo call, proving the wiring works. Seconds, no network to a model.
//   rehearsal  a short, fully deterministic and offline night-shift loop (no live model calls at all).
//   qualifying a long run that may call a real model, with the eight-call budget enforced throughout.

const agent = agentJson as AgentSpec;

/** Smoke: the original demonstration, unchanged apart from reading its budget from config. */
async function runSmoke(): Promise<number> {
  const config = resolveConfig({ ...process.env, NIGHT_SHIFT_MODE: "smoke" });
  // Every model call is counted against the usage cap and refused once it is exhausted.
  const usage = new UsageLedger({ maxCalls: config.maxModelCalls, maxRunTokens: DEFAULT_GEMINI_USAGE_CAP.maxRunTokens });
  const providers = new ProviderRegistry().register(capProviderUsage(new EchoModelProvider(), usage));
  const tools = new ToolRegistry();
  for (const tool of agentTools) {
    tools.register(tool);
  }
  // The spec's skills are registered too: a spec that declares a skill nothing registers is blocked
  // by the agent contract, so the app must supply every capability its own spec names.
  const skills = new SkillRegistry();
  for (const skill of scaffoldSkills) {
    skills.register(skill);
  }
  const runtime = new OmegaRuntime({ providers, tools, skills });

  const output = await runtime.run(agent, {
    input: "hello from my-night-shift",
    sessionId: `smoke-${config.runId}`,
    userId: "local-user",
    workspaceId: "local-workspace"
  });

  console.log(output.content);
  console.log(`model calls used: ${usage.callsUsed} of ${config.maxModelCalls}`);
  console.error("Next: omega dev opens Studio, where you can run this agent and see each step.");
  return 0;
}

async function main(): Promise<number> {
  let config;
  try {
    config = resolveConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(`Configuration error: ${error.message}`);
      console.error(
        "Refusing to start. NIGHT_SHIFT_MODE defaults to smoke; set NIGHT_SHIFT_MODE=rehearsal or qualifying explicitly."
      );
      return 2;
    }
    throw error;
  }

  if (config.mode === "smoke") {
    return runSmoke();
  }

  // Rehearsal and qualifying share the schedule/journal/report machinery; they differ in whether a
  // live model may be called, how long they run, and where evidence lands.
  if (config.mode === "rehearsal") {
    const logger = new Logger({ runId: config.runId, mode: config.mode, evidenceDir: config.evidenceRoot });
    await logger.init();
    await logger.warn("runner", "init", "REHEARSAL — this evidence is not a qualifying run", {
      detail: `short deterministic run, ${config.durationMinutes} min, zero live model calls`
    });
    await logger.close();
  }

  if (config.mode === "qualifying" && config.durationMinutes < QUALIFYING_MIN_MINUTES) {
    console.error(`Qualifying needs at least ${QUALIFYING_MIN_MINUTES} minutes.`);
    return 2;
  }

  const summary = await runNightShift(config, {
    // Qualifying calls a real provider; rehearsal passes none, so nothing can reach the network.
    providers: config.usesLiveModel ? [buildLiveProvider(config.model)] : []
  });

  console.log(
    `${config.mode} run ${summary.runId}: ${summary.status} after ${summary.cycles} cycles, ` +
      `${summary.modelCallsUsed} model calls, active ${Math.round(summary.activeMs / 1000)}s`
  );
  if (summary.reportPath.length > 0) console.log(`Report: ${summary.reportPath}`);
  return summary.exitCode;
}

/** Builds the capped live provider chain for qualifying mode. */
function buildLiveProvider(model: string): ModelProvider {
  // Only qualifying mode reaches this, so smoke and rehearsal never construct a billed route.
  const provider = createProviderFromModel(model);
  return capProviderUsage(
    provider,
    new UsageLedger({ maxCalls: DEFAULT_GEMINI_USAGE_CAP.maxCalls, maxRunTokens: DEFAULT_GEMINI_USAGE_CAP.maxRunTokens })
  );
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exitCode = 1;
  });
