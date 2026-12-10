# Pane hygiene

Every 0xagent pane is a Claude process (about 600 MB). Panes of a finished job help nobody, so they are closed when the job ends, they do not count toward the pane cap, and `0xagent cleanup --check` reports any that were left.

**Hard rule:** 0xagent never closes a worker, verifier or orchestrator pane while its job runs. A close happens only when the job is `done` or `stopped`, or through an explicit `0xagent cleanup`. Closing a running job's pane would kill its notifications.

## The orchestrator pane closes on done and stop

`0xagent done` and `0xagent stop` save the final status, send the finish webhook and wake, free browsers, servers, worker panes and the worktree, and then close the orchestrator pane as the last step:

- hc: `hc kill <terminal>`, then `hc rm <terminal>` (the pane leaves the Herdr app too);
- herdr (deprecated): `herdr pane close <pane>`.

The status is on disk before the first call. `0xagent approve` never closes anything itself: it records the sign-off and prompts the orchestrator to run `0xagent done`, which closes the pane. A job that ends `failed` keeps its pane; `0xagent cleanup` closes it.

- **Idempotent.** A second `done` or `stop` prints `already <status>` and does nothing. A pane that is already gone is logged (`orchestrator pane already gone: <pane>`) and is not an error.
- **Record.** `job.cleanup.orchestrator` holds `{ pane, at, how }` with `how` one of `closed`, `already gone`, `closed (cleanup)`, `deferred` or `not closed`. A `not closed` record keeps the pane id under `failedPane`, and `0xagent cleanup` tries again.
- **`--keep`** on `done` or `stop` (or a job made with `--keep`) leaves the pane open. `--dry-run` prints `would close orchestrator pane <pane>`.
- **From the job's own pane.** The orchestrator runs `0xagent done` in its own pane, so closing it ends the running command. When `OXAGENT_JOB` names this job, 0xagent prints `closing orchestrator pane ... when this command ends`, writes the record first and starts a detached `0xagent _closepane <id> --pane <pane>` that waits 1.5 s and then closes the pane.
- **t3 jobs** have threads, not panes: they are settled as before and no pane is closed.

A `done` job's orchestrator no longer takes follow-up steers (`0xagent steer` / `0xagent wake` need the pane); start the follow-up with a new job.

## The pane cap counts only live panes

