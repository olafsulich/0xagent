# Close merged PRs when the worktree is gone, and alert on silent stalls

Status: done
Created: 2026-12-13
Updated: 2026-12-14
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

## Notes

Q (q20261214003454351zusj): Merge the watcher fix (tasks/0001, branch 0xagent/tasks-0001-close-merged-prs-when-the at 836aeae) into main with --no-ff? Options: ship) Merge, push main to GitHub, and restart the running watchers so the fix takes effect (the ai-course watcher should then close its merged PRs itself) (recommended); merge) Merge locally only; no push, no watcher restarts; hold) Do not merge yet. Why: The task's merge policy needs your yes for this tier (extends: it changes watcher behaviour). Running watchers keep the old code until restarted, so a merge alone leaves the 4 ai-course PRs open. Main also has 2 unpushed local task commits (ce9c060, 33f8690) that a push would publish to the public repo.
A (q20261214003454351zusj, cli): ship

## Result

Merged (d2cd0f4, --no-ff, on Olaf's yes), pushed to main, and both running watchers (0xagent, ai-course) restarted on the new code.
Live proof: the ai-course watcher closed its 4 stuck merged PRs (#110, #113, #114, #117; tasks 0091, 0085, 0097, 0070) within 25 seconds, with no forge errors.
Tests: 110/110 on merged main, template lint clean; verifier and reviewer PASS at 836aeae. The two alerts (5 failed PR reads; over 15 min waiting for input) are proven by tests and the real CLI on scratch repos, not yet by a live incident.
Not fixed, possible follow-ups: an alert whose push fails stays in the inbox and is not retried; gh has no timeout, so a hung gh still stalls the watcher silently; rare races where a late settle event can nudge or wrongly fail a run (reviewer findings 1-2), or a PR is replaced during the check (3); two input requests pending at once can leave the second untold. Seen live and older than this change: spawn and the watcher can both start the same queued run (r20261214065918662cmxj logged two starts; the T3 request key is shared and the run has one session handle). The 4 closed tasks' T3 projects stay open because archiving was denied (capability_denied); '0xagent t3 login' is the known fix.
