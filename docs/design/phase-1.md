# 0xagent phase 1: plan

Started 2026-12-11. Design: [factory.md](factory.md). Phase 1 = core + T3 + local tasks. **Exit: three ai-course tasks merged through 0xagent, with at most one message to the front door per task plus real asks.**

The new code lives in `src/` (TypeScript, run directly by Node 24's type stripping, zero runtime dependencies). The exit test passed on 2026-12-11 and `0xagent` now runs `src/cli.ts`. The old CLI (`bin/`, `lib/`, `test/`) was deleted the same day.

## Milestones

| # | Milestone | Done when |
|---|---|---|
| M1 ✅ | **Foundation, no agents:** paths and atomic files, config + model resolution, templates + prompt layers (`template list/show/lint`), the store (runs, events, asks), the version stamp, local task source (six calls, commits to `main` with an outbox), rules-only attention router, CLI skeleton | unit tests pass; `0xagent template show lead` prints an assembled prompt; `ask`/`answer` round-trip on a scratch repo |
| M2 ✅ | **T3 runtime:** a session per Worker with provider + model from config, built-in subagents denied, Gate / Steering / Finish-check hooks, run state from T3 events, resources tagged per run, `sweep`, memory-gated start | a scratch task spawns a lead and a builder on T3, both end, nothing is left running |
| M3 ✅ | **Pipeline:** `task new` → lead; lead tools `spawn`, `claim`, `ask`, `tell`, `pr`; verifier with `independent` model; PR body = aggregated report; merge policy by tier; done on merge | a composes-tier ai-course task goes from `tasks/NNNN` to a merged PR without a message to Olaf |
| M4 🟡 CLI door and MCP built, pushed awareness not built | **T3 front door:** `0xagent mcp` (task new/status/steer, asks, answer), delivery to the last-used door, pending asks injected at session start, `capabilities` + pushed awareness | Olaf runs a task from a T3 session and answers an ask there |

## Decisions taken while building

- **Config is JSON, not YAML** (`0xagent.json` in the repo, `config.json` in `~/.config/0xagent/`), with `//` comments allowed. YAML needs a parser dependency; JSON does not. The design's examples translate one to one.
- **Template format** is the same as ai-course task files: an H1, `Key: value` header lines, then the body. No YAML front matter.
- **Project overrides live in a committed `0xagent/` folder** (`0xagent/principles.md`, `0xagent/templates/<name>.md`), not in `.0xagent/`, which is gitignored run state. Search order: project, then user (`~/.config/0xagent/`), then built-in. An override replaces the whole template.
- **`Grants` is separate from `Can`.** A lead cannot edit product files but must start builders that do, so narrowing compares a child's `Can` and `Grants` with the parent's `Grants`.
- **Without the decision model (phase 1), an unmatched question goes to Olaf.** The lead's template tells it to answer from the project's documents first, so what reaches Olaf has already been filtered once.
- **Delivery in M1 is `.0xagent/inbox.jsonl`.** Front-door adapters read it in M4.
- **State always lives in the primary worktree.** The CLI resolves `mainWorktree()` first, so a Worker calling from `.0xagent/worktrees/<task>` writes the same runs, asks and events.
- **A run finds itself by its T3 thread.** `.0xagent/threads/<threadId>.json` maps the thread to the run; `--run` and `OXAGENT_RUN` override. The hooks use the same map, so one hook file serves every role.
- **Hooks in M2:** `PreToolUse` denies `Agent`/`Task`, denies file edits for templates without `write` (except the run's own dir) and edits outside a builder's claims; it allows everything else, because T3 threads launch approval-required. `Stop` blocks a turn end once when the run has not finished, unless it waits on its Workers or an open ask. Shell writes are not policed by path in phase 1.
- **Ending without `finish`:** one queued nudge, then the run fails and its parent is told.
- **Parents hear from children as a queued message** in their own session: status, the first 600 characters, the path to `result.md`.
- **One watcher per repo,** detached, started by `task start` and `spawn`, exits after three idle ticks. It starts queued runs when memory frees up (`minFreeMb`, default 1500), sweeps ended runs' browsers and dev servers, archives Worker sessions (a lead's stays until its task closes) and flushes the task outbox.
- **`independent` is Claude Opus on T3 for now:** Codex is not installed on this T3 server.
- **M2 live smoke (2026-12-11):** a scratch task on T3 ran lead → builder (claim `src/**`) → verifier (`independent` model) → lead finish. The builder wrote the tests first and showed them failing, and the verifier re-ran them itself. The Worker sessions were archived, no browser or dev server was left, and the watcher exited.
- **PR and merge (M3):** `pr` pushes the branch and opens or updates the PR. The body is the lead's report plus a runs table and the tier. The path floor from `risk.oneWayDoor` raises the tier from the diff. The watcher checks open PRs every ~45 s:
  - **merged:** the task closes;
  - **closed:** the task fails;
  - **red CI or a conflict:** the lead gets one message;
  - **composes:** auto-merges when the last verifier said `--verdict pass` after the last builder finished, CI is green, the PR is mergeable and the diff is inside the builders' claims (plus the task folder).

  No checks within 15 minutes of a push counts as pending, not green.
- **Projects whose main only moves through PRs** set `tasks.writes: "branch"` (ai-course). The task moves to active on its own branch at start and to done with its Result rows at `pr --result-file` time, and `tasks.index` regenerates the index there. The merge makes the task done on main.
- **Delivery (M4):** every item lands in `.0xagent/inbox.jsonl`. Asks and outcomes are pushed to the door Olaf's agent called from most recently: a T3 thread that is not a run, or a webhook door from the user config (Grok Bot). An answer is sent to the asking run's session. `0xagent guide` holds the front-door instructions. **Not built:** the `0xagent mcp` server (the CLI covers the same calls from a T3 session). Pushed awareness was added on 2026-12-12: a lead's prompt lists the other running tasks and their claims, a Worker's lists its peers, and a claim that overlaps another task's live claim sends both leads one message.
- **Delivery (M4):** every item lands in `.0xagent/inbox.jsonl`. Asks and outcomes are pushed to the door Olaf's agent called from most recently: a T3 thread that is not a run, or a webhook door from the user config (Grok Bot). An answer is sent to the asking run's session. `0xagent guide` holds the front-door instructions. `0xagent mcp` (built 2026-12-12) serves the same calls as MCP tools over stdio, each one running the CLI as a subprocess; `steer` sends Olaf's words into a live run and `capabilities` is the static awareness. **Not built:** pushed awareness.
- **The command name agents see** comes from user config `command` (default `0xagent`), so a dev build can run under another name beside the installed one.
- **Exit test (2026-12-11):** three ai-course tasks went from `tasks/NNNN` to merged PRs through 0xagent, each closed by the watcher: 0063 (#97), 0064 (#100) and 0065 (#98). Each lead ran builders and an independent verifier, and the watcher auto-merged on the verifier's pass plus green CI. What the run taught, and what is now in the code:
  - a hook call that misses its timeout becomes an approval request, so the timeout is 120 s;
  - a restarted turn is not a failure, and a run the watcher failed can still finish;
  - a lead cannot finish `done` while its PR is open, and PR notes wake a lead that ended anyway;
  - in branch mode `pr` merges the base in first, and an index-only conflict is regenerated;
  - the task file and index on the branch are 0xagent's, and every Worker is told so;
  - a cleared CI or conflict note resets, so the next one is reported;
  - with no CI checks within 15 minutes of a push, CI counts as pending.
