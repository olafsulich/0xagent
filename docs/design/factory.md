# 0xagent: a software factory, designed from the ground up

Status: draft for discussion, 2026-12-10. Revision 2 folds in Olaf's answers (§12). Nothing here is built. It replaces no current doc yet.

Sources:
- MEGA S04E03 (`~/Vault/60_Sources/mega/s04e03-orchestrating-autonomous-agent-teams.md`), plus S02E04, S02E05, S03E02–E04, S04E01, S04E02 and S04E05 from the same folder.
- limen at `bcb07b6` (30 Nov 2026).
- mega.dev/autonomous-product-development.
- ai-course research: `research/09-*-v3.md`, `16-labs.md`, `tasks/README.md`.
- Checked for alignment on 2026-12-11: outcomeengineering.systems, paradigm.xyz/writing/swarms, and an "Agent platform 2027" doc (screens, author not named). Taken from them: the two rules in §12 dated 2026-12-11.
- The decision logs of 34 jobs of the previous runner in ai-course.

**[F]** marks a fact from a source. **[R]** marks a recommendation.

## 0. Name

The new system is **0xagent**. In this doc, "the old runner" means the job runner that came before it (deleted after phase 1's exit test on 2026-12-11).

| Thing | Name |
|---|---|
| command | `0xagent` |
| repo config | `0xagent.yaml` |
| local state | `.0xagent/` |
| user config | `~/.config/0xagent/` |
| run branches | `0xagent/<id>` |
| MCP server | `0xagent` |
| env vars | `OXAGENT_*` (a POSIX variable name cannot start with a digit, so `0XAGENT_RUN` is not valid in a shell) |
| logo | `docs/img/brand/0xagent.svg`: the wordmark in graphite `#333333` with orange `#FF8A47` |

- **Avoid `0x` as a short alias:** it is the command of the npm flamegraph profiler `0x`.
- **The npm name `0xagent` is taken** by an unrelated agent framework (v0.1.1). It does not matter while the package is private; it does if it is ever published.

## 1. The answer in ten lines

1. **One kernel, five ports.** The kernel owns tasks, runs, events and the rules. Everything you want to swap is an adapter:
   - **Front door:** who you talk to (Grok Bot, a T3 session, the CLI).
   - **Runtime:** where agents run (T3 threads, hc panes, a headless process).
   - **Harness:** which agent runs. It is bound to the runtime: T3 with any provider, or Herdr with Pi or Claude Code.
   - **Task source:** local files, GitHub issues, Linear.
   - **Forge:** PRs, CI, review comments.
2. **Every agent is a Worker built from a Template** (MEGA S04E03 figure 3). Researcher, planner, builder, verifier and reviewer are templates, not code paths. A task lead is a Worker that may spawn, up to 3 levels deep. A parent may narrow a child's template and never widen it. Prompts are short layered files you edit directly.
3. **The shape is the lead's choice, recorded with a reason:** subagent, hierarchy, team or swarm. The kernel gives the six primitives and enforces claims. It does not hard-code a shape, and it never uses the harness's built-in subagents.
4. **Risk drives the pipeline, not the title.** There are three tiers from S03E04, and each sets plan, review and merge:
   - **composes:** verifier evidence, then auto-merge on green CI;
   - **extends:** adds a separate reviewer;
   - **one-way door:** adds a plan before and your merge after.
5. **A plan task (with an optional lab page) runs whenever the issue lacks scope, outcome, boundaries or proof.** Its output is a decision and task files, never code.
6. **Review happens on the PR,** by a fresh read-only Worker on a different model. The ceiling is one repair plus one re-review.
7. **An attention router stands between the kernel and the front door.** Rules come first. A cheap decision model (Jev-style) judges the rest against your `focus.md`. Code routes the answer to one of: ask now, put in the digest, or log only. The front door gets **asks and outcomes, never mechanics**.
8. **State is plain files plus the task source.** Progress never lives only in a thread, so any Worker can pick up any task.
9. **Per-project behaviour is committed config plus template overrides.** ai-course and a small repo differ in config, not in code.
10. **Rewrite, don't refactor.** The factory runs no tests: models verify with the project's tools, and the project's CI holds deterministic checks. Keep the guards, the finish contract and the steer inbox. Drop the rest. Build phase 1 against ai-course and nothing else.

## 2. What the data says about today

These figures come from 34 ai-course jobs (`decisions.tsv`, counted 2026-12-10).

- **[F] The lead is woken 202 times,** mostly for "verifier finished" (69). Verifier rounds per job run from 0 to 5: 9 jobs had 1 round, 9 had 2, and 12 had 3 or more.
- **[F] At least 9 verifier re-runs happened only because a pass went "stale"** after a docs-only feature-map commit. This is pure mechanics: the feature map is written inside the job, and that invalidates the job's own proof.
- **[F] 36 review requests and 10 "changes requested" steers** went to the front door, on top of a finish wake per job and the propose step for features. That makes at least 2 to 3 pings to Grok Bot per job, and each one asks you to act.
- **[F] 129 memory-guard rows:** builders queued and waiting for a pane (`did not start builder prover-2 after 481s`, 14 times).
- **[F] ai-course has already moved to T3 directly with PRs.** The last merges are `t3/00NN-*` branches through GitHub PRs. The local task files (`tasks/*.md`, `INDEX.md`, `tasks:check`, `land:check`) carry most of the contract that 0xagent was supposed to hold.
- **[F] The old runner's CLI had 7,554 lines,** and there are 842 tests at about 9 minutes.

**What follows from this [R]:**
- The front door is woken by mechanics such as review requests and sign-offs, not by decisions.
- The lead is woken by every Worker turn.
- Per-repo contracts already live in the repo, so the redesign should read them, not duplicate them.

## 3. Concepts

### 3.1 Primitives (kernel data)

The first six come from MEGA S04E03. Run and Event are what a real kernel adds.

| Primitive | Meaning | Stored as |
|---|---|---|
| **Template** | sets up a Worker: role, instructions, tools, can/cannot, model, hooks, finish contract | `templates/<name>.md` (0xagent defaults, then repo overrides, then narrowed at spawn) |
| **Issue** | a unit of work, from any task source | **the task source only** (§4a). 0xagent holds a ref, never a copy. |
| **Run** | one Worker session: template + issue + workspace + runtime handle | `.0xagent/runs/<id>/` (plain files; `state` is the commit point) |
| **Workspace** | a shared place: one worktree and branch, its ports and its notes | `.0xagent/workspaces/<id>/` and a git worktree |
| **Channel** | who may talk to whom (parent↔child always; peers only when declared) | edges in the task record |
| **Claim** | who holds an issue or a path set, with a lease | `.0xagent/runs/<id>/` (path claims and lease); the task source only gets "taken by run X" through `start` |
| **Subscription** | what wakes whom (child finished, PR event, CI result, ask answered) | `.0xagent/subs/` |
| **Event** | anything that happened; the only input to the attention router | append-only `.0xagent/events.jsonl` |

**A task** is a tree of Runs over one Issue, with a lead at the root. A **project** is a repo plus its committed config.

### 3.2 Templates instead of roles

**[R] Default templates.** Each is a markdown file with a `Key: value` header, the same parser as ai-course tasks:

| Template | Can | Cannot | Default model | Finishes with |
|---|---|---|---|---|
| `lead` | spawn, steer, open PR, ask, log | edit product files (today's orchestrator guard) | opus | `finish` + task summary |
| `researcher` | read, web, run read-only commands | write outside its notes | sonnet (or two on different models + `judge`) | findings with sources |
| `planner` | build a lab page, spawn researchers | edit product files | opus | `decision.md` + draft issues |
| `builder` | write inside its claimed paths | touch others' claims, weaken a check | sonnet | `result.json` + open points |
| `verifier` | run the project's verification tools, browser | edit product code or checks | a model ≠ the builder's | `verdict.json` incl. `notRun` |
| `reviewer` | read diff, ADRs, principles; comment on the PR | edit the branch | a model ≠ the builder's | `PASS <sha>` / `FAIL <sha>` + findings |

**Spawn rules:**
- **[F]** In S04E03 figure 4, configuration is assembled from a template plus components, and "a change that is not allowed stops" at the CLI + hooks gate.
- **[R]** The kernel checks that a child's can-list is a subset of its parent's.
- **Depth is at most 3:** lead → sub-lead → Worker. A sub-lead needs an explicit `--budget`. The kernel refuses a fourth level.
- **Every Worker is a separate session started by `0xagent spawn`. Never use the harness's built-in subagents.**
  - The harness config denies them: on Claude Code, `permissions.deny` for the `Agent`/`Task` tool in the session settings.
  - **Unknown:** the equivalent switch for Codex inside T3, and for Pi. Check before phase 1.
  - Why: a built-in subagent is invisible to the kernel. It has no run record, no claim, no events and no attention routing.

### 3.2a Prompts: short, layered, editable

A Worker's prompt is assembled from four short layers. Each layer is a plain file you can edit:

| Layer | Where | Cap | Holds |
|---|---|---|---|
| Principles | `0xagent/principles.md`, repo override `.0xagent/principles.md` | ~200 words | how this factory works: spend time not attention, evidence over claims, the finish contract |
| Template | `0xagent/templates/<name>.md`, repo override `.0xagent/templates/<name>.md`, user override `~/.config/0xagent/templates/` | ~250 words body | the role in a few rules, each with its reason; the header holds can/cannot, model class, finish shape |
| Project | the repo's own `AGENTS.md` (pointer only, never copied) | — | the project's contract |
| Handoff | written by the parent at spawn | ~300 words | task, view, focus (S04E03 figure 5), the relevant feature facts, peers |

- **Seeing the result:** `0xagent template show <name> [--repo]` prints the effective prompt with each layer marked. `0xagent template edit <name>` opens the right override file.
- **Lint:** `0xagent template lint` fails a layer over its cap and names its biggest paragraph. That keeps out walls of text.
- **Overrides replace a template by name and never merge, so you always read one file.**
- **The feature map is not a 0xagent file.** The lead finds the facts relevant to a task in the repo (specs, docs, code) and puts them in the handoff. A project that keeps a feature map keeps it as its own doc.

### 3.3 Shapes

The lead picks a shape per task. Its first `log` row is `shape: <x>` plus a one-line reason. This was already proposed in the v3 research note, item 12.

| Shape | Built from | Use for | Phase |
|---|---|---|---|
| Subagent | one Channel + one Claim | research, a single-area fix | 1 |
| Hierarchy | Channels follow the tree | a feature across packages, with disjoint path claims | 1 |
| Team | one Workspace + declared peer Channels | builders that must agree on an interface; reviewer and builder in a repair loop | 2 (only "ask the claim holder") |
| Swarm | Issues + Claims + Subscriptions, no lead over the whole; each queued task has its own lead, which owns its PR | a queue of independent low-risk issues (the old runner's chain) | 2 |

### 3.4 Hooks and resources

**Hooks are reminders inside a session.** S04E03 figure 11 names six slots. A template's header lists the ones it uses, each as a short text or a script:

| Slot | When | Example |
|---|---|---|
| Context | before each turn | the pushed awareness (§3.5) |
| Gate | before a tool call | the lead write guard; the verifier allowlist |
| Reminder | after a tool result | "a test was skipped: list it under not run" |
| Steering | while the Worker runs | the steer inbox |
| Finish check | when it wants to stop | "close your open points; stop the browsers and dev servers you started" |
| Status | the whole session | events for the router |

Phase 1 builds Gate, Steering and Finish check.

**Freeing resources is the kernel's job, not a hook's.** A hook only asks the agent, and an agent that crashes, times out or is stopped never answers. Worktrees, browsers (agent-browser, Chrome for testing, Playwright) and dev servers cost most of the RAM, so they must never depend on the agent.

- **Every resource belongs to a run.** Processes are tagged by the environment they inherit: `OXAGENT_RUN` on hc and headless, and `T3CODE_THREAD_ID` → run on T3. This is today's `lib/browsers.mjs` method, and it survives a daemon detaching. Ports and worktrees are recorded in the run.
- **When a run ends, for any reason** (finish, crash, timeout, stop), the kernel kills its tagged processes and frees its ports. The finish-check hook is only the polite first try.
- **Worktrees belong to the task, not the run.** One is removed when its task closes (merged, dropped or failed), and the branch is kept.
- **`0xagent sweep` runs on every 0xagent command and on a timer.** It frees anything whose run is dead and lists what it freed in the digest.
- **Starting a run is gated on free memory, not a pane count** (limen's start queue). Today's logs hold 129 memory-guard rows of builders waiting for a pane (§2).

### 3.5 Awareness

There are four kinds (S04E03 figure 10):

| Kind | What | How it reaches the agent |
|---|---|---|
| Dynamic | running tasks, their claims and states; peers in detail, others roughly | **pushed** into the lead's context at start and on change |
| Static | what is possible: runtimes, model classes, free RAM and slots, ports, the lab template, the verification tools | `0xagent capabilities` |
| Project | what the product is and where it is heading | the repo's own files (`VISION.md`, ADRs, specs), named in `AGENTS.md` |
| Work | what was done and what is planned | the task source (`list`) and `git log` |

Only Dynamic is pushed. The rest is fetched when needed, so a context does not fill up with facts nobody used.

**Built 2026-12-12:** `0xagent capabilities [--json]` gives the Static kind: the runtime and whether it is reachable, the model each template resolves to, free memory against `minFreeMb` with live and queued runs, `maxDepth`, the verification `tools`, the task source, the forge, the merge rule per tier and whether a Jev key is set (never the key). A lead's session block points to it. Ports and the lab template are not in it yet; Dynamic push is not built.

### 3.6 Version stamp

Every run records (S04E02: "the configuration version and its content hash, the model and tools it used, and who started it"):
- the hash of each prompt layer and the template header;
- the runtime, provider and model;
- the 0xagent version;
- who started it: a door, a parent run, or a schedule.

This lets you tell whether a worse run came from a prompt change or a model change.

## 4. Ports and adapters

```
   you ──► Front door ──────────► kernel ◄──── Task source (files | GitHub | Linear)
              ▲   (CLI / MCP)        │  ▲
              │                      │  └──── Forge (GitHub PR, CI, review events)
     asks, outcomes,                 ▼
     digests only            Runtime (t3 | hc | headless) × Harness (claude | pi)
              │                      │
              └── Attention router ◄─┘ events
```

| Port | Contract (minimal) | Adapters, in build order |
|---|---|---|
| **FrontDoor** | in: CLI + MCP tools (`task new/status/steer`, `asks`, `answer`, `digest`); out: `deliver(item)` | 1. T3 (the session calls the 0xagent MCP; out = a message in that thread) · 2. Grok Bot (out = webhook, in = CLI over SSH, as today) · 3. CLI-only (out = file + ntfy) |
| **Runtime** | `start(spec) → handle`, `send(handle, text, {steer\|queue})`, `events(handles)`, `stop`, `archive` | 1. T3 threads (exists in `lib/backend/t3.mjs`) · 2. hc panes · 3. headless (`claude -p` / `pi --mode json`, limen-style limits) |
| **Harness** | builds the session config for a template on a runtime: model, hooks, denied tools | depends on the runtime, see below |
| **TaskSource** | see §4a: `get`, `start`, `comment`, `finish`, optional `list`, `create` | 1. local files · 2. command (the project's own script) · 3. GitHub issues · 4. Linear |
| **Forge** | `openPR`, `prEvents` (opened, review, CI done, merged), `comment` | GitHub (via `gh`) |

**Built 2026-12-12:** `0xagent mcp [--cwd repo]` is a stdio MCP server (newline-delimited JSON-RPC, zero deps) with the tools `task_new`, `task_start`, `status`, `steer`, `stop`, `asks`, `answer`, `inbox` (the digest is `inbox --digest`), `guide`, `capabilities` and `events`. Each tool runs the CLI as a subprocess, so the server keeps no state and cannot drift from the CLI. `steer <run-id> <text> [--queue]` is the runtime's `send` with steer or queue, refused for ended runs, recorded as `run.steered`.

**Harness is bound to the runtime, not a free axis:**
- **T3:** T3 is the harness. It picks the provider per thread: Claude, Codex or any other it supports. 0xagent passes provider + model; there is no Pi and no Herdr.
- **hc / Herdr:** the harness is Pi, or Claude Code run directly. Pi covers every provider except Claude, which is why Claude on Herdr is Claude Code itself.
- **Headless:** Claude Code (`-p`) or Pi (`--mode json`).
- **Models are chosen per runtime, on both T3 and Herdr.** A template names a model class: `strong`, `fast` or `independent`. `independent` means "not the builder's model, ideally another provider", for the verifier and the reviewer, so they don't share the builder's blind spots (S04E03 figure 1, "a different model"; the v3 research note, item 4). Config maps each class to a provider and model **per runtime**, and may pin a role on one runtime ("on T3 the lead is Opus 5.5"). See §8 for the resolution order.

**Two splits matter:**
- **[R] Front door and runtime are independent.** You can talk to Grok Bot while the Workers run as T3 threads, or talk to a T3 session while they run in hc panes. Today `backend` mixes the two.
- **[R] The task source owns status.** 0xagent never invents a second status, and reaches the task only through the six calls of §4a. For ai-course, the task file stays the truth and `tasks:check` stays the validator. 0xagent's local adapter calls the repo's own commands where they exist (`pnpm tasks`), declared in config.

### 4a. Tasks are decoupled from 0xagent

A task may live in `tasks/` in this repo, in another repo, in GitHub issues or in Linear. **0xagent never knows a task's format.** It knows a **ref** and six calls:

| Call | Meaning | local files | GitHub | Linear |
|---|---|---|---|---|
| `get(ref)` | title, body as plain text, URL | read the file | issue | issue |
| `start(ref, run)` | mark it taken by this run | `Status: active`, `Owner: 0xagent:<run>` | label `0xagent:active` + comment | state "In Progress" + comment |
| `comment(ref, text)` | questions, answers, progress | append to `## Notes` | issue comment | comment |
| `finish(ref, outcome)` | done / failed + PR link | `Status: done` + `## Result` | close or label + comment | state + comment |
| `list(filter)` | optional: ready tasks, for Swarm | `Status: ready` | label `ready` | state "Todo" |
| `create(draft)` | optional: tasks from a plan | new file | new issue | new issue |

- **Updates go out when they happen, never with the PR.** GitHub and Linear get an API call at once. A local task file is committed **straight to `main`**:
  - 0xagent edits only that one task file in the main checkout and commits it alone (`git commit -- <file>`), under a lock;
  - if the main checkout is not on `main`, or that file has uncommitted edits, the update waits in `.0xagent/outbox/` and is retried; it is never forced;
  - `push: true` in the config also pushes it;
  - so **a job branch never touches its own task file.** Status, questions, answers and the result all live on `main`, and the PR carries only product changes. That removes merge conflicts on task files.
- **The ref is an opaque string:** `tasks/0062`, `gh:olafsulich/ai-course#91`, `lin:ENG-12`. Its prefix picks the adapter, so one project can mix sources.
- **The body goes to the lead as text.** Fields such as `Risk`, `Paths` or acceptance ids are the project's convention. The lead reads them like any other text, guided by the project's `AGENTS.md`. 0xagent does not parse them.
- **What 0xagent must know for itself stays in 0xagent:** path claims, the tier and the lease. The lead declares them with `0xagent claim` at triage, and they live in `.0xagent/runs/<id>/`. They are facts about the running work, not about the task.
- **A `command` adapter lets a project bring its own.** `0xagent.yaml` names a script that answers the six calls as JSON on stdout. ai-course could wrap `pnpm tasks` this way and keep its `tasks:check` rules, while 0xagent ships only a plain file adapter.
- **Questions are mirrored, never stored only in the task.** An ask lives in `.0xagent/asks/` (the answer is recorded there first), and `comment` copies the question and the answer to the task, so they also reach GitHub or Linear.

## 5. Lifecycle of one task

```
talk ─► intake ─► [plan] ─► build ─► verify ─► PR ─► [review] ─► merge ─► close
        agreement  lab when   hierarchy  verifier   forge  extends+    policy by   task source
        complete?  it isn't   of Runs    + tools                        tier + CI
```

1. **Intake.** The front door calls `0xagent task new` with an issue ref (`tasks/0062`) or free text. Free text becomes a draft issue in the task source (local files by default).
2. **Agreement check** (the lead, first minutes). The lead reads the issue, the repo contract (`AGENTS.md`) and **pushed awareness**: a short list of the running tasks and their claims (S04E03 figure 9, "injected", not fetched). Then it asks one question: does this issue already hold the four parts of an agreement (S03E02): **scope, outcome, boundaries, proof**?
   - **Yes:** the lead sets tier, shape and path claims, then builds.
   - **No:** the task turns into a plan task (§6) and does not build.
   - The path floor (migrations, auth, payments → one-way door) is a kernel rule and not the lead's call.
3. **Build.** Builders start with claimed, disjoint paths. A builder's finish wakes the lead **only through its result file**, and only when the lead subscribed to it.
4. **Verify. The factory runs no tests itself.** The project's config lists the verification **tools** an agent may use: test, lint and typecheck commands, `agent-browser`, the repo's own `verify`.
   - Builders use them while working.
   - A fresh verifier Run on a different model proves each acceptance line with captured evidence and lists what it did **not run**.
   - **A fix goes back to the builder that made the change, in its own session** (2026-12-20): `0xagent resume <run-id> --handoff <fix>` revives the builder, unarchives its session and queues the fix as its next turn, so it starts warm instead of rereading the task. It refuses when the session cannot be read, is still busy, has grown past 400 items, has had 3 fix rounds, or when another live run now holds its claims; then the lead spawns a fresh builder. Before this, 83 of 211 builder sessions in ai-course (two days to 2026-12-20) were fresh builders started for a fix; `0xagent audit` reports both counts.
   - **Deterministic checks belong to the project, not the factory.** ai-course already has `pnpm verify`, `tasks:check`, `land:check`, lefthook and CI. 0xagent reads their results from the forge (CI status on the PR) and never re-implements them. This keeps MEGA's "anything that can be verified deterministically should be handled through code" (S03E02) without the factory owning the code.
5. **PR.** The lead opens the PR, whose body is the aggregated report (S04E03 figure 14): what changed, what was proven and how, what was **not run**, and what needs a decision.
6. **Review** (tier extends and above, 0xagent PRs only). The `pr.opened` event spawns a reviewer Run. **[F]** limen's rules: a blocking finding needs a proven break; PLAUSIBLE never blocks; one repair and one re-review, and a second FAIL goes to you.
7. **Merge, by policy** (§5a).
8. **Close.** **A task is done when its PR is merged, and not before.** On the merge event the lead moves the task to done in the task source with the PR link, and ends. A closed-unmerged PR makes the task failed or dropped. Nothing keeps watching the outcome after the merge (decided 2026-12-11). **No keeper and no feature-map commit inside the job,** so a docs commit can never make a pass stale again (§2).

### 5b. The light lane (2026-12-20)

A docs-only change, a status flip (an ADR going Proposed → Accepted) or a copy edit does not need a lead, builders and a verifier. On the light lane one `light` Worker (class fast) makes the change and opens the PR with `pr` itself. CI still runs, the PR still merges by tier, and the path floor still sets the tier: a light run cannot choose it, so a reviewer runs only when the floor says one-way door (or the project's merge rule for composes asks for one).

- **Classified conservatively, by code.** A task takes the light lane only when it asks for it (`Lane: light` in its header, or `task start --lane light`) **and** declares `Paths:` that are all light: they match `light.paths` (default `**/*.md`, `**/*.mdx`) and not `light.exclude` (default `**/AGENTS.md`, `**/CLAUDE.md`, `0xagent/**`, `.claude/**`, `.github/**`). A broad glob such as `docs/**` is not provably prose, so it is not light. No opt-in, no Paths, or one heavy path: the full lane, and the `task.lane` event says why. `--lane full` always wins.
- **Checked again at `pr`.** The diff must stay inside light paths and the task's Paths (0xagent's own task-file writes do not count) and under `light.maxLines` (default 200) changed lines, or `pr` refuses.
- **Escalation, not stretching.** A light run that finds code, config, a product decision or a bigger diff runs `escalate "<why>"`: it ends, and a full lead starts on the same worktree, branch and open PR.
- The project changes `light` in `0xagent.json` (e.g. adds its copy files to `light.paths`).

### 5a. Merge policy: what can go straight to merge

Yes, this is the same mechanism as "risk sets the pipeline". The tier decides three things at once: whether a plan is needed, whether a reviewer runs, and who merges.

| Tier | How a task gets it | Plan | Reviewer | Merge |
|---|---|---|---|---|
| **composes** | lead's call: uses what exists, local, reversible | no | no | **auto** when verifier passes, CI is green and the diff stays inside the claims |
| **extends** | lead's call: changes existing behaviour | only if the agreement is incomplete | yes | auto after reviewer PASS + green CI if the project allows it, else you |
| **one-way door** | **path floor** from config, or the lead raises it | always | yes | **always you** |

Rules for the policy:
- **The lead may raise a tier, never lower it below the path floor.** The floor is computed by code from the diff, again at PR time. A diff that ended up touching `migrations/**` becomes a one-way door even if the task started as composes.
- **The floor and the per-tier merge rule live in the committed project config,** so changing them is itself a reviewed change (§8).
- **Every auto-merge goes into the daily digest** with the PR link, so you can read it after the fact.
- **The project's own merge gate still runs.** In ai-course, `land:check` stays a required CI check; 0xagent's auto-merge only presses the button GitHub already allows.

## 6. Planning and the lab

**[F] What MEGA means by a lab:**
- In S03E02, a lab is used before the plan to reach "an agreement defining scope, outcome, boundaries and proof", and it "may be a single HTML file, a standalone app, or a separate module of the app".
- In S03E03, planning has Explore, Research and Visualize agents writing shared notes while the main thread stays interactive. The final plan says "what, not how".
- ai-course `research/16-labs.md` already specifies the folder, the brief, the template and the check.

- **[F]** S03E03, Planning: "this process can be easily delegated to background agents that can iterate on the shape of features, looking for edge cases ... the final decision is ours." The plan "should focus on what needs to be done and how the result will be proven", it is "fairly short", and it ends as "a set of tasks. A lead agent will receive them" (S03E02).
- **[F]** S03E03 also says how much you take part "largely depends on the feature we're working on, but also on the level of trust we have in the system".
- **[F]** mega.dev pipeline: voice note → Grok Bot → a coordinator spawns researchers and drafts the spec → "the direction comes back for discussion" → workers in waves.
- **[F]** limen: the coordinator decides alone. It asks only on "genuine product ambiguity, conflicting acceptance, a meaningful scope/priority/risk tradeoff".

**[R] How it works when you start talking about a feature:**
1. **You talk to the one agent** (Grok Bot or a T3 session), by voice or text. That conversation stays interactive and never does the heavy work itself.
2. **The front-door agent restates what it heard,** at whatever length the idea needs, and talks it through with you. Then it calls `0xagent task new "<intent>"`. It does not decide whether to plan; 0xagent does.
3. **The lead runs the agreement check (§5 step 2).** A new feature almost never holds proof and boundaries yet, so it becomes a **plan task**. A bug with a clear repro, or a ready task file with acceptance ids, goes straight to build.
4. **The plan task works in the background:** researchers explore (splitting and merging, S03E02), and the planner writes the agreement and, when a picture helps, a lab page.
5. **You get exactly one ask:** the lab link (or the short plan), and the 2 or 3 decisions needed, each with a recommended option. You answer in the same conversation, e.g. "go with 1b".
6. **Your answer turns the plan into ready tasks in the task source (`create`).** Building them is a new task per file, or a swarm, and needs no further sign-off unless a rule fires.
7. **"Just build it" is always allowed.** It skips the plan, but not the path floor.

**[R] Lab as a task kind:**
- `0xagent task new --kind plan "<intent>"` starts a `planner` lead. The lead from step 3 uses the same kind when it converts a task.
- The planner spawns 1 to 3 researchers (pairs on different models plus a judge for contested questions), then builds `labs/NNNN-slug/page.html` from the repo's lab template and publishes it as a private artifact.
- **The planner sends exactly one ask:** the lab link plus the 2 or 3 "decisions needed". Comment rounds on the artifact are capped at 3.
- **Output:** `decision.md` plus draft issues in the task source, each with a tier, paths and acceptance ids. Building them is a separate task (or a swarm), never part of the lab.
- **When the lead must start a lab:**
  - one-way-door tier;
  - more than one area claimed;
  - an issue with no acceptance lines;
  - you ask for "show me".
- **Keep the word "lab" for this meaning only.** The test-lab meaning (S03E04) is `verify`.

## 7. Attention: when to wake the one agent

**[F] Jev** is TypeSafe's decision model. It is not a chat LLM: it picks one of predefined options, or answers yes/no, cheaply and fast (your note `40_Brand/YouTube/Odcinki/Podsumowanie 2026 w AI.md`). S04E01 uses it for exactly this routing: rules first, then a decision model with a confidence, then code routes. Specter uses a small model to compare an event with `focus.md` and wakes "only when the result is worth the interruption".

**[R] The router, in three layers:**

1. **Rules (code, never guessed).**
   - **Always ask:**
     - a one-way-door merge;
     - credentials or external authority;
     - an irreversible action;
     - conflicting acceptance, or two claims that collide on a product question;
     - a second review FAIL;
     - a stall after a strategy change;
     - budget exhausted;
     - a lab decision.
   - **Never wake you:**
     - a worker finished;
     - a verifier round failed;
     - a check or CI run failed;
     - a retry;
     - a handoff;
     - a queue wait;
     - CI flaked once.
     - These are the lead's job (limen's rule list is the same).
2. **Classifier (Jev, or Haiku with a closed enum as fallback).** Input: the event, the task's tier and `focus.md` (what you care about this week). Output: `now | digest | log` plus a confidence. Below a threshold, the result is `digest`, never `now`.
3. **Routing (code).**
   - A **stall** is told once per incident and never asks the classifier: a run waiting for input for over 15 minutes, or five failed reads of one PR in a row (**built 2026-12-14**).
   - `now` becomes one **Ask**: one question, 2 to 4 options, the recommended one, the reason, and the single action. It is written to `.0xagent/asks/` and delivered to the front door.
   - `digest` is batched into one message per task outcome or per day.
   - **A missing answer never becomes a yes. Other tasks keep running.**

**Agents reach you only through tools.** The only ways to you are `0xagent ask` (a decision) and `0xagent tell` (an outcome or a digest line). The front door never forwards a session's text. Sessions are for inspecting and debugging, like reading the code. When T3 is the front door, its session is the conversation with you, and the Worker threads are debug views.

**[R] Outcomes per task: one message when it ends.** It carries the PR link, the tier, the result and the open asks count. Compare that with 2 to 3 pings now.

**[R] The decision page.** Anything that needs you is shown as one short page, after S03E04's "system diff". The same page type serves a plan or lab decision, a task outcome with open asks, and a batch of escalated questions:
1. **Answer:** what happened, in two lines.
2. **Decisions:** each one numbered with options (`1a` recommended, `1b`), the reason, and whether it can be undone.
3. **Before and after:** behaviour, user experience, data, architecture, operations; only the rows that changed.
4. **Proof:** what was proven and how, and what was not run.
5. **Links:** the PR, the files, the run.

You answer in the front door, e.g. "1b, 2a is fine", by text or voice. The door calls `0xagent answer`, which records each answer and copies it to the task. A page with no decisions is only a digest line.

**[R] Roll it out in shadow mode first.** For two weeks, the rules decide and the classifier only logs what it would have done. Turn it on when its `now` set is a subset of what you actually wanted. Olaf provides the Jev key; it goes in the user config, never in the repo. **Unknown:** Jev's exact API shape. Read the TypeSafe or OpenRouter docs when building the adapter.

### 7a. Escalation: does this need Olaf?

An agent that hits real product ambiguity, conflicting acceptance or a scope/risk trade-off (limen's list) **never asks you directly**. It raises a **Question**, and a ladder decides who answers it.

1. **The agent raises the question with `0xagent ask`; it is recorded in `.0xagent/asks/` and copied to the task (`comment`):** `Q1: <question>`, 2 to 4 options, the option it would pick and why, and whether the choice is reversible. A worker then keeps working on what does not depend on it, or finishes with what it has (limen: "workers do not ask").
2. **Rules (code) send it straight to you when:**
   - the task is a one-way door, or the options touch a one-way-door path;
   - the choice changes `VISION.md`, an Accepted ADR, or a spec's acceptance;
   - it needs credentials, money, or an external account;
   - the same question was already overruled by you once (a recorded `A<n>` that disagrees).
3. **Otherwise Jev classifies it, with the project's decisions as context** (`VISION.md`, Accepted ADRs, the spec, earlier `A<n>` answers, `focus.md`). Two labels:
   - **answered by what exists:** the lead answers it, writes `A1: <answer> (source: ADR 0006)`, and continues;
   - **reversible and cheap:** the lead takes the recommended option, writes `A1: <answer> (decided by lead, reversible)`, and continues;
   - **anything else, or low confidence:** an Ask to you.
4. **Every answer the lead gave is in the task outcome and the digest,** under "decided for you". You can overrule one by writing a new answer; the lead (or a follow-up task) then redoes the affected part.

This makes the attention router's job for questions concrete: rules for what must reach you, Jev for "is this already decided or cheap to undo", code to route.

### 7b. Several front doors in one project

You can use more than one front door, e.g. Grok Bot most of the time and T3 locally when a limit hits. Front doors are **attachments, not owners**:

- **Any front door can do anything:** create a task, steer, answer an ask, read status. They all call the same CLI or MCP. A task does not belong to the door that started it.
- **Asks live in `.0xagent/asks/` and are copied to the task,** not in a chat. Answering from any door resolves the ask everywhere. An answer that arrives second is refused with "already answered by <door> at <time>".
- **Delivery follows you:** outcomes and asks go to the **most recently active** door, i.e. the last one that called 0xagent for this project. There is no config to flip when you switch.
- **Fallback:** if delivery fails (Grok Bot webhook down, no T3 thread open), the item waits in the inbox. The next door you use gets it: a T3 session gets the pending asks injected at session start (the existing `SessionStart` hook), and Grok Bot gets them on its next `0xagent inbox` call.
- **The user config lists the doors you have** (`grok-bot:engineer`, `t3`) and an optional order for fallback. It never names one owner.

### 7c. Triggers and schedules live in the front door

Tasks that don't start with you (a red `main`, a nightly check, an outcome check a week after a merge) are started by the front door, not by 0xagent. Grok Bot already runs schedules (mega.dev: "night-time quality Coordinators run on schedules set by Grok Bot"), and a T3 session can schedule tasks too.

0xagent needs only one thing for this: `0xagent task new --origin schedule:<name>` (or `event:<name>`), so that:
- the router treats a scheduled task's quiet result as a log line, not a message;
- the version stamp records who started it.

**Unknown:** whether Grok Bot can receive GitHub webhooks (CI failed on `main`) or only poll for them.

## 8. Per-project configuration

Committed in the repo, so it is reviewed and ratcheted (ai-course F1):

```yaml
# 0xagent.yaml (repo root)
runtime: t3                     # or hc (harness pi | claude), headless
models:                         # model classes used by templates, per runtime (example values)
  t3:
    strong: claude/opus-5.5
    fast: claude/sonnet-5.5
    independent: codex/<model>  # verifier and reviewer: not the builder's model
    roles: { lead: claude/opus-5.5 }   # pin a role on this runtime
  hc:
    strong: claude-code/opus    # Claude on Herdr = Claude Code
    fast: claude-code/sonnet
    independent: pi/<provider>/<model>
tasks: { source: files, dir: tasks/ }   # or command: "pnpm tasks:0xagent", gh, linear
forge: github
tools:                          # verification tools agents may use; 0xagent never runs them itself
  - "pnpm verify --affected"
  - "pnpm test:e2e"
  - agent-browser
risk:
  oneWayDoor: ["packages/db/migrations/**", "**/auth/**", "**/payments/**", ".github/workflows/**"]
merge:                          # §5a
  composes: auto                # verifier pass + green CI + diff inside claims
  extends: human                # or auto-after-review
  oneWayDoor: human             # fixed; cannot be set to auto
verify: verifier                # or ci-and-review: no verifier needed to merge; CI and a review at the head
                                # are the gate, so every merge rule must be auto-after-review or human
maxDepth: 3
templates: .0xagent/templates/     # overrides: same name replaces, new name adds
```

**User config** (`~/.config/0xagent/config.yaml`, not committed): the front door per project (`ai-course: t3`, later `grok-bot:engineer`), `focus.md`, the Jev key, the default task source (`files`).

**Model resolution, first match wins:**
1. the parent's choice at spawn (narrowing only: it may pick a class, not a model outside the config);
2. `models.<runtime>.roles.<role>`;
3. `models.<runtime>.<class named by the template>`;
4. the runtime's default.

The user config may override `models` too, because subscriptions and limits are personal. When Claude's limit hits, you change one line there, not in the repo.

**Tasks are not 0xagent state** (§4a). 0xagent keeps no copy of a task, wherever it lives.

**Local, gitignored state, runtime only:** `.0xagent/{runs,workspaces,subs,asks,events.jsonl}`; claims, tier and lease sit in each run. Delete `.0xagent/` and you lose run history, never a task or a decision. Secrets stay in `.0xagent/secrets/` or the user config, never in `0xagent.yaml`.

## 9. What to keep, what to drop

| Keep (port the idea and its tests) | Drop |
|---|---|
| lead write guard; verifier allowlist guard | the herdr TUI backend |
| `notRun` in every verdict | the propose/approve gate driven by the title "Fix" |
| the finish contract: done only via `finish`, "ended without result" | the old runner's review + approve sign-off path (the PR replaces it) |
| | the feature-map file and its code (facts go into handoffs) |
| | the static gates and the checks ratchet inside 0xagent (the project's CI owns them) |
| the steer inbox with delivered/queued receipts | one 7.5k-line CLI file; cross-repo pane attribution |
| per-job ports, worktree setup hook | per-job webhook env files per bot (one front-door adapter instead) |
| hermetic test preload | the old runner's chain as its own mechanism (it becomes Swarm over the task source) |

## 10. Build plan

Each phase ends with real ai-course tasks merged through it.

1. **Phase 1: kernel + T3 + local files.**
   - Store, events, templates, claims, CLI and MCP.
   - Runtime and front door: T3.
   - Task source: ai-course `tasks/`.
   - Pipeline: lead → builders → verifier → PR → merge policy.
   - Templates and the prompt layers, with `template show/lint`; harness subagents denied.
   - Hooks: Gate, Steering, Finish check. Resource ownership by run, `0xagent sweep`, a start queue gated on memory.
   - Awareness: Dynamic pushed, `0xagent capabilities`; the version stamp on every run. **Built 2026-12-12:** `capabilities` and the `0xagent mcp` server; Dynamic push is not built.
   - Attention: rules only.
   - Exit: three ai-course tasks from `Ready` merged, with at most one front-door message per task plus real asks.
2. **Phase 2: review + Grok Bot.**
   - The reviewer on `pr.opened`, 0xagent PRs only. **Built 2026-12-11:** `pr` starts it as the lead's child on extends and one-way-door PRs (and any tier set to `auto-after-review`). A review counts for one head commit; a push stops a stale one and starts the next. Its result is posted on the PR. At most two reviews: a FAIL goes to the lead, a second FAIL to Olaf. Auto-merge waits for a PASS at the PR's head; a `human` tier tells Olaf once the review passed.
   - The Grok Bot front door, keeping the same asks and outcomes, plus `--origin` for its schedules. **Built 2026-12-11:** webhook doors from `~/.config/<bot>-finish-wake.env`; `task new/start --origin schedule:<name>|event:<name>`, and only such a task may end with `tell --quiet`.
   - The decision page. **Built 2026-12-11** (`src/pages.ts`): asks, outcomes with open asks, and the pipeline's merge messages are pages; `answer <page-id> "1b, 2a"` settles several decisions at once.
   - Jev classifier in shadow mode. **Built 2026-12-11** (`src/decider.ts`): every question and every message to Olaf also goes to Jev, which records what it would have routed in `.0xagent/decisions.jsonl`; `0xagent decider` compares it with the rules and with Olaf's answers. API shape checked live. **Live since 2026-12-12:** `0xagent decider on|shadow|off` (user config, every repo) and `decider provider jev|openai|gemini` (OpenAI's Decisions API, `gpt-6-luna`; Gemini's, `gemini-decision-1`; keys in `~/.config/0xagent/<provider>.key`). In live mode a confident answer (≥ threshold, default 0.7) decides only what the rules leave open: an unmatched question with a recommendation is answered with it ("decided for you" in the digest, overrule with `steer`); a message without decisions goes now or to the digest (never hidden); and the lead's handoff gets shape advice (it still chooses). Below the threshold or on an error, the rules stand.
3. **Phase 3: lab + shapes.**
   - The plan kind and the lab (from `16-labs.md`). **Built 2026-12-12:** `task new|start --kind plan` starts a planner as the task's lead, and a lead may start a planner for an unready task. The planner writes `decision.md` and a lab page in its run dir, holds its decisions with `ask --batch` and sends them as one page with `tell --link`, then files ready tasks with `task create`. A lead or planner that finishes without a PR closes the task in its source; a done task's worktree is removed. Publishing the lab as an artifact is up to the planner's harness.
   - Sub-leads (depth 3), Team (ask the claim holder) and Swarm (a queue over the task source). **Built 2026-12-12:** a lead under a lead needs `--budget n` (its Worker count; running out tells its lead), and only the top lead opens the PR. `spawn --team` lets builders `message` each other, or the holder of a path with `--to-claim`; others go through the lead. `0xagent swarm <refs>|--ready --max n` queues tasks and the watcher starts them as slots free up. Unlike the table in §3.3, each swarm task still gets a lead, because the lead owns the PR.
   - The plan kind and the lab (from `16-labs.md`).
   - hc runtime (Pi, or Claude Code directly); GitHub issues and Linear task sources. **Built 2026-12-12** (`src/tasksources.ts`): GitHub through the `gh` CLI (`start` labels `0xagent:active` and drops `ready`; `finish` done comments and closes, failed labels `blocked`), Linear through its GraphQL API with the key from `~/.config/0xagent/linear.key`. `taskSource` routes each ref by its prefix; `list` and `create` go to the project's own source. GitHub and Linear checked live on 2026-12-12: create, start, comment, and close after the PR merged.
   - hc runtime (Pi, or Claude Code directly); GitHub issues and Linear task sources. **Built 2026-12-12** (`src/runtimes.ts`), the runtimes only: `"runtime": "hc"` runs each session in a herdr-core (`hc`) terminal, and `"runtime": "headless"` runs `claude -p` or `pi --mode json -p` as one detached process per turn, with its state in `.0xagent/headless/`. Claude models run in Claude Code, every other provider in Pi. Each session gets `OXAGENT_RUN`; a Claude Code session also gets a settings file with the hooks and Agent/Task denied. Pi sessions have no hooks yet. On hc, steer and queue both type into the pane; on headless, queue resumes the session after the current turn and steer kills the turn and resumes at once. On hc, Claude Code stops at its folder-trust dialog in a repo it has not trusted yet (the run shows needs-input): accept it once per repo.
4. **Phase 4: self-improvement.**
   - A weekly run audit: where did the time and rounds go (S04E03 figure 12). **Built 2026-12-12:** `0xagent audit [--days 7] [--tell]` reports per task the wall time, runs per role, verifier and review rounds, red CI, nudges, failed runs, asks and time waiting on Olaf, and who merged; it is saved under `.0xagent/audits/`. The front door schedules it (§7c).
   - Promote repeated review findings to house rules and checks, behind your approval (S04E05 "two keys"). **Built 2026-12-12:** `audit --propose` groups reviewer findings by shared keywords; one that repeats in two or more tasks becomes a decision on one page (rule, check, or neither). Olaf's answer files a task, which goes through the normal reviewed pipeline.

**[R] Language:** TypeScript run by Node's type stripping, zero dependencies (limen does the same on Node 24). This settles `TASKS.local.md` item 7 inside the rewrite rather than as a separate port.

## 11. Open questions

1. **Codex and Pi subagents:** set aside for now (Olaf, 2026-12-10).
2. **ai-course's task rules must follow:** today a job branch moves its own task forward and writes `## Result` (`tasks/README.md`). With updates on `main`, `tasks:check` in branch mode should refuse any change to the own task file. This is a change in ai-course, not in 0xagent.

**Unknown, not guessed:**
- ~~Jev's API shape~~: `POST https://api.typesafe.ai/v1/systemone`, Bearer key, `{model, state, questions: {q: {type: "choice", instructions, criteria}}}` → `answers.q.{choice, confidence, probabilities}` (checked 2026-12-11).
- Whether T3 events (`thread.run_settled`) are reliable enough to drop the watcher's polling fallback.
- How much limen's 23k lines are core versus ops hardening (not measured).

## 12. Decisions made (Olaf, 2026-12-10)

- **Runtimes and harnesses:** T3 runs any provider it supports (Claude, Codex, ...) and needs no Herdr or Pi. Herdr runs Pi, or Claude Code directly for Claude.
- **Templates:** prompts must be easy to change and short; no walls of text (§3.2a).
- **No harness subagents:** every Worker is a separate session that 0xagent spawns and tracks.
- **Depth:** at most 3 levels.
- **Risk tiers drive the pipeline;** what may merge straight away is configured per tier (§5a).
- **Review on the PR,** 0xagent PRs only.
- **No feature-map file:** feature facts go into handoffs.
- **The factory runs no tests;** models verify with the project's tools, and the project's CI holds deterministic checks.
- **Attention router with Jev;** Olaf provides the key.
- **Front doors:** several per project; delivery follows the last one you used (§7b).
- **Task source default:** local task files in `tasks/`, committed; other sources plug in through §4a.
- **Escalation:** a question ladder decides whether Olaf must answer (§7a).
- **T3 spawns any provider from any session** (e.g. a Codex verifier from a Claude lead), so model classes map to provider + model on T3.
- **`extends` tier in ai-course:** Olaf merges (the default stays).
- **Tasks are decoupled from 0xagent:** a ref plus six calls; local, command, GitHub and Linear adapters (§4a).
- **Models per runtime,** on T3 and Herdr alike, with per-role pins (§8). The class for verifier and reviewer is called `independent`.
- **Task updates go out at once:** API calls for remote sources, commits straight to `main` for local files (§4a).
- **Triggers and schedules belong to the front door** (Grok Bot); 0xagent only needs `--origin` (§7c).
- **Version stamp on every run; hook slots per template; the kernel frees every resource a run started** (§3.4–3.6).
- **Decision page** for everything that needs Olaf (§7).
- **Testing prompt changes before they go live** (S04E05 Judge): skipped for now.

Added 2026-12-11:
- **Done means merged.** No standing checks or monitoring of an outcome after the merge, for now.
- **Agents reach Olaf only through `0xagent ask` and `0xagent tell`;** sessions are for debugging (§7).
- **Skipped:** a cross-project inbox, the evidence principle, abstract sandbox workspaces.
- **The new system is called 0xagent** (§0). The old CLI kept its name until phase 1 replaced it.
- **One front door at a time** in practice; the "most recently active" rule needs no refinement now.

Added 2026-12-13:
- **A merged task is a digest line, not a ping** (this replaces "one message when it ends" in §7 for merged tasks). Olaf is pinged for decisions on architecture and product, for risk, for a blocked or failed task, and for a PR that needs his merge. The decision model may still raise a merged task's line to a ping.
