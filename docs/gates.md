# Static gates

Before every verifier round, 0xagent runs the repo's cheap static checks itself in the job worktree. A red gate never costs a verifier agent, and the verifier no longer spends its round rerunning `npm test`.

## Which gates

- **`"gates"` in `.0xagent/config.json`** (per repo): a list of shell commands, run in order in the worktree, e.g. `["npm run lint", "npm test"]`. It replaces detection. `"gates": false` turns gates off.
- **Otherwise, `package.json` scripts**, fast ones first: `typecheck`, `type-check`, `lint`, `format:check`, `check`, `test`.
  - Oxlint/oxfmt setups are covered by these names (`"lint": "oxlint"`, `"format:check": "oxfmt --check"`, `"check": "oxlint && oxfmt --check"`).
  - The command is `<pm> run <script>` (`<pm> test` for test). The package manager comes from the lockfile: pnpm, yarn, bun, else npm.
  - npm's placeholder test (`echo "Error: no test specified" && exit 1`) is skipped.
- No package.json and no config means no gates: `0xagent worker` prints `gates: none (...)` and the verifier starts as before.

Limits: `"gateTimeout"` per gate (default `10m`) and `"gateBudget"` per round (default `20m`) in `.0xagent/config.json`. Each gate runs under GNU `timeout`, which makes it a process group and signals the whole group on timeout. Afterwards the group gets SIGTERM and then SIGKILL, so a test server or watcher a gate started does not outlive it. A process that starts its own session escapes this; `0xagent cleanup` still finds dev servers inside the worktree.

## A gate round

`0xagent worker --job <id> --name verifier --role verifier --task "..."` runs, in order:

1. Every gate, output to `.0xagent/jobs/<id>/results/gates/round-N/<name>.log`.
2. For a gate that failed: the same command once at `job.baseCommit`, in a temporary detached worktree (node_modules linked like a job worktree, removed afterwards). If it fails there too, it is `preexisting`: a warning, not a block. The base result is cached per `(baseCommit, command)` in `.0xagent/gates-base.json`, so a broken script on main is proved once, not every round.
3. A gate that failed only on the branch, or timed out, blocks. No verifier pane starts, `0xagent worker` exits 1, and it prints `gates round N: FAIL; no verifier started.` followed by each failing command, its exit code, log path and last 20 lines. The orchestrator routes that output to the owning builder and runs the same verifier command again later; the gates run first every time.
4. All green: the verifier starts. Its prompt says the gates already ran (see the digest) and not to rerun them.

Recorded:
- `results/gates/round-N.json`: every gate's command, status, exit, time, tail and base result;
- `job.gates {rounds, verdict, history: [{round, verdict, failing, warnings, accept, evidence, skipped}]}`;
- a `gate` row in `decisions.tsv`;
- `gates: round N fail blocking=test; no verifier started ...` plus each blocking gate's tail in `0xagent digest`, and `gates: round N <verdict>` in `0xagent status`.

A gate step (acceptance included) that did not run, e.g. because the round budget was spent, has status `skipped`. Each one goes into that round's history entry as `skipped: [{gate, why}]` (omitted when none). Gates run before the verifier, so the verifier cannot see what they skipped; 0xagent adds the latest round's skipped steps to `job.verifier.notRun` (`source: "gate"`). The verdict line then reads `verified by verifier: pass, 1 check NOT run (npm test), round 3`, and the digest's gate line adds `skipped: npm test`. A skipped gate never blocks or turns a pass into a fail.

Gate rounds are counted apart from verifier rounds: a red gate does not use up a `--max-rounds` round and does not count toward a stall.

## Builders run the gates too

The gate round above stays the authority. Builders run the same gates first, so a red gate is caught by the worker that caused it:

- **The brief:** at `0xagent worker` time a builder's brief gets a GATES block listing the exact commands, from the same detection (`"gates"`, else package.json scripts; `"gates": false` or none found means no block). Each command is wrapped as `timeout -k 5 <gateTimeout> sh -c '<command>'`, and the brief says to run them one at a time, never in parallel or in the background. Research workers (name starting with `research`, or a task carrying the research report block) and the verifier get no block.
- **The rule:** run every gate in the worktree before writing the result. A failure in a file inside the builder's SCOPE is its own: fix it and rerun. A failure in a file outside its SCOPE belongs to another worker sharing the worktree: do not edit it, report it. Rerun until its own files are green or the TIMEBOX ends.
- **The record:** `results/<name>.json` gets `"gates": [{"cmd", "ok", "ownFailures", "otherFailures"}]` (file lists, at most 5 each, no logs). `0xagent digest` shows one line under the worker: `gates: npm run lint ok, npm test RED (own 1, other 0); own gates red: not done, steer it back`. A result without the field (an older worker) shows no line.
- **The orchestrator:** a builder that reports its own gates red is not done; the orchestrator steers it back with `0xagent steer --to <worker>`.

## Acceptance by gate

When a job's whole acceptance is one command, a verifier agent would only rerun it. In that case:

- **When:** the verifier `--task` has one ACCEPTANCE item and it is one backticked command (`ACCEPTANCE: \`npm test -- dark\` passes`), or the orchestrator passes `--accept "<command>"`.
- **On a pass:** after green gates, 0xagent runs the command with the same limits. On exit 0 it writes the round itself as `results/verifier.json` `{"name": "gate", "by": "gate", "verdict": "pass", "round": N, ...}` and starts no pane. `0xagent status` and the finish payload say `verified by gate: pass, round N`.
- **On a failure:** it blocks like a gate (no base check: acceptance is about this job's change).
- **UI jobs** (`jobType: ui`) always get the verifier.

`0xagent worker ... --role verifier --dry-run` prints the gates it would run and whether the acceptance would be decided by gate.
