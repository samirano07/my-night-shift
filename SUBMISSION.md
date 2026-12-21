# Submission Evidence — Stages 1–5

Repository: `samirano07/my-night-shift` · Branch `main` · Host: Windows, Node `v26.15.0`, npm `11.21.3`

This document records what each stage delivered, the evidence that it works, and what remains
unproven. Every result below was produced by the command shown, on this host.

---

## Summary

| Stage | Deliverable | Status |
|---|---|---|
| 1 | Setup, eligibility, Windows edit smoke test | Complete |
| 2 | `src/math.ts` baseline; three tools implemented; scaffold gate cleared | Complete |
| 3 | Atomic checkpoints, Git/GitHub reconciliation, crash-recovery tests | Complete |
| 4 | Gemini usage cap, journaled run loop, power/sleep verification | Complete |
| 5 | Submission documentation and evidence summary | Complete |

### Verification commands and results

| Command | Exit | Result |
|---|---|---|
| `npm.cmd run typecheck` | 0 | clean |
| `npm.cmd run check:scaffold` | 0 | no blocking scaffold markers |
| `npm.cmd run test:crash-recovery` | 0 | 17/17 tests pass |
| `npm.cmd run test:stage4` | 0 | 10/10 tests pass |
| `npm.cmd run start` | 0 | `Echo: hello from my-night-shift` / `model calls used: 1 of 8` |
| `node ./node_modules/tsx/dist/cli.mjs scripts/smoke-tools.ts` | 0 | all three tools execute; empty input rejected |

---

## Stage 1 — Setup, eligibility, Windows smoke test

**Environment**

| Check | Result |
|---|---|
| `git remote -v` | `origin https://github.com/samirano07/my-night-shift.git` |
| `gh auth status` | **gh is not installed** — no GitHub CLI on this host |
| `node -v` / `npm.cmd -v` | `v26.15.0` / `11.21.3` |

**Windows edit smoke test.** A disposable branch `stage1-smoke` was created, one comment line added to
`quickstart.ts`, `tsc --noEmit` run (exit 0), the edit reverted with `git checkout --`, and the branch
deleted. Cleanup was confirmed independently: `refs/heads` held only `main`, `.git/config` had no
stale branch section, and the working tree matched HEAD.

**Eligibility**

- `gemini-4-hydrogen`: **unavailable — over-demand, per instruction. Not tested.** No evidence of
  success or failure was collected for this model in this session.
- `gemini-3-5-flash`: **ineligible — model not found.** Prior artifact
  `.smoke/result-hydrogen-fallback.json` records exit 1, 0 tool calls, and the provider error
  `models/gemini-3-5-flash is not found for API version v1beta`.
- The working default is the deterministic `echo` model (`"model": "echo"` in `omega.agent.json`).

---

## Stage 2 — Baseline file, tools, and the scaffold gate

- **`src/math.ts`** created with the baseline `sum(a, b)` that `.smoke/prompt.txt` expects as its edit
  target (no `MAX_SUM`, which is the change the acceptance test is meant to make).
- **`tsconfig.json`** gained `"src/**/*.ts"`; without it typecheck passed while never compiling the
  acceptance target.
- **The scaffold gate.** `npm run check:scaffold` failed on three markers in the committed tree:
  `replaceBeforeProduction: true` and `omega-init-scaffold` in `tools.ts`, and `scaffoldStatus` in
  `omega.capabilities.json`. Deleting the declarations was not viable — `omega.agent.json` and
  `omega.workflow.json` both name all three tools and `quickstart.ts` registers everything the spec
  declares — so the tools were **implemented in place**:

  | Tool | Behaviour |
  |---|---|
  | `approval_request` | Records a `pending_review` request with a deterministic id. No external change, so it is `readOnly` and does not itself require approval (which would loop). |
  | `search_docs` | Local search over Markdown/plain text, skipping `node_modules`, `dist` and dot-directories; ranked excerpts. |
  | `create_ticket` | Returns a `draft` with `submitted: false`. Nothing is sent anywhere. |

  All three are local and side-effect-free, so the `approval-for-external-actions` guardrail holds:
  filing a ticket in a real tracker remains a separate action a caller must approve.

