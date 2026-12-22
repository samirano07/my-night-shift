import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  createNightCrew,
  runCrewPass,
  isTransientModelFailure
} from "../src/night-shift/crew.js";

const crew = createNightCrew({
  model: "google:gemini-3.5-flash-lite",
  providers: [],
  liveModel: false
});

const payload = {
  scan: { findings: [] },
  analyses: null,
  checks: null
};

describe("Transient model recovery", () => {
  it("recognizes temporary failures", () => {
    assert.equal(isTransientModelFailure(new Error("fetch failed")), true);
    assert.equal(isTransientModelFailure({ status: 503 }), true);
    assert.equal(isTransientModelFailure({ code: "ECONNRESET" }), true);
    assert.equal(isTransientModelFailure({ status: 504 }), true);
  });

  it("rejects permanent failures", () => {
    assert.equal(isTransientModelFailure({ status: 401 }), false);
    assert.equal(isTransientModelFailure({ status: 429 }), false);
    assert.equal(isTransientModelFailure({ code: "USAGE_CAP_EXCEEDED" }), false);
    assert.equal(isTransientModelFailure(new Error("invalid api key")), false);
  });

  it("recovers from a temporary failure", async () => {
    let attempts = 0;
    let retries = 0;

    const result = await runCrewPass(crew, payload, {
      providers: [],
      only: ["triage"],
      invoke: async () => {
        attempts++;
        if (attempts === 1) throw new Error("fetch failed");
        return "Recovered successfully";
      },
      recovery: {
        callsRemaining: () => 7,
        delayMs: 0,
        onRetry: async () => { retries++; }
      }
    });

    assert.equal(attempts, 2);
    assert.equal(retries, 1);
    assert.equal(result.finalContent, "Recovered successfully");
  });

  it("stops after one retry", async () => {
    let attempts = 0;

    await assert.rejects(
      runCrewPass(crew, payload, {
        providers: [],
        only: ["triage"],
        invoke: async () => {
          attempts++;
          throw new Error("fetch failed");
        },
        recovery: {
          callsRemaining: () => 7,
          delayMs: 0,
          onRetry: async () => {}
        }
      }),
      /fetch failed/
    );

    assert.equal(attempts, 2);
  });

  it("does not retry without sufficient budget", async () => {
    let attempts = 0;

    await assert.rejects(
      runCrewPass(crew, payload, {
        providers: [],
        invoke: async () => {
          attempts++;
          throw new Error("fetch failed");
        },
        recovery: {
          callsRemaining: () => 2,
          delayMs: 0,
          onRetry: async () => {}
        }
      }),
      /fetch failed/
    );

    assert.equal(attempts, 1);
  });

  it("does not retry permanent failures", async () => {
    let attempts = 0;

    await assert.rejects(
      runCrewPass(crew, payload, {
        providers: [],
        only: ["triage"],
        invoke: async () => {
          attempts++;
          throw new Error("invalid api key");
        },
        recovery: {
          callsRemaining: () => 7,
          delayMs: 0,
          onRetry: async () => {}
        }
      }),
      /invalid api key/
    );

    assert.equal(attempts, 1);
  });

  it("keeps recovery disabled unless explicitly enabled", async () => {
    let attempts = 0;

    await assert.rejects(
      runCrewPass(crew, payload, {
        providers: [],
        only: ["triage"],
        invoke: async () => {
          attempts++;
          throw new Error("fetch failed");
        }
      }),
      /fetch failed/
    );

    assert.equal(attempts, 1);
  });
});
