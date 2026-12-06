# Autonomy levels

Each target repo has an autonomy level. The CLI enforces it, not the prompt.

| level | allows | refused |
| --- | --- | --- |
| L0 | read-only: the job may run and write files, but not commit | any commit, merge, push |
| **L1** (default) | branch and commit on the job branch | push, PR, commit or merge on main |
| L2 | L1 plus push of job branches and PRs (`orka push`) | commit, merge or push on main |
| L3 | L2 plus merge into main and push of main (`orka land`) | nothing |

## Where it lives

On orka's side, never in the target repo: `~/.config/orka/config.json` (or `$XDG_CONFIG_HOME/orka/config.json`, or `$ORKA_CONFIG_DIR/config.json`), keyed by the repo's real path:

```json
{ "repos": { "/home/olaf/projects/motion-lab": { "autonomy": "L1" } } }
```

```bash
orka autonomy                 # this repo's level and where it came from
orka autonomy set L2          # Olaf only: refused inside a job pane (ORKA_JOB set)
```

A repo with no entry is L1. orka never raises a level on its own.

## How it is enforced

- **orka commands.** `orka push <id> [--pr]` needs L2 (it pushes `orka/<id>` to origin; `--pr` also runs `gh pr create`). `orka land <id> [--push]` needs L3: it merges the job branch `--no-ff` into main in the primary checkout, runs `npm test` when the repo has a test script (twice before giving up), aborts the merge on a conflict or red tests, and with `--push` pushes main. Below the level they exit 1 with `orka: refused <action>: <repo> is at autonomy L1 (default); <action> needs L2 ...`.
- **Git in job panes and worktrees.** Each job worktree's own config sets `core.hooksPath=<repo>/.orka/hooks` (`extensions.worktreeConfig` plus `git config --worktree`, see `docs/backends.md`), for every backend. On hc and herdr (per-agent env) every orchestrator, worker and verifier pane also gets `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=<repo>/.orka/hooks`, so its git is guarded in the main checkout too; on a backend without per-agent env (t3) a commit through the main checkout is not guarded by orka (known gap). orka writes `pre-commit`, `pre-merge-commit` and `pre-push` there at `orka run` and `orka worker`. Each asks `orka autonomy check <action>` and then runs the repo's own hook of the same name (from its `core.hooksPath` in the local, global or system config, or `.git/hooks`), so husky and similar keep working. A commit on main counts as `commit-main`, a merge commit on main as `merge`, a push of `refs/heads/main` (or master, or origin's HEAD branch) as `push-main`.
- **Logged.** Every refusal with a job (from `ORKA_JOB` in the pane, the job whose worktree the command runs in, or the command's id) appends a row to `.orka/jobs/<id>/decisions.tsv`: phase `autonomy`, `refused <action>`, `repo at L1; push needs L2`, the hook and branch.
- **Prompts** state the level once, so agents do not try. The hooks are what enforces it.

Limits: a hook is a guard, not a sandbox. `git push --no-verify`, another `-c core.hooksPath`, or a fast-forward of main (no hook fires) get past it. The prompts forbid these; a jailbreak-proof boundary would need a separate git user or remote permissions.

## Orchestrator guard

The orchestrator is thin: it only communicates, delegates and tracks. It never edits product files or implements the goal. Every fix, even a failing gate, goes to a worker (`orka worker` or `orka steer`). There is no solo mode.

- **Claude lead.** The pane starts with a separate settings file, `context/claude-settings-lead.json`, with a PreToolUse hook that runs `lib/orchestrator-guard.mjs`. The hook refuses `Edit`, `Write`, `MultiEdit` and `NotebookEdit` on any path inside the worktree. Builder panes keep their normal settings.
- **Pi lead.** `context/pi-lead.mjs` loads the handoff extension plus `piGuardExtension`, which refuses the same tools. The pi path relies on pi's `tool_call` event.
- **Verifier pane.** It has its own guard in verifier mode (`context/claude-settings-verifier.json`, `context/pi-verifier.mjs`): it may write only the job's `results/` and `notes/` and the checks file / feature map. See [verifier.md](verifier.md#locked-in-code).
- **Allowed.** `orka worker`, `steer`, `status`, `digest`, `strategy`, `log`, `propose`, `review`, `done` and `reap`; read-only inspection; and `git commit` before `orka review`. The only file the lead writes is `<jobDir>/summary.txt`, which is outside the worktree.
- **Logged.** Each refusal appends a row to `.orka/jobs/<id>/decisions.tsv`: phase `guard`, decision `refused <Tool>`, result `refused`.

Like the git hooks, the guard stops a mistake. It is not a sandbox: it matches only those four tools, so it does not watch shell commands.

## orka chain

The old `~/bin/orca-chain` as a command. It runs `<state>/chain-queue` one job at a time:

```
# lines: NN [verifier-model]   (tasks/NN-*.md; the first line runs next)
16 haiku
17
```

Per task: wait for RAM and load (`ORKA_CHAIN_MIN_MEM_MB`, default 1200; `ORKA_CHAIN_MAX_LOAD`, default 6; `ORKA_CHAIN_ORCHESTRATOR_MODEL` / `ORKA_CHAIN_WORKER_MODEL` override the default models of chained jobs) → `orka new --no-gate` (the task file is the approved direction) + `orka run` → poll the job (`ORKA_CHAIN_POLL_MS`, default 60s; a webhook after 4h). What happens on a verifier pass is the repo's sign-off mode, `chain.signoff` in `.orka/config.json`:

| mode | on a pass |
| --- | --- |
| **auto** (default) | when the job reaches `review` (verifier pass, not stale): merge the job branch into main in the primary checkout (`--no-ff`, never force, never rewrite history; `npm test` when the repo has one), then sign off as orka (`job.signoff.by = "auto"`, a `review` row in decisions.tsv: `signed off by orka chain (auto)`), the orchestrator runs `orka done`, and any commit done added (spec lessons) is merged too. The next task starts from the new main. A merge conflict or a red test aborts the merge, leaves the job in `review` and stops the chain with a webhook (exit 2). |
| each | every job stops in `review` for `orka approve`; after Olaf's sign-off and `orka done`, the branch lands as far as the autonomy level allows (below) |
| end | a job in `review` does not block: it is listed in `<state>/chain-stack` and the next task's worktree starts from its branch (`orka new --stack-on <branch>`). When the queue is empty, one webhook lists every job waiting for review, oldest first; Olaf approves each |

Auto merges into main at any autonomy level: that is Olaf's decision for chains (2026-10-23), made by the CLI and never by an agent. `orka approve` from inside a job pane stays refused. Push follows the level:

| level | auto | each (after `orka approve` and `orka done`) |
| --- | --- | --- |
| L0, L1 | local merge into main, no push | keep the branch for review (logged to the job's decisions.tsv) |
| L2 | local merge into main, and `orka push <id>` pushes the job branch (no PR: it is merged) | `orka push <id> --pr` |
| L3 | merge, `npm test`, push main (`orka land` logic) | `orka land <id> --push` |

L0 jobs cannot commit, so there is nothing to merge.

The mode is chosen once per repo. `orka chain --signoff auto|each|end` sets and saves it. In a repo with no `chain.signoff`, `orka chain` asks on a TTY (`sign-off: each / end / auto [auto]`) and saves the answer. Without a TTY, or in a repo that already has jobs but no setting, it uses auto, prints one line saying so and how to change it, and saves it.

A failed job is retried once with its failure summary; a second failure skips the task. A failed land or push, or a failed `orka new`, stops the chain (exit 2, webhook). The chain no longer runs `orka cleanup` after each job: only an explicit `orka cleanup` sweeps other jobs, and `orka done` cleans its own. One chain per repo (`chain.lock` holds the pid). Files: `chain-current`, `chain-stack` (end mode), `chain.log` next to the queue. `--dry-run` prints the plan and changes nothing.

Not ported from the shell script: the global `pkill` of agent-browser Chrome and of `/tmp/orka-*` test watchers (they could hit another seat's jobs; `orka cleanup` reaps this repo's own browsers and orphans), and the orka-specific goal lines for tasks 14 and 15.