---

## Stage 3 — Atomic checkpoints, reconciliation, crash recovery

**`src/checkpoint.ts`** — each save writes a hidden temp sibling, `fsync`s it, then renames onto the
target. The `sync()` before the rename prevents a correctly named but empty file after power loss;
renames retry on `EPERM`/`EACCES`/`EBUSY` for the Windows case where a scanner holds the destination
open. Envelopes carry a SHA-256 checksum; a torn or tampered file raises `CheckpointCorruptError`
rather than being trusted. `RunJournal.recovery()` sweeps orphaned temp files, loads the last good
checkpoint, refuses a checkpoint from another run, and continues the generation sequence.

**`src/reconcile.ts`** — compares the checkpointed repository state with the live one. `head_moved`
and `branch_changed` are blocking; worktree dirt and upstream drift are warnings; GitHub is consulted
only to report reachability, never to decide, so its absence is `info`. Git commands carry a 10s
deadline.

**`tests/crash-recovery.test.ts` — 17 tests.** Includes one that spawns a real child process writing
and renaming checkpoints in a loop until `SIGKILL`, so termination lands at an arbitrary point in the
write cycle; recovery must still yield a readable checkpoint and no temp files.

Three genuine defects were caught by these tests: porcelain status parsing corrupted paths (trimming
destroyed the position-significant status columns, so `src/checkpoint.ts` became `rc/checkpoint.ts`);
the checksum was not key-order stable; and a test hung rather than failed because the child's `exit`
listener was attached after `kill()`.

---

## Stage 4 — Usage cap, run loop, power

**Gemini usage cap (`src/usage-cap.ts`).** The spec has no top-level model budget — `maxModelCalls`
exists only inside handoff/deliverable route budgets — so the cap is enforced in code:
`maxCalls: 8`, plus an optional token/USD ceiling delegated to the SDK's `createSpendBudgetLedger`.
Every `generate` and every streamed call reserves against a shared ledger before dispatch; an
exhausted cap throws `UsageCapExceededError` rather than returning a partial response. Invalid caps
(`0`, `-1`, `1.5`, `NaN`, negative limits) are rejected at construction so a typo cannot mean
"unlimited". Verified live: `npm.cmd run start` printed `model calls used: 1 of 8`.

**Journaled run loop (`src/run-loop.ts`).** Recovers the last checkpoint, reconciles the repository
against it, skips finished steps, and re-runs the step that was in flight at crash time. A blocking
divergence raises `ResumeBlockedError` and runs no steps. Steps must be idempotent, since a crash
between doing the work and recording it re-runs that step.

**`tests/stage4.test.ts` — 10 tests.** Cap: exact-limit allowance, fail-closed on the next call,
streamed calls counted, ledger shared across a resume. Loop: finished steps skipped, in-flight step
re-run, resumption blocked when a real `git commit` moves HEAD (against a temporary git repository,
not a mock), normal resume when nothing moved.

### Power and sleep (read-only `powercfg`, nothing changed)

| Setting | AC (plugged in) | DC (battery) |
|---|---|---|
| Sleep after | **0 — never** | 0x258 — 600 s (10 min) |
| Hibernate after | **0 — never** | 0x2a30 — 10 800 s (3 h) |
| Disk idle timeout | 0x4b0 — 1200 s | 0x258 — 600 s |
| Allow wake timers | 2 — important only | 0 — disabled |

Active scheme: Balanced (`381b4222-f694-41f0-9685-ff5bb260df2e`). Available sleep states: S3,
Hibernate, Fast Startup. Not available: S1/S2, S0 low-power idle, Hybrid Sleep (firmware/hypervisor).

**Conclusion:** plugged in, this machine never sleeps and never hibernates, so a qualifying run is
safe as-is. **On battery it sleeps after 10 minutes and hibernates after 3 hours, which will interrupt
a run.** Wake timers are "important only", so a scheduled resume is not guaranteed.

Changes that would make battery runs safe, if wanted (not applied — they alter machine state):

```
powercfg /change standby-timeout-dc 0
powercfg /change hibernate-timeout-dc 0
```

