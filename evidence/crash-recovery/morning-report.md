# Night Shift Morning Report — crash-demo-20261222-200250

**Mode:** rehearsal (NOT qualifying evidence)
**Status:** completed
**Started:** 2026-12-22T14:33:09.949Z
**Finished:** 2026-12-22T14:38:09.958Z
**Configured duration:** 5 minutes
**Scheduled completion:** 2026-12-22T14:38:09.949Z
**Wall clock:** 5 minutes
**Active execution:** 0.1 minutes
**Resumes:** 1

## Agents

Triage → Planning → Verification (Omega agents, registered on one app so handoffs route).

## Totals

- Repository scans: 10
- Findings discovered: 23
- Findings analyzed: 23
- Completed tasks: 0
- Deferred tasks: 0
- Failed tasks: 0
- Model calls consumed: 0 of 8
- Model quota exhausted: no
- Checkpoints written: 10
- Repository commit: 21bd684681d87b9ea4008dc8df1a3b916697be36

## SonarQube

available

## Verification outcomes

- `d02f161188659f1a-c03a5cd5`: **unresolved** — Rule typescript-explicit-any still matches scripts/gemini-preflight.ts:74.
- `44d7e6e644774bd6-08eef3cd`: **unresolved** — Rule disabled-test-or-lint still matches src/night-shift/agents.ts:130.
- `3cdb690a763c844a-44e16f9f`: **unresolved** — Rule typescript-as-any-cast still matches src/night-shift/cycles.ts:84.
- `4628feb8fb38b179-65bd854d`: **unresolved** — Rule console-log-in-source still matches quickstart.ts:42.
- `4628feb8fb38b179-c0d74008`: **unresolved** — Rule console-log-in-source still matches quickstart.ts:43.
- `4628feb8fb38b179-699fb2ae`: **unresolved** — Rule console-log-in-source still matches quickstart.ts:88.
- `4628feb8fb38b179-12620df5`: **unresolved** — Rule console-log-in-source still matches quickstart.ts:92.
- `844881f8627b924e-c23a2c68`: **unresolved** — Rule console-log-in-source still matches scripts/check-scaffold.ts:26.
- `83e11ed173a3bce6-1bd022ae`: **unresolved** — Rule console-log-in-source still matches scripts/gemini-preflight.ts:246.
- `83e11ed173a3bce6-a2ca7a0f`: **unresolved** — Rule console-log-in-source still matches scripts/gemini-preflight.ts:247.
- `62af941d1c1756b8-f7ef5974`: **unresolved** — Rule console-log-in-source still matches scripts/smoke-tools.ts:24.
- `62af941d1c1756b8-10ed038e`: **unresolved** — Rule console-log-in-source still matches scripts/smoke-tools.ts:27.
- `62af941d1c1756b8-2f02cd26`: **unresolved** — Rule console-log-in-source still matches scripts/smoke-tools.ts:30.
- `62af941d1c1756b8-0b30e339`: **unresolved** — Rule console-log-in-source still matches scripts/smoke-tools.ts:33.
- `62af941d1c1756b8-9940aa0c`: **unresolved** — Rule console-log-in-source still matches scripts/smoke-tools.ts:46.
- `62af941d1c1756b8-32321843`: **unresolved** — Rule console-log-in-source still matches scripts/smoke-tools.ts:50.
- `87eb661b959abfcc-1bd022ae`: **unresolved** — Rule console-log-in-source still matches scripts/sonar-preflight.ts:110.
- `87eb661b959abfcc-a2ca7a0f`: **unresolved** — Rule console-log-in-source still matches scripts/sonar-preflight.ts:111.
- `f81389a94e35e2c7-833d9716`: **unresolved** — Rule non-null-assertion still matches src/night-shift/runner.ts:219.
- `67d87de2daaebc20-b863023a`: **unresolved** — Rule non-null-assertion still matches src/night-shift/sonar.ts:263.
- `cf16cb2a2f4230cc-9b8bf46a`: **unresolved** — Rule todo-or-fixme still matches src/night-shift/agents.ts:117.
- `cf16cb2a2f4230cc-f2a86568`: **unresolved** — Rule todo-or-fixme still matches src/night-shift/agents.ts:118.
- `db79759feb5fcf3b-14e21b4c`: **unresolved** — Rule todo-or-fixme still matches src/night-shift/cycles.ts:87.

## Recommended human follow-up

- `d02f161188659f1a-c03a5cd5` (maintainability, risk medium): Replace the explicit `any` with the concrete type, or `unknown` plus a narrowing guard.
- `44d7e6e644774bd6-08eef3cd` (maintainability, risk medium): Re-enable the check and fix the suppressed problem, or document why it is suppressed.
- `3cdb690a763c844a-44e16f9f` (maintainability, risk medium): Remove the `as any` cast by fixing the underlying type, or add a validated parser.
- `4628feb8fb38b179-65bd854d` (maintainability, risk medium): Remove the stray `console.log`, or route it through the project's logger.
- `4628feb8fb38b179-c0d74008` (maintainability, risk medium): Remove the stray `console.log`, or route it through the project's logger.
- `4628feb8fb38b179-699fb2ae` (maintainability, risk medium): Remove the stray `console.log`, or route it through the project's logger.
- `4628feb8fb38b179-12620df5` (maintainability, risk medium): Remove the stray `console.log`, or route it through the project's logger.
- `844881f8627b924e-c23a2c68` (maintainability, risk medium): Remove the stray `console.log`, or route it through the project's logger.
- `83e11ed173a3bce6-1bd022ae` (maintainability, risk medium): Remove the stray `console.log`, or route it through the project's logger.
- `83e11ed173a3bce6-a2ca7a0f` (maintainability, risk medium): Remove the stray `console.log`, or route it through the project's logger.
- `62af941d1c1756b8-f7ef5974` (maintainability, risk medium): Remove the stray `console.log`, or route it through the project's logger.
- `62af941d1c1756b8-10ed038e` (maintainability, risk medium): Remove the stray `console.log`, or route it through the project's logger.
- `62af941d1c1756b8-2f02cd26` (maintainability, risk medium): Remove the stray `console.log`, or route it through the project's logger.
- `62af941d1c1756b8-0b30e339` (maintainability, risk medium): Remove the stray `console.log`, or route it through the project's logger.
- `62af941d1c1756b8-9940aa0c` (correctness, risk high): Remove the stray `console.log`, or route it through the project's logger.
- `62af941d1c1756b8-32321843` (maintainability, risk medium): Remove the stray `console.log`, or route it through the project's logger.
- `87eb661b959abfcc-1bd022ae` (maintainability, risk medium): Remove the stray `console.log`, or route it through the project's logger.
- `87eb661b959abfcc-a2ca7a0f` (maintainability, risk medium): Remove the stray `console.log`, or route it through the project's logger.
- `f81389a94e35e2c7-833d9716` (maintainability, risk low): Replace the `!` assertion with an explicit null check that throws a descriptive error.
- `67d87de2daaebc20-b863023a` (maintainability, risk low): Replace the `!` assertion with an explicit null check that throws a descriptive error.
- `cf16cb2a2f4230cc-9b8bf46a` (documentation, risk low): Convert the TODO/FIXME into a tracked issue with an owner, or resolve it.
- `cf16cb2a2f4230cc-f2a86568` (documentation, risk low): Convert the TODO/FIXME into a tracked issue with an owner, or resolve it.
- `db79759feb5fcf3b-14e21b4c` (documentation, risk low): Convert the TODO/FIXME into a tracked issue with an owner, or resolve it.

No item is marked fixed without evidence: only a changed source line yields `resolved`.
