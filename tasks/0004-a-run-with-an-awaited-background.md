# A run with an awaited background command is waiting, not failed

Status: done
Created: 2026-12-19
Updated: 2026-12-21
Owner: 0xagent:r20261219145753186wdl9

Seen in ai-course on 2026-12-18/19, at least six times in one night (tasks 0120 twice, 0099, 0127 twice, 0086). A lead starts 'git push' or '0xagent pr'; the pre-push gate runs about 18 minutes as a background command; the lead's turn ends while it waits. onSettled in src/runs.ts nudges once, the lead answers 'waiting on the pre-push gate (background task ...)' and ends its turn again, and the run is marked failed with 'ended without finish' (runs.ts, the block after the nudge). The T3 thread is still alive, wakes when the gate reports and carries on, but 0xagent no longer tracks it: it cannot spawn a verifier or open a PR, the front door is told the lead failed, and a restarted lead then collides with the live one in the same worktree (e2e ports, HEAD moving under the gate). When the old lead later calls finish, 0xagent also stops the replacement lead ('the task's lead finished'). What should become true: (1) a run whose T3 thread has a pending awaited background task (t3 thread read: pendingBackgroundTasks[].awaited) is allowed to rest, like a run waiting on its children, an open ask or an open PR; a stall is reported only after a generous limit. (2) A late finish from a run already marked failed does not stop a newer live lead of the same task. (3) Answering an ask does not commit to the task branch while that task's push or gate is running (the notes commit moved HEAD and the gate refused the push); queue the note until the push ends. Related: 'task start' leaves an empty worktree and a T3 project behind when 't3 project add' times out, and both then block the next start; two planners filing drafts at the same time were given the same task number (0157) and one file replaced the other. Proof: tests in runs.test.ts for each case.

## Notes

More evidence from ai-course tasks/0119 (2026-12-19 01:45): two verifiers marked failed (r202612182354307626026, r20261219001443268py30) kept running because T3 keeps their sessions alive and resumes them. They ran plant tests in parallel in the task's worktree and rewrote node_modules links into /tmp plant copies, which blocked the lead's push at check:install. '0xagent stop' answered 'nothing to stop', so the lead had to kill their processes by hand. So (4): marking a run failed must also interrupt its T3 session (or stop must still reach it), otherwise failed runs keep changing the worktree unseen.
Also (ai-course, 2026-12-19): the tier is computed from files that came in by merging main into the task branch, not from the PR's diff against main. PRs #147 (0076, player only) and #148 (0086, api http and ports) were raised to oneWayDoor although their diffs touch no oneWayDoor path, so they wait for Olaf for nothing. The tier should be computed from the diff against the merge base with main.
2026-12-19, from the agentic-engineers night: (1) a builder marked failed (r20261219044411457eqh3) was resumed by T3 and kept queuing 'db:start; verify; db:stop' in the lead's worktree; a run marked failed should also be stopped in T3, not only marked. (2) pipeline.ts deliver(...'needs your merge') is re-sent on every PR check with no dedupe.
PR https://github.com/olafsulich/0xagent/pull/7 (tier extends: changes when every project's runs are marked failed and stopped, and how the tier and notices are computed; reversible by revert, no oneWayDoor path).
Parked 2026-12-19 18:15 for task 0189 (front door). Where it stopped: all work is committed and pushed. PR #7 (https://github.com/olafsulich/0xagent/pull/7, tier extends) has the verifier's PASS and the reviewer's PASS at 992507e and waits for Olaf's merge. No Worker is running and none will start. Nothing is left to build. Follow-ups are in the PR body (closeTask does not stop sessions; unregistered gates are still nudged, then failed). Note: a run with an unreadable T3 session is now held and reported once at 45 min instead of being failed (reviewer's non-blocking point).

## Result

PR #7 merged

PR: https://github.com/olafsulich/0xagent/pull/7