---

## Qualifying entrypoint

**The capped qualifying entrypoint is `npm run start` (`quickstart.ts`).**

This is a deliberate choice, not a limitation of wiring. The two paths differ in where the cap can
live:

- **`npm run start` → `quickstart.ts`.** Builds its own `ProviderRegistry`, so the provider can be
  wrapped: every model call passes through `capProviderUsage` and is counted before dispatch. This is
  the capped path.
- **`npm run workflow` → `omega workflow run`.** Omega's own runner constructs and calls the provider
  internally. A wrapper in this repository's code cannot be placed in the call path, so no in-repo
  change can cap that path. It is therefore **not** the qualifying entrypoint.

The workflow path additionally requires environment setup before it will run:

```
$env:OMEGA_HOME    = "<writable dir>"
$env:OMEGA_STORE_KEY = "<32 random bytes, base64>
```

Without both, it fails with `The store key file ... could not be read or created`. With both, a run
completes and records `.omega/workflow-runs.json` plus `.omega/workflow-runs.json.encrypted`. Note
that run **overwrites** those two files in place, replacing any prior trace.

---

## Known limitations

1. **Hydrogen is unavailable.** `gemini-4-hydrogen` was not tested, per instruction, because of
   over-demand. Nothing in this submission depends on it, and no result is claimed for it.
2. **The cap covers `quickstart.ts` only.** `npm run workflow` is uncapped by any in-repo mechanism,
   for the structural reason above. Use `npm run start` as the qualifying run.
3. **`gh` is not installed**, so GitHub reconciliation reports `github_unavailable` as `info` and
   falls back on git alone. It never treats GitHub as reachable when it cannot verify it.
4. **The `approval-for-external-actions` guardrail is declared but unenforced.** The workflow run
   reports it as `action: "unenforced"` with the reason `No check enforces the
   "approval-for-external-actions" guardrail`. Tool approval policies and workflow approval steps gate
   external actions instead; attaching a check by id would enforce it directly.
5. **The checkpoint store is not wired into `omega`'s workflow runner.** `RunJournal` and
   `runWithCheckpoints` are tested modules; the agent's own workflow path does not use them, so an
   interrupted `omega workflow run` does not resume.
6. **`skills.ts` still carries `omega-init-scaffold`-era text.** `check:scaffold` does not inspect it,
   so it does not block, but it is generated text awaiting review.
7. **`npm run typecheck` must be invoked as `npm.cmd`** on this host: PowerShell's execution policy
   blocks `npm.ps1` with `AuthorizationManager check failed`. The same applies to directory shims such
   as `./node_modules/.bin/tsx`; route through `node <cli>.mjs` instead.
8. **Startup cost is ~30 s** for `npm run start`, well beyond the work it does. Any harness driving it
   needs headroom beyond a 30-second command budget.

---

## Files added or changed

| Path | Stage | Purpose |
|---|---|---|
| `src/math.ts` | 2 | Baseline `sum` for the acceptance test |
| `tools.ts` | 2 | Three tools implemented (was stubs) |
| `quickstart.ts` | 2, 4 | Imports `agentTools`; wraps provider with the usage cap |
| `omega.capabilities.json` | 2 | Declarations updated to match the implementations |
| `tsconfig.json` | 2, 3, 4 | Includes `src/**`, `tests/**` |
| `package.json` | 3, 4 | `test:crash-recovery`, `test:stage4` scripts |
| `scripts/smoke-tools.ts` | 2 | Direct exercise of the three tools |
| `src/checkpoint.ts` | 3 | Atomic checkpoint store |
| `src/reconcile.ts` | 3 | Git/GitHub reconciliation |
| `tests/crash-recovery.test.ts` | 3 | 17 crash-recovery tests |
| `src/usage-cap.ts` | 4 | Gemini usage cap |
| `src/run-loop.ts` | 4 | Journaled run with resumption |
| `tests/stage4.test.ts` | 4 | 10 cap and resumption tests |
| `SUBMISSION.md` | 5 | This document |

`.tirion-doctor.json`, `.smoke/`, and `.omega/` were left untouched throughout.