The memory guard (see [cleanup.md](cleanup.md#memory-guard)) counts 0xagent-tagged pane shells in `/proc`. A pane does not count when it is **done**:

- its job is known to this repo and its status is `done`, `stopped` or `failed` (`running`, `awaiting-direction` and `review` are live); or
- it is a worker or verifier pane whose worker finished: the worker is `closed` or `retired`, or its result file is written and the agent is not `working` or `blocked`.

An orchestrator pane of a live job, a worker with no result yet, and a pane of a job this repo does not know always count. Done panes are not closed by this rule; they only stop blocking new starts. Without `/proc` the count falls back to the job records with the same rule. `0xagent status` shows the count and the guard (minimum free memory, per-pane memory, pane cap, default 40).

## `0xagent cleanup --check`

```
0xagent cleanup --check [--idle-minutes 30] [--cwd <repo>]
```

Read-only. It closes, kills and writes nothing. Exit 1 when anything is found, 0 when clean. Sections:

| Section | What it lists |
|---|---|
| panes of finished jobs | panes a `done`, `stopped` or `failed` job still has open (orchestrator, workers, verifier, orchestrators replaced by a handoff). A `--keep` job is skipped. |
| 0xagent-tagged panes not tied to any known job | `/proc` panes tagged `OXAGENT_JOB` whose job record is found nowhere: not in this repo and not in any repo the pane's cwd walks up to (`<repo>/.0xagent/jobs/<id>.json`). Reported by pid, never closed. A pane whose record sits in another repo belongs to that repo's job, whatever its status. |
| orchestrators idle over N min with an unread worker result | the orchestrator of a `running` job, idle longer than N minutes (`job.updated` and the other activity times), while a worker result file exists that `job.wakes` has no entry for. |
| worktrees and merged branches of finished jobs | a worktree that still exists for a finished job, and a job branch already merged into the main branch. An unmerged branch is the job's result and is not listed. |
| not 0xagent's (owned by another tool) | panes the backend lists that no job of this repo names. They do not make the check exit 1. |

The idle limit is `--idle-minutes N`, else `"hygiene": {"idleMinutes": N}` in `.0xagent/config.json`, else 30.

```json
{ "hygiene": { "idleMinutes": 30 } }
```

A running job's worker or verifier pane is never listed.

## `0xagent cleanup`

Plain `0xagent cleanup` does what [cleanup.md](cleanup.md) describes and, in addition, closes the panes `--check` lists under "panes of finished jobs": orchestrator, workers, verifier and old orchestrators of every `done`, `stopped` or `failed` job that is not `--keep`. It records each close on the job (`job.cleanup.orchestrator`, `worker.closed`), so a second pass finds nothing. A running job is never touched. `--dry-run` lists `would close ...` lines.

Panes under "not 0xagent's" are never closed, unless you pass `--include-unowned`. **Unowned must be proven, not assumed.** That flag closes a backend pane only when ALL of these hold:

- no `OXAGENT_JOB`-tagged process runs in the pane's cwd, and every tagged process's cwd is readable (an unreadable `/proc`, or a tagged process whose cwd is unknown, proves nothing);
- the pane's cwd, from the backend's own listing, does not walk up to any directory that holds `.0xagent/` (a repo, or a worktree under its state dir);
- its pane id or terminal address is named by no job record (`job.pane`, `job.lead`, `workers[].pane`, `retiredLeads[].pane`) of this repo, of any repo in the repo registry (below), or of any repo found by those walk-ups and by tagged panes;
- its terminal name is not 0xagent's: `j<job id>` leads or a worker name of a known job.

Missing data (cwd unknown, `/proc` unreadable, listing failed, repo registry unreadable) means *not* unowned. A pane that fails a proof is kept; `cleanup --include-unowned` prints `kept pane <id>: not proven unowned (<why>)` and `cleanup --check` lists it under "cannot be attributed". It also closes nothing while a tagged pane has no record anywhere. Use the flag only when you know nothing else, such as Olaf's own panes, is open in that backend. 0xagent-tagged panes of unknown jobs are reported by pid only and are not closed by any flag.

**One guard for every close.** Each pane close in cleanup (finished-job panes, unowned panes, worker and old-orchestrator panes on done/stop, the orchestrator pane and its detached `_closepane`, duplicate workers that never started) goes through `mayClosePane` (`hygiene.mayClosePane`, record read fresh from disk). It refuses, and logs `cleanup: refused to close pane <id>: ...`, a pane whose attributed job is not done, stopped or failed (running, review, awaiting-direction, queued, anything else), or that any such job of any known repo names. `sweep` closes a stale workspace only after re-reading the job record, when no unfinished job of this repo, a registered repo or a tagged pane's repo shares the workspace id, when the pane listing is readable and says which pane is in which workspace, and when every pane in the workspace is recorded as that done job's own and named by no unfinished job. An unreadable listing, or a pane nobody can vouch for, keeps the workspace open (`refused to close workspace ...`). Leftover-process kills re-read the job status too.

Panes of a done, stopped or failed job of another repo (found through the same tag and cwd attribution) are listed under "panes of finished jobs", and plain `0xagent cleanup` closes them and updates that job's record. Panes of another repo's running job are neither reported nor closed.

## The repo registry

A pane's own data (tag, cwd, name) does not always lead to the repo that owns it, so 0xagent keeps a per-user list of its repos. Every 0xagent command that opens a repo (`0xagent new`, `run`, `worker`, `status`, the watcher, `cleanup` itself) adds it, so a repo with a running job is registered as soon as anything in it runs. Cleanup (`--check`, plain, `--include-unowned`) loads the job records of every registered repo that still exists, besides the walk-ups and tags, and a pane named by any of those records is owned.

- **Where:** one file per repo (`<sha1 of the path>.json`, `{ "repo", "at" }`) in `$XDG_STATE_HOME/0xagent/repos/`, else `~/.local/state/0xagent/repos/`. `OXAGENT_REPOS_DIR` overrides the directory; the tests set it. Under `node --test`, nothing is registered unless `OXAGENT_REPOS_DIR` is set.
- **Concurrent writers:** each entry is written to a temp name and renamed into place, and registering is idempotent, so two commands registering at once keep both repos.
- **Entries for repos that are gone** are skipped and removed when read.
- **Unreadable registry** (the directory cannot be read, or an entry is damaged): `--include-unowned` closes nothing and says `cannot read the repo registry; unowned panes left alone`; `--check` lists every unnamed pane under "cannot be attributed". A missing directory is an empty registry.
- **Limit:** a repo in which no 0xagent command has run since the registry existed is not in it. `--include-unowned` can then close an untagged pane of that repo when the pane's cwd is outside every 0xagent tree. 0xagent tags every pane it starts and registers every repo it runs in, so this needs an 0xagent pane that lost both. A tagged pane, a pane whose cwd walks up to the repo's `.0xagent/`, and a pane named by a registered repo's record are all protected.

## One attribution for check, dry-run and cleanup

`0xagent cleanup --check`, `--dry-run` and plain `0xagent cleanup` find other repos the same way: tagged panes (cwd walks up to a job record), the registry, and the cwd of every listed pane walking up to a directory with `.0xagent/`. The listing comes from the backends of this repo's jobs and from the backend a new job here would use, so a repo with no job of its own still finds other repos' panes. Every job record of those repos is attributed, and every pane role (orchestrator, worker, verifier) is handled alike. Whatever `--check` lists under "panes of finished jobs" is what `--dry-run` says it would close and plain cleanup closes, each through `mayClosePane`; a pane that guard refuses is not listed as stale. The panes of another repo's running job are neither listed nor closed.
