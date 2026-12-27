# Phase 1 PR #2: generic depends_on auto-start queue + /proc/pressure/cpu some avg

Status: done
Created: 2026-12-27
Updated: 2026-12-27
Owner: 0xagent:r20261227182321249co64

## What

Phase 1 PR #2: generic depends_on auto-start queue + /proc/pressure/cpu some avg60 gate.

Goal: a ready task that declares prerequisites starts by itself once all of them are done (their PR merged), and new task/lead starts wait while the machine's CPU pressure is high, instead of failing or needing a manual start. One cohesive change on one task branch, based on main after PR #13 (merge 625dc5a).

HARD BOUNDARY: the core stays a lean, fully generic orchestration engine. Zero hardcoding of any project's specifics (no branch names, file names, migrations, nightly, lock files, product categories) in src/ or templates. Everything repo-specific is declared in 0xagent.json. Who depends on what is decided by planning/the project and written on the task; 0xagent only stores and enforces it.

Scope:
1. Depends header (src/tasks.ts). Task files already carry a header line "Depends:" (e.g. "Depends: -" when none; see tasks/0010). The header parser already exposes doc.header, but nothing reads Depends today. Parse an optional "Depends:" listing prerequisite task refs (comma or space separated; "-", empty or missing means none). Accept "depends_on" as an alias only if cheap. Keep backward compatibility: tasks without it behave exactly as today. Expose the parsed list on the task source's task object so other sources (command/github/linear) can leave it empty.
2. CPU pressure reader (src/resources.ts). Add a reader for /proc/pressure/cpu returning the "some avg60" percentage. Return null (and never block) on non-Linux, when the file is missing or unreadable, or when it cannot be parsed. Make the path/reader injectable for tests.
3. Config (src/config.ts). Add an optional generic setting for the CPU pressure ceiling, e.g. maxCpuPressureSome60 (default 70; a value that disables the gate, such as null/0, is fine if documented), validated. minFreeMb is currently a top-level key; do not rename it. Add an optional max concurrent live leads/tasks limit only if none exists (swarm has its own max; do not break it). Document the new keys in README or docs/design.
4. Gate starts (src/runs.ts tryStart, next to the minFreeMb check around line 218, and the queued-run loop in watchOnce around line 626). When CPU pressure some avg60 is at or above the threshold, leave the new lead/task start queued instead of starting it, emit a clear event (e.g. run.waiting-for-cpu with the measured value and the threshold) once per wait rather than every tick, and retry on later watcher ticks. Never mark the task or run failed because of CPU pressure. Keep the existing memory gate behaviour.
5. Auto-start (watcher loop in src/runs.ts watchOnce, src/start.ts startTask, src/swarm.ts). On watcher ticks, find tasks that are ready (not draft, not active, not done) and carry Depends whose prerequisites are all done (merged), and start them through the normal startTask path, subject to the CPU pressure gate, the memory gate and any concurrency limit. Do not start drafts, tasks already started, or tasks with an unmet or unknown dependency; if a dependency failed, leave the task waiting and record it once. Record the start as an event (e.g. task.autostarted with the dependencies). Auto-started tasks keep the door of... no door inheritance requirement; origin may be recorded as the watcher. Make sure a task is not started twice across ticks.

Done when:
- Unit tests cover: Depends parsing (missing, "-", single, multiple refs) and unmet vs met dependency gating; the /proc/pressure/cpu parser (normal, high pressure, missing/unreadable file returns null); the CPU gate deferring a start without failing it and starting it on a later tick once pressure drops; the auto-start tick starting a ready task once all Depends are done and CPU/memory allow, and not starting it while a dependency is open.
- npm test and node src/cli.ts template lint are green.
- grep of src/ and templates/ shows no project-specific names added.
- Do not merge to main; merging follows the risk tier and waits for Olaf where the tier requires it.

## Done when

- (the lead turns this into an agreement first)

## Notes

PR https://github.com/olafsulich/0xagent/pull/14 (tier extends: Changes the watcher's behaviour in the core engine: it starts tasks by itself and defers lead starts on CPU pressure. Reversible through config, with no data migration, so not a one-way door.).

## Result

PR #14 merged

PR: https://github.com/olafsulich/0xagent/pull/14
