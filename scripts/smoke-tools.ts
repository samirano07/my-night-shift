import type { JsonObject } from "@future-agi/omega-core";

import { agentTools } from "../tools.js";

// Direct exercise of each implemented tool against the real SDK context shape. The runtime supplies
// these hooks; here they are stubs so the tool bodies run exactly as they do in a real call.
const learned: string[] = [];
const context = {
  learn: async (signal: { content: string }) => {
    learned.push(signal.content);
    return undefined;
  }
} as unknown as Parameters<NonNullable<(typeof agentTools)[number]["execute"]>>[1];

const byName = new Map(agentTools.map((entry) => [entry.name, entry]));

async function call(name: string, input: JsonObject) {
  const definition = byName.get(name);
  if (!definition) throw new Error(`missing tool ${name}`);
  return definition.execute(input, context);
}

const approval = await call("approval_request", { action: "deploy to production", reason: "ship the fix" });
console.log("approval_request ->", JSON.stringify(approval));

const docs = await call("search_docs", { query: "sandbox docker network", limit: 3 });
console.log("search_docs ->", JSON.stringify(docs, null, 2));

const ticket = await call("create_ticket", { summary: "Sandbox blocked on Windows", priority: "high" });
console.log("create_ticket ->", JSON.stringify(ticket));

const noPriority = await call("create_ticket", { summary: "default priority check" });
console.log("create_ticket(default) ->", JSON.stringify(noPriority));

// Rejection paths: each tool must refuse empty input rather than return a hollow success.
for (const [name, input] of [
  ["approval_request", { action: "  " }],
  ["search_docs", { query: "" }],
  ["create_ticket", { summary: "" }]
] as const) {
  try {
    await call(name, { ...input });
    console.error(`FAIL: ${name} accepted empty input`);
    process.exitCode = 1;
  } catch (error) {
    console.log(`${name} rejects empty input ->`, (error as Error).message);
  }
}

console.log("learning signals recorded:", learned.length);
