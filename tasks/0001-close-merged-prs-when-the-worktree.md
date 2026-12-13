# Close merged PRs when the worktree is gone, and alert on silent stalls

Status: active
Created: 2026-12-13
Updated: 2026-12-13
Owner: 0xagent:r202612132345010599pow

# Close merged PRs when the worktree is gone, and alert on silent stalls

Kind: bugfix

## What

The watcher can leave merged PRs unclosed and stall silently. When a task's worktree has been removed, the PR check fails forever and never alerts. A run waiting for input is never reported. Fix both so merged tasks close and a stall is told once.

## Spec

**Bug.** In `src/pipeline.ts` `checkPrs` (around line 282), the forge (`src/forge.ts`) runs `gh` with the task worktree as cwd. When the worktree has been removed, Node throws `spawnSync gh ENOENT`, which is logged as `forge.error`; the PR is treated as still open and retried every tick with no alert. In ai-course this left 4 merged PRs (#110, #113, #114, #117; tasks 0091, 0085, 0097, 0070) unclosed, with about 1,280 `forge.error` rows in `.0xagent/events.jsonl`.

**Fix 1.** When the worktree is missing, run `gh` from the repo's main checkout (or pass `--repo`), so merged PRs close normally. The error message should name the real cause (missing cwd) instead of "gh ENOENT".

**Fix 2.** Repeated forge failures for one PR (for example 5 in a row) produce exactly one delivered alert per incident, not one per tick.

**Fix 3.** A run that stays in `needs-input` for more than 15 minutes produces exactly one delivered message, through the existing router. `run.needs-input` is on the never-tell list in `src/attention.ts` (around line 11), and the existing `stall` rule (around line 38) is never emitted. Wire it in without spamming: one message per incident.

## Acceptance

- AC-T1: a test covers a merged PR whose worktree is gone: it closes normally.
- AC-T2: a test covers the forge-failure alert: repeated failures for one PR give exactly one delivered alert per incident.
- AC-T3: a test covers the needs-input stall: a run in needs-input for more than 15 minutes gives exactly one delivered message per incident.
- AC-T4: `npm test` is green and `node src/cli.ts template lint` is clean.
- AC-T5: the change sits on its own branch.

## Merge policy

0xagent repo work merges straight into main with `--no-ff` (no GitHub PR). Merging needs Olaf's explicit yes unless the risk tier lets it auto-merge. Never force-push.

## Out of scope

Don't run anything against ai-course state and don't close the ai-course tasks by hand. The fixed watcher closes them on its own.
