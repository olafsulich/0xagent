# Phase 1 PR #3: engine reliability (run/session state sync, safe sweep) + generic

Status: active
Created: 2026-12-27
Updated: 2026-12-28
Owner: 0xagent:r202612272220199724aqh

## What

Phase 1 PR #3: engine reliability (run/session state sync, safe sweep) + generic claim noise control + generic decider opt-out.

Goal: 0xagent never marks a run done/failed or frees its processes while its session is still working, shared-file claim collisions stop waking leads, and the decider never answers asks that need a human. One cohesive change on one task branch, based on main after PR #14 (merge 5a43fca). This folds in draft tasks/0007 and draft tasks/0010 (details below); do not edit those draft files.

HARD BOUNDARY: the core stays a lean, fully generic orchestration engine. Zero hardcoding of any project's specifics in src/ or templates: no file names such as FEATURES.md, no branch names, no lock files, no product or learner-copy categories. Everything repo-specific is declared in 0xagent.json. Defaults keep today's behaviour.

Scope:
1. Run/session state sync (src/runs.ts onSettled and the idle/ended checks). Never mark a run done or failed while its underlying session or turn is still actively working. Keep the run state in sync with the live session state, so resume is not falsely refused for a run that is still working, and healthy leads that are only waiting are not marked failed. From draft tasks/0007: a run with an awaited background task, or a lead with a live child run, is not marked failed by the idle/ended check. Evidence there: a lead was marked failed while its builder kept working (tests and Playwright running), and a restarted lead was nudged and then failed while waiting on an awaited background task watching its builder, with the thread alive. Also from 0007: a delivery failure "t3 mcp HTTP 404: Unknown or expired MCP-Session-Id" should re-initialise the MCP session and retry the delivery once (include it if it stays small; otherwise say so in the result). From draft tasks/0010: a turn that ends while an awaited background command runs should not be nudged into failed.
2. Safe sweep (src/runs.ts sweep, src/resources.ts). Today sweep calls freeResources for every ended, unswept run BEFORE it checks whether the run's session still works (it continues without setting swept). So a Worker that ran finish and then got more work, or kept testing, has its browsers and test runs SIGTERMed on every watch pass while it works. Evidence from draft tasks/0010: a builder in state done with swept unset and its session working had a process SIGTERMed by the watch process in the same second as resources.freed; it spent hours chasing a test bug that did not exist. Second trigger: a builder ran finish, 13 s later its session took up a queued lead message and worked for 26 more minutes in the same worktree while cleanup killed its tests. Required: a run whose session is working or needs-input keeps its processes; free them once it rests, then set swept. Never free resources or kill processes in a worktree while any child run or live process belonging to a still-working run in that worktree is running. stop still frees at once. When processes are freed, resources.freed names the run id, the task and the command lines. Consider dropping or handing back messages still queued for a run that finished, or keeping the run live until they are handled.
3. Generic claim noise control (src/config.ts, src/runs.ts warnOverlaps around lines 96-106, glob matcher globToRegExp/claimed). Add a declarative array of path globs in 0xagent.json (e.g. claimIgnorePaths, default empty) so overlaps that only touch ignored paths raise no collision warning or claims.overlap wake. Also compare claimed paths against the task's declared Paths header (task files carry "Paths:"; see tasks/0010) so files inside a task's declared Paths do not raise false cross-task warnings where that is the intended ownership; define and document the rule. No hardcoded filenames.
4. Generic decider opt-out (src/decider.ts consultQuestion, src/cli.ts ask handling, src/config.ts). Add a generic mechanism so marked asks go straight to the human door and the decider does not answer them: an ask marker/category the asking agent can set (e.g. a flag or category on ask), plus an optional declarative 0xagent.json list of human-only categories (default empty, names chosen by the repo). The decider must also never auto-answer merge approvals. Record the opt-out in the decision record so it is auditable. No hardcoded repo-specific categories.

Done when:
- Unit tests cover: a run whose session is working (including awaited background, or a lead with a live child) is not marked failed and resume is not refused; sweep leaves processes of an ended run with a working session alone across two sweeps, frees them once when it rests, and resources.freed carries run, task and commands; claimIgnorePaths suppresses overlap warnings only for ignored paths and declared Paths are respected; decider opt-out by marker and by configured category escalates to the human, and merge approvals are never auto-answered; defaults unchanged.
- npm test and node src/cli.ts template lint are green.
- grep of src/ and templates/ shows no project-specific names added.
- Do not merge to main; merging follows the risk tier and waits for Olaf where the tier requires it.

## Done when

- (the lead turns this into an agreement first)

## Notes

PR https://github.com/olafsulich/0xagent/pull/15 (tier extends: Changes core engine semantics (when runs fail, when processes are killed) and decider policy (which asks reach Olaf); additive config with unchanged defaults, reversible, so not oneWayDoor).
