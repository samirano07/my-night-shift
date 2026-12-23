# Night Shift Morning Report — qualifying-20261222-215650

**Mode:** qualifying
**Status:** completed
**Started:** 2026-12-22T16:27:22.561Z
**Finished:** 2026-12-22T22:37:22.564Z
**Configured duration:** 370 minutes
**Scheduled completion:** 2026-12-22T22:37:22.561Z
**Wall clock:** 370 minutes
**Active execution:** 0.9 minutes
**Resumes:** 0

## Agents

Triage → Planning → Verification (isolated Omega runtimes with explicit, recorded handoffs).

## Totals

- Repository scans: 37
- Findings discovered: 23
- Findings analyzed: 23
- Completed tasks: 0
- Deferred tasks: 0
- Failed tasks: 0
- Model calls consumed: 3 of 8
- Model quota exhausted: no
- Checkpoints written: 37
- Repository commit: 20d4e2815aa3f49ede902859b745e77086157dbc

## SonarQube

available

## Verification outcomes

- `d02f161188659f1a-c03a5cd5`: **unresolved** — Rule typescript-explicit-any still matches scripts/gemini-preflight.ts:74.
- `44d7e6e644774bd6-08eef3cd`: **unresolved** — Rule disabled-test-or-lint still matches src/night-shift/agents.ts:130.
- `3cdb690a763c844a-44e16f9f`: **unresolved** — Rule typescript-as-any-cast still matches src/night-shift/cycles.ts:84.
- `4628feb8fb38b179-65bd854d`: **unresolved** — Rule console-log-in-source still matches quickstart.ts:43.
- `4628feb8fb38b179-c0d74008`: **unresolved** — Rule console-log-in-source still matches quickstart.ts:44.
- `4628feb8fb38b179-699fb2ae`: **unresolved** — Rule console-log-in-source still matches quickstart.ts:98.
- `4628feb8fb38b179-12620df5`: **unresolved** — Rule console-log-in-source still matches quickstart.ts:102.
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
- `f81389a94e35e2c7-833d9716`: **unresolved** — Rule non-null-assertion still matches src/night-shift/runner.ts:224.
- `67d87de2daaebc20-b863023a`: **unresolved** — Rule non-null-assertion still matches src/night-shift/sonar.ts:263.
- `cf16cb2a2f4230cc-9b8bf46a`: **unresolved** — Rule todo-or-fixme still matches src/night-shift/agents.ts:117.
- `cf16cb2a2f4230cc-f2a86568`: **unresolved** — Rule todo-or-fixme still matches src/night-shift/agents.ts:118.
- `db79759feb5fcf3b-14e21b4c`: **unresolved** — Rule todo-or-fixme still matches src/night-shift/cycles.ts:87.

## Recommended human follow-up

- `d02f161188659f1a-c03a5cd5` (maintainability, risk medium): Replace the explicit `any` type with a validated schema or a specific interface for the JSON payload.
- `44d7e6e644774bd6-08eef3cd` (maintainability, risk medium): Review and remove the disabled lint or type-check directive, resolving any underlying issues.
- `3cdb690a763c844a-44e16f9f` (maintainability, risk medium): Remove the `as any` cast and type the expression properly.
- `4628feb8fb38b179-65bd854d` (maintainability, risk low): Remove or replace the stray console.log statement with proper logging.
- `4628feb8fb38b179-c0d74008` (maintainability, risk low): Remove or replace the stray console.log statement with proper logging.
- `4628feb8fb38b179-699fb2ae` (maintainability, risk low): Remove or replace the stray console.log statement with proper logging.
- `4628feb8fb38b179-12620df5` (maintainability, risk low): Remove or replace the stray console.log statement with proper logging.
- `844881f8627b924e-c23a2c68` (maintainability, risk low): Remove or replace the stray console.log statement with proper logging.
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
