# Cleanup leaves a still-working session's processes alone

Status: draft
Created: 2026-12-27
Updated: 2026-12-27

Kind: bugfix
Risk: medium
Paths: src/runs.ts, src/resources.ts, test/**, tasks/NNNN-*
Spec: -
Acceptance: AC-T1, AC-T2
Depends: -

## What

`sweep` (`src/runs.ts:395`) calls `freeResources` for every ended, unswept run BEFORE it checks whether the run's session still works (line 401 `continue`s without setting `swept`). So a Worker that ran `finish` and then got more work or kept testing has its browsers and test runs SIGTERMed on every watch pass, for as long as it works.

Evidence (ai-course, 2026-12-27): strace on an e2e run of builder `r2026122715264578314l4` (state done, swept unset, session working) shows SIGTERM with si_pid 3657, the `0xagent watch` process, at 18:39:57 local, the same second as `resources.freed {"pids":1}` (17:39:57Z). The builder spent the evening looking for a test bug that did not exist, and the half-killed run kept `ae-gate.lock` for 16 minutes, blocking four other tasks. Earlier the same day e2e runs of 0460 died the same way after a false "lead failed".

## Scope

- A run whose session is `working` or `needs-input` keeps its processes. Free them once it rests, then set `swept`.
- `stop` still frees at once.
- When processes are freed, `resources.freed` names the run and the command lines, so the cause can be found from events.
- Consider: a turn that ends while an awaited background command runs should not be nudged into "failed" (separate task if it is bigger).

## Done when

- AC-T1 test: an ended run with a working session loses nothing on two sweeps; when the session rests, its processes are freed once and it is swept.
- AC-T2 test: the event holds run id, task and command names.
