# Review and sign-off

A job is not finished when the verifier passes. It waits for Olaf, and only his sign-off lets the orchestrator run `0xagent done`. The panes stay open while it waits, so he can still look at the work and ask for changes.

## The flow

1. **Review.** The verifier passed, the work is committed and `.0xagent/jobs/<id>/summary.txt` is written from the diff. The orchestrator runs `0xagent review <id>`. It refuses while the verifier verdict is `fail` or its pass is stale, and when summary.txt is missing. The job goes to `review`, decisions.tsv gets a `review` row, and the webhook (`.0xagent/secrets/finish-webhook.env`, if present) gets one POST:
   ```json
   {"job":"<id>","status":"review","branch":"0xagent/<id>","playbook":"feature","verifier":"...","kind":"review","title":"...","summary":"<summary.txt, up to 2000 chars>","question":"Sign off \"...\"? Approve the result: 0xagent approve <id>. Request changes: 0xagent steer <id> \"<what to change>\"."}
   ```
   `round` and `followUp` are added from round 2 on, as in the finish wake. The needs-input watcher stays quiet while the job is in review.
2. **Decide.**
   - `0xagent approve <id> ["note"]` is the sign-off. It records `job.signoff {round, at, note}` and prompts the orchestrator `Olaf signed off the result[: note]. Run 0xagent done <id> now.` The status stays `review` until `0xagent done`. If the orchestrator pane is gone or the prompt fails, the sign-off still stands and Olaf runs `0xagent done <id>` himself (approve exits 1 and says so).
   - `0xagent steer <id> "what to change"` is a change request. The job goes back to `running`, any sign-off is cleared, and the orchestrator makes the changes, runs the verifier again, rewrites summary.txt and runs `0xagent review` again.
   - `0xagent stop <id>` ends it.
3. **Done.** `0xagent done <id>` marks the job done, sends the finish wake and cleans up only this job: its browsers, servers, worker panes and its worktree (`git worktree remove`, never forced; a dirty worktree is kept and reported). The branch stays. Other jobs are never touched; old worktrees of past done jobs go only with `0xagent cleanup` ([cleanup.md](cleanup.md)).

## In 0xagent chain

`0xagent chain` decides sign-off per repo with `chain.signoff` ([autonomy.md](autonomy.md#0xagent-chain)). In `auto` (the default) 0xagent signs off a chained job itself once the verifier passed and its branch merged cleanly into main: `job.signoff.by = "auto"`. In `each`, every chained job waits for Olaf as above. In `end`, jobs wait in review without blocking the queue.

## What 0xagent done refuses

`0xagent done` needs a sign-off for the current round (`job.signoff.round == job.round`). Without one it exits 1:

- on a running job: `no sign-off from Olaf. Run 0xagent review <id> ... and wait for 0xagent approve <id>.`
- on a job in review: `no sign-off from Olaf yet; the job is in review, waiting for 0xagent approve <id>.`

Two ways out need no sign-off: `0xagent done <id> --give-up "<reason>"` (marks the job failed) and `0xagent stop <id>`. A follow-up round (a steer on a finished job) needs a new sign-off: the round-1 sign-off does not cover round 2.

## One verb, two meanings

`0xagent approve` acts on a job waiting for Olaf, and the job status says which approval it is:

| status | `0xagent approve <id>` | then |
| --- | --- | --- |
| `awaiting-direction` | approves the plan ([gate.md](gate.md)) | the orchestrator builds |
| `review` | signs off the result | the orchestrator runs `0xagent done` |
| anything else | exits 1 and names both | |

`0xagent status <id>`, `0xagent digest <id>` and `0xagent help` spell out which one applies: `gate: awaiting direction ... 0xagent approve <id> approves the plan`, `review: awaiting Olaf's sign-off ... 0xagent approve <id> signs off the result (then 0xagent done)`. `0xagent approve` is refused inside a job pane (`OXAGENT_JOB` set), so an orchestrator cannot sign off its own work.
