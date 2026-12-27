<p align="center"><img src="docs/img/brand/0xagent.svg" alt="0xagent" width="240"></p>

**0xagent is a software factory for one person.** You talk to one agent. It hands work to 0xagent, which plans it, builds it with a team of agents, gets it proven and reviewed, and opens a PR. You hear back only when a decision is yours.

> **Status:** this README describes where 0xagent is going. The design is in [docs/design/factory.md](docs/design/factory.md). Every section below says what runs today and what is planned.

## The idea

- **One conversation.** You talk to a single agent, e.g. Grok Bot by voice or a T3 Code session. Behind it, 0xagent runs as many agents as the work needs, each in its own session. You can open any session to look at it, but you rarely need to.
- **Your attention is the scarce resource.** Agents spend time freely and spend your attention carefully. A worker finishing, a failed check or a retry never reaches you. A product decision that only you can make does.
- **Outcomes with proof.** Work starts from an agreement: scope, outcome, boundaries and proof. A task is done when its PR is merged, not when an agent says it is.
- **Everything is swappable.** Where you talk, where agents run, which models they use and where tasks live are all adapters. One project can run on T3 with Codex as the verifier, another on Herdr with Pi.

## How a task flows

```
you ─► front door ─► intake ─► [plan] ─► build ─► verify ─► PR ─► [review] ─► merge = done
       Grok Bot,     agreement   lab when   team of   evidence   forge  separate     by risk
       T3, CLI       complete?   it isn't   Workers   + not run         reviewer     tier
```

1. **You describe what you want.** The front-door agent talks it through with you, then files a task.
2. **The task lead checks the agreement.** If the task already has scope, outcome, boundaries and proof, the lead builds. A new feature usually doesn't, so the lead plans first.
3. **Planning happens in the background.** Researchers explore, a planner writes a short agreement and, when a picture helps, a **lab**: an interactive HTML page of the plan. You get one ask: the link and 2 or 3 decisions, each with a recommended option. You answer "1b, 2a is fine" and the plan becomes tasks.
4. **Builders work in parallel** on disjoint, claimed paths. A **verifier** on a different model proves each acceptance line with evidence from the project's own tools (tests, agent-browser, lint) and lists what it did not run. 0xagent itself runs no tests.
5. **A PR opens with the aggregated report:** what changed, what was proven and how, what was not run, and what needs a decision.
6. **The risk tier decides the rest:**

| Tier | Example | Plan | Reviewer | Merge |
|---|---|---|---|---|
| composes | a small fix that uses what exists | no | no | automatic on green CI |
| extends | changes existing behaviour | if the agreement is incomplete | yes | you, or automatic after review (per project) |
| one-way door | migrations, auth, payments, set by path rules | always | yes | always you |

**Small tasks take the light lane:** a task that asks for it (`Lane: light`) and only touches prose files (docs, a status flip, copy) is done by one fast agent that opens the PR itself, with no builder and no verifier. CI still runs; the path floor still decides whether a reviewer runs. See [§5b](docs/design/factory.md).

## Workers and templates

Every agent is a **Worker** started from a **Template**: lead, researcher, planner, builder, verifier, reviewer. A template is a short markdown file: a header that says what the Worker can and cannot do and which model class it uses (`strong`, `fast`, `independent`), and a body of a few rules. A parent can narrow its child's template at spawn, never widen it. Prompts are layered (principles, template, the project's `AGENTS.md`, the handoff), each layer has a word cap, and `0xagent template show` prints the assembled prompt.

**The lead picks the team's shape per task** and records why:

| Shape | Use for |
|---|---|
| Subagent | one question out, one report back |
| Hierarchy | a feature across areas, up to 3 levels deep |
| Team | Workers that must agree on an interface |
| Swarm | a queue of independent low-risk tasks |

Every Worker is a **separate session** that 0xagent starts and tracks. 0xagent never uses a harness's built-in subagents, because they are invisible to it: no record, no claim, no attention routing.

## When you are asked

Every event goes through an attention router:

1. **Rules decide what must reach you:** one-way-door merges, credentials, irreversible actions, conflicting acceptance, changes to the vision or an accepted ADR.
2. **A fast decision model (Jev, or OpenAI's or Gemini's Decisions API) judges the rest** against what the project has already decided and against your `focus.md`. If the question is already answered or cheap to undo, the lead decides, and the decision shows up in your digest under "decided for you". An ask marked `--human` (or `--category <name>` for a category the repo lists in `humanCategories`) skips the model and comes to you; merge approvals always do.
3. **Code routes the result:** ask now, add to the digest, or log only.

Agents reach you only through `0xagent ask` (a decision) and `0xagent tell` (an outcome). Each ask is one short decision page with numbered options and a recommendation. Several front doors can serve one project: an answer from any of them resolves the ask everywhere, and delivery follows the one you used last.

## Adapters

| Port | Adapters |
|---|---|
| Front door | T3 Code session, Grok Bot (webhook + CLI), CLI |
| Runtime and harness | T3 (any provider it supports: Claude, Codex, ...), Herdr (Pi, or Claude Code directly), headless |
| Task source | local `tasks/` files (default), your own script, GitHub issues (`gh` CLI), Linear (GraphQL API) |
| Runtime and harness | T3 (any provider it supports: Claude, Codex, ...), hc, the Herdr core (Pi, or Claude Code directly), headless (`claude -p` or `pi -p`, one process per turn). Set `"runtime"` in `0xagent.json`; `0xagent config` shows the model and harness per role. |
| Task source | local `tasks/` files (default), your own script, GitHub issues, Linear |
| Forge | GitHub (PRs, CI status, review events) |

