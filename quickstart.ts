import { EchoModelProvider, OmegaRuntime, ProviderRegistry, SkillRegistry, ToolRegistry, type AgentSpec } from "@future-agi/omega-core";
import agentJson from "./omega.agent.json" with { type: "json" };
import { agentTools } from "./tools.js";
import { scaffoldSkills } from "./skills.js";
import { DEFAULT_GEMINI_USAGE_CAP, UsageLedger, capProviderUsage } from "./src/usage-cap.js";

const agent = agentJson as AgentSpec;
// Every model call is counted against the Gemini usage cap and refused once it is exhausted, so a
// qualifying run cannot spend past the ceiling.
const usage = new UsageLedger(DEFAULT_GEMINI_USAGE_CAP);
const providers = new ProviderRegistry().register(capProviderUsage(new EchoModelProvider(), usage));
const tools = new ToolRegistry();
for (const tool of agentTools) {
  tools.register(tool);
}
// The spec's skills are registered too: a spec that declares a skill nothing registers is blocked
// by the agent contract, so the generated app must supply every capability its own spec names.
const skills = new SkillRegistry();
for (const skill of scaffoldSkills) {
  skills.register(skill);
}
const runtime = new OmegaRuntime({ providers, tools, skills });

const output = await runtime.run(agent, {
  input: "hello from my-night-shift",
  sessionId: "init-session",
  userId: "local-user",
  workspaceId: "local-workspace"
});

console.log(output.content);
console.log(`model calls used: ${usage.callsUsed} of ${DEFAULT_GEMINI_USAGE_CAP.maxCalls}`);
console.error("Next: omega dev opens Studio, where you can run this agent and see each step.");
