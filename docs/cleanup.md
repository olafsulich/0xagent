# Cleanup

Finished jobs must not pile up stale panes, but you may still want to give feedback to the orchestrator after `0xagent done`. So cleanup is delayed and split in two.

**Right away** on `0xagent done`, `0xagent stop` and the `failed` path of `0xagent run` (after the status is saved and the finish webhook delivered), 0xagent frees only what nobody can still use:

- the job's `agent-browser` sessions (`agent-browser --session <s> close`);
- dev or preview servers whose process cwd is inside the job worktree (never the 0xagent process or its ancestors; a process is treated as a server by a heuristic on its command line);
- the panes of finished workers and the verifier (the backend's pane close: on hc `terminal.kill` + `terminal.rm`, on herdr `herdr pane close <pane>`; for each worker pane recorded in `job.workers`).

- the worktree, on `0xagent done` only (see [Worktrees of done jobs](#worktrees-of-done-jobs)).

What was closed is stored in `job.cleanup` (`browsers`, `servers`, `panes`, `worktree`). The orchestrator pane and the Herdr workspace stay open. Records and branches are never deleted. One line is printed per thing closed:

```text
cleanup: closed browser 0xagent-1a2b3c4d-docs
cleanup: stopped server pid 4242 (node dev.mjs)
cleanup: closed worker pane <p> (w1)
```

**Later**, `0xagent cleanup [--dry-run] [--older-than 12h] [--cwd <repo>]` closes the workspace (`herdr workspace close`) of every job that is `done`, `stopped` or `failed`, not `keep`, and idle longer than the threshold. Idle is measured from the latest of the finish time, steers, verifier rounds and follow-up rounds, so a job you just steered is not stale. The threshold is `--older-than` (`30m`, `12h`, `2d`; a bare number is refused), else `"staleAfter"` in `.0xagent/config.json` (for example `"staleAfter": "6h"`), else 12 hours. A workspace is closed once; `job.workspaceClosed` records it. The same command also closes `0xagent-` prefixed `agent-browser` sessions of jobs that are not running and orphaned sessions whose owning process is dead. `--dry-run` prints `would close` lines, and `cleanup: nothing to close` is printed when there is nothing.

Only an explicit `0xagent cleanup` sweeps other jobs. `0xagent new` and `0xagent run` never do, and `0xagent done` cleans only its own job (above). There is no cron and no polling. In scripts and tests, wrap `0xagent cleanup` in `timeout` (for example `timeout 120 0xagent cleanup --dry-run`).

`0xagent cleanup --dry-run` lists every `would close`, `would kill` and `would remove worktree <path> (<size>, branch <branch> kept)` line, then `would free <size> of done-job worktrees`.

Sessions have deterministic names. The prefix is `0xagent-` plus the first 8 hex chars of `sha1(job.id)`. A worker's session is `<prefix>-<worker>`; `0xagent verify` uses `<prefix>-verify`; the verifier worker uses `<prefix>-verifier`. The rule is one `agent-browser` session per worker, named that way, never a shared or default one. 0xagent records the names it hands out on `job.browserSessions`.

`--keep` opts out of everything. On `0xagent done` and `0xagent stop` it skips the immediate cleanup for that call. On `0xagent new` or `0xagent run` it stores `keep: true` on the job, which skips immediate cleanup on every terminal path and exempts the job from the stale sweep. `--dry-run` on `done` and `stop` prints what would be closed.

## Leftover processes

Closing a pane does not stop a process that detached from it: a dev server started with `nohup` or `&`, a `tsx watch`, a `tail -f`, a test fixture. All of them carry the job's `OXAGENT_JOB` tag. `0xagent cleanup` kills every tagged process of a `done` or `stopped` job (not `failed`, not `keep`) once the job's workspace is closed, either earlier or by the same pass, with all its children (SIGTERM, then SIGKILL after 3 seconds). It skips a process that still runs under a Herdr pane, browsers (the browser sweep above owns those), 0xagent's own CLI processes (watchers have their own sweep), zombies, and 0xagent itself and its parents. The pass looks again after it closes the workspaces, so a pane process that was reparented on close is caught too. Each root gets one line, `cleanup: killed leftover pid <pid> (<job> <worker>: <command>)`, or `would kill` with `--dry-run`. Untagged processes are never selected.

## Claude scratch folders

Claude Code keeps a scratch folder for each working directory under `<tmpdir>/claude-<uid>/`, named after the path with every character other than a letter or digit turned into `-`. On this VPS `/tmp` is a tmpfs, so those folders hold RAM: one job's folder held 679 MB. `0xagent cleanup` removes the folder of a job's own worktree (under `.0xagent/worktrees/`) once the job is `done`, `stopped` or `failed`, not `keep`, and its workspace is closed (earlier, or by the same pass). At that point no pane of the job can still use it. The panes of a workspace closed in the same pass get 5 seconds to exit; a folder that a process still works in (cwd in the worktree or the folder) is kept and reported: `cleanup: kept Claude scratch <dir> (pid N still works in it: ...)`. Removal prints `cleanup: removed Claude scratch <dir> (<size>, <id>)` and records `job.scratchRemoved`; `--dry-run` prints `would remove`. A path longer than 200 characters is skipped, because Claude shortens those names. `OXAGENT_CLAUDE_TMP` overrides the root (tests point it at a sandbox). `0xagent done` never removes the folder, because the orchestrator pane stays open after it.

## Browser processes

Agents do not always use the named `agent-browser` session: Playwright scripts, `chrome-devtools-mcp`, and ad-hoc sessions start Chrome directly, and a detached daemon is reparented to init, so closing sessions by name alone leaked browsers. Every job pane now runs with `OXAGENT_JOB=<id>` (plus `OXAGENT_WORKER=<name>`, or `orchestrator`), and every browser it starts inherits that tag. 0xagent kills a job's tagged browser processes on `done`, `stop` and `failed`. `0xagent reap <id> [--worker <name>]` closes one worker's browsers mid-job without touching its pane, and the orchestrator runs it when a worker or the verifier finishes. `0xagent cleanup` also reaps tagged browsers of this repo's finished jobs. It never touches untagged processes, a running or queued job's processes, a `--keep` job's processes, or a job from another repo.

## Worktrees of done jobs

`0xagent done` removes the job's worktree with `git worktree remove` (never `--force`) once its servers and browsers are gone. The branch `0xagent/<id>` stays, so you can still look at it and merge it. Only `done` does this: a `failed`, `stopped`, `running` or `queued` job keeps its worktree, and so does a `--keep` job. A worktree with uncommitted changes is kept and reported (`cleanup: kept worktree <path> (N uncommitted changes; commit or discard, then 0xagent cleanup)`), so no work is lost; the orchestrator prompt says to commit before `0xagent done`. `0xagent cleanup` sweeps the worktrees of done jobs from the past the same way. Only a registered worktree under `.0xagent/worktrees/` is ever removed; `job.worktreeRemoved` records it, and `0xagent status` says `(removed <time>; branch kept)`.

A follow-up `0xagent steer` on a done job whose worktree was removed checks the branch out again at the same path before the message is sent.

## Shared dependencies

A new job worktree does not install its own `node_modules`. When the main checkout has a `node_modules` directory and the worktree's lockfile (`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock(b)`, `npm-shrinkwrap.json`; `package.json` when there is none) is byte-identical to the main checkout's, 0xagent links `node_modules` to the main checkout's. When the lockfile differs, it runs a real install in the worktree instead (`npm ci`, `pnpm install --frozen-lockfile`, `yarn install --frozen-lockfile` or `bun install --frozen-lockfile`; 10 minute limit, a failure is reported, not fatal). Lines start with `deps:` and go to stderr; `job.deps` records what was done.

This runs at `0xagent run` and again at every `0xagent worker`, so a link that went missing is relinked, a link that points nowhere is relinked (or, when the main checkout has no `node_modules` any more, replaced by a real install), and a worker that changed the lockfile gets a real install on the next worker start. A worktree `node_modules` that is a real directory is never touched. A symlink is not matched by `node_modules/` in `.gitignore`, so 0xagent adds `/node_modules` to the repo's local `.git/info/exclude` (never committed) when needed. Workers are told the dir is shared and to replace the link before changing dependencies. Removing a worktree unlinks the link first; the main checkout's `node_modules` is never deleted.

### Workspace repos

A workspace repo, one with `pnpm-workspace.yaml` at the root or `"workspaces"` in the root `package.json` (an array, or `{ "packages": [...] }`), never gets the link. Its packages need `node_modules` of their own (`apps/web/node_modules` and the like), and a root link alone leaves them missing or, worse, resolves a workspace package to the main checkout's code. So a workspace worktree whose root `node_modules` is not a real directory gets a real install, even when the lockfile matches main's. So does one whose root `node_modules` is real but incomplete (for pnpm: a workspace package with dependencies has no `node_modules`); the install then runs in place, and the real directory is never deleted. The install is `pnpm install --frozen-lockfile --prefer-offline` for `pnpm-workspace.yaml`, else the lockfile's command above (`npm ci`, `yarn install --frozen-lockfile`, `bun install --frozen-lockfile`; `npm install` with no lockfile). A link left from before (to main or anywhere) is removed first: an install run through it would rewrite the main checkout's `node_modules`. Installs run with `CI=true` and no stdin, so pnpm never waits on a prompt. Single-package repos keep the link.

To set a workspace worktree up your own way, put a shell command in `"worktreeSetup"` in `.0xagent/config.json`. 0xagent runs it with `sh -c` in the worktree root instead of the install (same 10 minute limit, same `CI=true`):

```json
{ "worktreeSetup": "pnpm install --frozen-lockfile --prefer-offline && pnpm -r build" }
```

It runs when the worktree has no real root `node_modules`, or (pnpm) a package still lacks its own, so it should leave both in place; otherwise it runs again at the next `0xagent worker`. A failing hook is logged (`deps: worktreeSetup failed (...)`), recorded in `job.deps`, and never fatal; `0xagent doctor --job <id>` reports it. `worktreeSetup` is ignored in single-package repos.

## Verifier Chrome

0xagent records the browser processes it sees for a job (pid, start time, worker, session) in `.0xagent/jobs/<id>/browser-pids.json`: at every `0xagent worker`, `0xagent status <id>`, `0xagent digest` and `0xagent reap`, and on every watcher poll. The needs-input watcher of a running job does the same on every poll (at most 30 seconds apart), and when the verifier writes a new `results/verifier.json` it kills that verifier's Chrome right away: the round is over. The verifier also ends each round with `0xagent reap <id> --worker <name>`, which records and kills every Chrome of its round (its pane stays open); the orchestrator reaps finished workers the same way, a new verifier round reaps the previous one, and `done`, `stop` and `failed` reap the whole job.

`0xagent cleanup` also kills Chrome whose owning job or pane no longer exists:

- a running job's worker or orchestrator pane is gone (recorded `closed`, or missing from `herdr pane list`), matched by `OXAGENT_WORKER` tag or session name;
- the `OXAGENT_JOB` tag names a job this repo no longer has, and the process (or its browser parent) runs with its cwd inside this repo's `.0xagent/worktrees/`;
- a recorded pid of a finished job or of a gone pane, when the process with that pid has the same start time (a recycled pid never matches) and is still a browser.

Nothing unattributed is ever selected, so a Chrome 0xagent did not start is never killed. To look for leftovers, use a bracketed pattern so `pgrep` never matches its own shell: `pgrep -af '[a]gent-browser-chrome'`.

## Memory guard

Before `0xagent worker` starts a worker or verifier pane, it reads `MemAvailable` from `/proc/meminfo` and counts 0xagent's own live panes on the host: pane shells started by the Herdr server that carry the `OXAGENT_JOB` tag, from any repo. Olaf's other Herdr panes do not count. When `/proc` cannot be read, it counts the panes this repo's running jobs hold. It also reads memory pressure: `some avg10` in `/proc/pressure/memory`, the share of the last 10 seconds in which some task waited for memory. When memory is below the limit, the pane count is at the limit, the pressure is over its limit, or earlier starts are already waiting, it queues: one file per waiting process in `.0xagent/queue/`, oldest first, and polls until there is room and it is first in line. Past the wait limit it refuses with exit 1 and tells the orchestrator to try again later. A waiter killed by its caller's timeout leaves the queue. Every queue, start and refusal is a `memory-guard` row in `decisions.tsv`. `0xagent status` prints `host: memory <N>MB available (pressure <N>%), live panes <N>, queue <N> (guard: min <N>MB, max <N> panes)` and one `queued:` line per waiting start. Panes are still never closed mid-job: the guard only delays starts.

`0xagent status` also prints `job memory: <job> [<status>] 1.2G (w1 700M, verifier 500M), ...`. That is the memory of every process tagged with the job, from any repo, summed per job and per `OXAGENT_WORKER`, largest first, the top three. A job of another repo shows no status. `0xagent status <id>` shows only that job. The figure is PSS from `/proc/<pid>/smaps_rollup` (VmRSS when that cannot be read), so memory that Chrome processes share is split between them instead of counted once per process. When the guard queues a start or refuses it for low memory, and when `0xagent doctor` warns about memory, the message names the finished jobs of this repo that still hold memory (`finished jobs still hold 1.2G (<id> [done] 1.2G); timeout 120 0xagent cleanup --dry-run --older-than 0s lists what closing their workspaces frees`). Nothing is closed for you: you decide.

Memory is the primary limit: a start is refused while `MemAvailable - perPaneMb < minAvailableMb`, that is, while one more pane would cross the floor. `perPaneMb` defaults to 600 MB, above the 300-500 MB PSS a claude pane with its tools holds in the `job memory` data. The pane count (`maxPanes`) is only a secondary backstop. Done worker and verifier panes and panes of finished jobs are not counted (the counting predicate is wired in `bin/0xagent.mjs`), so idle panes no longer stall starts while RAM is free. Done panes are never closed while the job runs; they close on `0xagent done` or `0xagent stop`.

Limits (`"memoryGuard"` in `.0xagent/config.json`, env wins):

| Setting | Env | Default |
| --- | --- | --- |
| `minAvailableMb` | `OXAGENT_MIN_MEM_MB` | 1024 |
| `perPaneMb` (memory one more pane is assumed to need) | `OXAGENT_PANE_MB` | 600 |
| `maxPanes` (secondary count cap; 0 turns it off) | `OXAGENT_MAX_PANES` | 40 |
| `maxMemPsi` (percent; 0 turns it off; without PSI it never blocks) | `OXAGENT_MAX_MEM_PSI` | 10 |
| `wait` | `OXAGENT_GUARD_WAIT` | `8m` |
| `poll` | `OXAGENT_GUARD_POLL` | `15s` |
| `enabled: false` | `OXAGENT_MEMORY_GUARD=off` | on |

There is no disk guard; the VPS agent owns disk.