**Tasks are not 0xagent state.** 0xagent holds a reference such as `tasks/0062` or `gh:owner/repo#91` and makes six calls on it: get, start, comment, finish, list and create. Local task files are updated straight on `main`, and remote ones through their API, at the moment something happens. The ref's prefix picks the adapter (`gh:` GitHub, `lin:` Linear, anything else the project's own source), so one project can mix sources. Pick the project's own source in `0xagent.json`: `"tasks": {"source": "github", "repo": "owner/repo"}` or `{"source": "linear", "team": "ENG"}`; the Linear key is read from `~/.config/0xagent/linear.key`.

## Per project

Each repo commits a `0xagent.json` (comments allowed): the runtime, model classes per runtime, the task source, the verification tools agents may use, the path rules for one-way doors, and the merge rule per tier. The user config in `~/.config/0xagent/` holds what belongs to you: your front doors, `focus.md`, keys, and model overrides for when a subscription limit hits. Local run state lives in `.0xagent/` and is gitignored.

## What runs today

**Phase 1 of the factory** (`src/`, plan and status in [docs/design/phase-1.md](docs/design/phase-1.md)):
- **Runs:**
  - Templates, prompt layers and narrowing.
  - Every Worker is a separate T3 session, with its model taken from its class.
  - Claimed paths, memory-gated start, and a hook that blocks built-in subagents and edits outside a run's claims.
- **Watching runs:** a watcher nudges a run that ends without `finish`, then fails it. It frees browsers and dev servers, and archives Worker sessions.
- **Tasks:**
  - Local `tasks/` files: updated on main, or on the task's own branch for repos whose main only moves through PRs.
  - Done means the PR merged.
- **PR:**
  - The PR carries the aggregated report.
  - The tier is raised by a path floor computed from the diff.
  - composes auto-merges after a verifier pass and green CI. With `verify: ci-and-review` no verifier is needed: CI and a review passed at the PR's head are the gate, so every tier must be `auto-after-review` or `human`. A verifier that ran and failed on the current build still holds the merge.
  - `merge` is the rule per tier. Optional `mergeRules` (`{ branch?, paths?, tier?, rule }`, last match per file wins, strictest file decides) scope it by target branch and file globs; see `docs/design/phase-1.md`. Every merge 0xagent makes is pinned to the head it checked. `0xagent merge <pr> --reviewed <sha> --reason "..."` is the logged manual override; `0xagent hold <pr|task>` stops any merge until `unhold`. `merge` and `unhold` are Olaf's (door or CLI); a run is refused. A PR whose file list the forge cut short is `human` when a rule is scoped by paths.
- **Reliability and noise (optional `0xagent.json` keys, defaults keep today's behaviour):**
  - A run is not failed while its session works, awaits a command, or has a Worker below it that works; `resume` queues a fix behind a session that works. Cleanup frees a finished run's browsers and test runs only once its session (and its Workers') rest; `stop` frees at once, and `resources.freed` names the run, the task and the commands.
  - `claimIgnorePaths` (globs, default `[]`): a claim inside them raises no cross-task collision warning. A task's `Paths:` header narrows its claims to those paths when two tasks' claims meet.
  - `humanCategories` (names, default `[]`): asks in these categories (`ask --category <name>`) are only for a human; see `docs/design/phase-1.md`.
- **Your door:** asks and outcomes go to the door you used last (a T3 session or a webhook), and an answer goes back to the run that asked.

A front-door agent starts with `0xagent guide`. `0xagent steer <run-id> "<text>"` changes a live run's course, and `0xagent capabilities` shows what the project can do right now (runtime, models, memory, tools, merge rules).

**From T3 or Claude Code** the same calls are an MCP server on stdio: register the command `0xagent mcp --cwd ~/projects/my-app` (for Claude Code: `claude mcp add 0xagent -- 0xagent mcp --cwd ~/projects/my-app`). Each tool runs the CLI, so the two never disagree.

```bash
scripts/install.sh                 # links ~/bin/0xagent -> src/cli.ts
cd ~/projects/my-app
0xagent task list --status ready
0xagent task start tasks/0063      # opens the worktree, starts the lead on T3
0xagent status                     # runs and their T3 links
0xagent inbox                      # what is waiting for you
```

Needs Node 24 (it runs the TypeScript directly), git, `gh`, and the runtime: a running T3 server, a running `hc` with `claude` and `pi`, or `claude` and `pi` for headless.

**Grok Bot** drives it over SSH like any front door: `0xagent task new "..." --door <bot>` sends that task's asks and outcomes to the bot's webhook, read from `~/.config/<bot>-finish-wake.env` (`WEBHOOK_URL`, `WEBHOOK_KEY`).

The previous job runner was deleted on 2026-12-11; it is in the git history before that date.

## Roadmap

1. **Core + T3 + local tasks:** templates and prompt layers, separate sessions only, the lead → builders → verifier → PR flow, merge by tier, rules-only attention, resource cleanup per run.
2. **Review + Grok Bot:** a reviewer on extends and one-way-door PRs, the Grok Bot front door, decision pages, and the Jev classifier in shadow mode. Built: all four. The decision model runs live, shadow or off (`0xagent decider on|shadow|off`, `decider provider jev|openai|gemini`).
3. **Planning + shapes:** plan tasks and labs, sub-leads, Team and Swarm, Herdr runtime, GitHub and Linear task sources. Built: the hc and headless runtimes.
4. **Self-improvement:** a weekly audit of where time and rounds went, and repeated review findings proposed as house rules.

---

Built on ideas from the MEGA course, [limen](https://github.com/overment/limen) and [pstack](https://github.com/cursor/plugins/tree/main/pstack).
