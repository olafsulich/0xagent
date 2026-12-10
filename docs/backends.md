# Terminal backends: hc, herdr and t3

0xagent starts and drives every pane through a terminal backend:

| Backend | What it is | Who sees the agents |
|---|---|---|
| `hc` (default) | herdr-core (`hc`, 0.1.13+), the runtime behind the Herdr desktop app | `hc ls`, and the Herdr app on any machine that has this host added |
| `herdr` (deprecated) | the herdr TUI server (`herdr` 0.9) | the herdr TUI (`herdr agent list`) |
| `t3` (`--kind claude` only) | the `t3 service` (T3 Code), driven over its MCP endpoint | the T3 app: one project per job, one thread per agent; see [t3](#t3-claude-lead-and-workers-as-t3-threads) |

The two do not share agents: a job started on herdr is invisible in the Herdr app, and one started on hc is invisible in the herdr TUI.

## Choosing one

Pick a backend per job with `--backend hc|t3|herdr` on `0xagent new` or `0xagent run`. When 0xagent needs a backend for a job, it takes the first of these that is set:

1. the `--backend` flag (`0xagent run --backend`, or the one `0xagent new --backend` stored on the queued job);
2. the `OXAGENT_BACKEND` environment variable;
3. `"backend"` in the repo's `.0xagent/config.json`;
4. `hc`, the default.

`0xagent new --backend <name>` stores the choice on the queued job; `0xagent run --backend <name>` may override it before the job starts. At start `0xagent run` writes the result as `job.backend`, and from then on `job.backend` is the single source of truth: every later command on that job (`worker`, `steer`, `stop`, `done`, `resume`, the watcher, handoffs, cleanup) uses it, whatever the flag, `OXAGENT_BACKEND` or the config say then. Jobs from before backends existed have no `job.backend` and stay on herdr.

`0xagent doctor` shows which backend each source (flag, `OXAGENT_BACKEND`, `.0xagent/config.json`, default) resolves to, and which one wins.

`herdr` stays accepted but is deprecated: it is the fallback to the herdr TUI for jobs already running there and for Pi older than 1.1.0, and will go away.

### t3: claude lead and workers as T3 threads

`t3` runs `--kind claude` jobs only. `0xagent new --backend t3` and `0xagent run --backend t3` (and `OXAGENT_BACKEND=t3` or the config) refuse any other kind with `the t3 backend runs --kind claude jobs only; this job is kind pi (docs/backends.md)`. `0xagent run` also refuses, before a worktree, port or thread exists, when the t3 server is not reachable. 0xagent never starts the t3 server.

What each command does on a t3 job (`job.backend` is `t3`):

| Command | On t3 |
|---|---|
| `0xagent run` | creates the worktree, then `openGroup`: the worktree becomes one T3 project (`job.t3.projectId`) and `<worktree>/.claude/settings.local.json` gets 0xagent's hooks (see below); then `start`: the lead is a thread whose first message is the lead prompt. `job.lead.threadId` and `<job>/agents.json` (thread id -> `{ worker: "orchestrator", role, backend: "t3", threadId }`) record it. There is no pane, so `job.pane` stays empty; the t3 watcher still starts (see [t3 watch and wakes](#t3-watch-and-wakes)). |
| `0xagent worker` | one more thread in the same project (`openGroup` ran once per job), its first message the worker or verifier prompt. `job.workers[].threadId` and an `agents.json` entry (`{ worker, role }`) record it. A worker name only has to be unique within the job. `--pane` is refused. |
| `0xagent steer` | when the thread has a pending **question** and the text equals one option label (case-insensitive, trimmed), the question is answered (`t3_pending_request respond`; see [steer answers](#steer-answers-a-pending-question)). Otherwise `prompt` into the lead's thread (or `--to <worker>`'s) with delivery `steer`: T3 queues it behind the running turn, so there is no inbox hop. A refused prompt fails the command and is recorded as a failed steer. A finished t3 job is not steered: its threads are archived. |
| `0xagent stop` | interrupts every live thread (once each) and nothing else: no close, no archive, so the threads stay open in the T3 app and the job can resume. |
| `0xagent done` | after the job is marked done or failed (`--give-up` too), `closeGroup` over every thread of the job: lead, workers, verifier, retired leads and every thread in `agents.json`. Each thread is interrupted when still working, then archived. History stays: no thread delete, no `t3 project remove`. `--keep` skips it. |

`0xagent done` runs inside the lead's own thread, and interrupting that thread ends the process. So `0xagent done` and `0xagent stop` settle the thread they run in (`T3CODE_THREAD_ID`) last, after the job record, the finish wake and the cleanup output are written.

`0xagent resume` does not reattach t3 threads yet, and handoff on t3 is later work.

#### t3 watch and wakes

`0xagent run` starts the detached watcher (`0xagent watch <id>`) for a t3 job although it has no pane. It never reads a screen or thread text. State comes from T3 only, by `bk.events` for the job's thread ids (lead, workers, verifier): `thread.run_settled`, `thread.needs_input` and `thread.input_resolved` from `events/poll`; when that call fails, the adapter falls back to `t3_thread_wait` plus a status read per thread inside `bk.events`. Events for any other thread are ignored. Each event maps per D2:

| Event | 0xagent state |
|---|---|
| `thread.needs_input` | needs-input |
| `thread.input_resolved` | working |
| `thread.run_settled`, outcome `completed` | settled |
| `thread.run_settled`, outcome `failed` | error |
| `thread.run_settled`, outcome `interrupted` or `cancelled` | stopped |

A thread with no event yet starts from one `bk.status` read, so a restarted watcher knows who is working. The watcher passes the adapter's cursor (an object, opaque to it) back unchanged on every `bk.events` call, asks for at most one poll interval (`timeoutMs`), and logs `t3 events source: poll` or `t3 events source: wait (...)` in `watcher.log` whenever the adapter's `source` changes, so a log shows whether `events/poll` or the `t3_thread_wait` fallback supplied the state.

- **Needs-input.** The lead's `needs_input` starts an episode. The watcher reads `bk.question(leadThread)` (a question: `t3_pending_request` list and read; an approval: the latest `approval_request` item) and posts the needs-input webhook once. `input_resolved` ends the episode; a later `needs_input` is a new one. Workers' needs-input is tracked (a blocked worker counts as live) but posts nothing, as on hc.
- **Webhook fields.** The existing `kind`, `job`, `title`, `status` (`blocked`), `question` are unchanged. A t3 payload has no `pane` and adds `options` (`[{ label, description }]`, empty for an approval), `link` (the T3 thread link or `null`) and `threadId`. The webhook config and its secrecy rules are the finish webhook's. A lead whose run settled and stays idle for the grace (60 s), with no worker live and the job not at a gate or in review, posts `stuck` (or `needs-input` when a question is pending) once per settle; a failed lead run posts `stuck`.
- **Finish wakes.** A worker whose run settled and whose `results/<name>.json` exists wakes the lead once, by `t3_thread_send` into the lead thread: delivery `queue` while the lead is working, `now` (T3 mode `auto`) when it is idle or its state is unknown. A run that settled (or failed) with no result file gets the existing ended-without-result wake after the 60 s grace. An interrupted run wakes nobody, unless the worker was steered after its woken result (next bullet). `0xagent wake <id>` runs one pass on t3 with states read from `bk.status`.
- **Steer-after-result gap.** A worker steered after its result file was written (the result is already woken) that settles without rewriting it wakes the lead once per steer: `worker <name> ended after a steer without a new result (thread settled: completed|failed|interrupted)`, same delivery (`queue` while the lead works, `now` when idle), after the grace. The steer is the newest `job.steers` entry to that worker (not failed) or file in `steer/delivered/<worker>/` that is newer than the result; it is recorded in `job.wakes.afterSteer[<worker>].steerAt`. A rewritten result gets only the normal finish wake. The same rule on hc: the worker's pane is gone (`pane gone`).
- **Inbox steers** waiting for a thread are delivered the same way: `queue` while it works, `now` when idle.

#### Steer answers a pending question

`0xagent steer <id> [--to <worker>] "text"` on a t3 thread first asks `bk.question(thread)`. If a **question** is pending and `text` equals an option label (case-insensitive, trimmed), `bk.respond(thread, requestId, label)` answers it with the option's own label; nothing is sent as a message and the steer is recorded as `answered`. Any other text, no pending question, or an answer T3 refuses is sent as a message, as before. A plain message declines a pending **approval** (spike/32), so approvals are approved or declined by wording the reply, not by an option.

#### Permissions: settings.local.json and the allow-all hook

A headless MCP credential can launch only `approval-required` threads, and Claude ignores `permissions.allow: ["*"]` and the worktree's `defaultMode`. So `openGroup` writes `<worktree>/.claude/settings.local.json` (listed in `.git/info/exclude`, never committed; the handoff skill is copied to `<worktree>/.claude/skills`) with:

- the PostToolUse handoff hook and the SessionStart identity hook (a T3 thread gets no env, only `T3CODE_THREAD_ID`, which `agents.json` resolves);
- the lead guard as a PreToolUse hook on `Edit|Write|...`: it still blocks, because Claude ranks a block above an allow;
- the **allow-all PreToolUse hook on `*`**, which answers `permissionDecision: "allow"` for every tool call, so nothing prompts.

The T3 app still labels such a thread **Supervised** (it is `approval-required`) although nothing prompts. When Olaf's full-access credential exists (`$XDG_STATE_HOME/0xagent-t3/full-access.json`, see the credential picker below), threads are launched `full-access` instead; the hook stays and is harmless.

The t3 settings live in a `t3` block in `.0xagent/config.json`:

```json
{
  "backend": "hc",
  "t3": {
    "url": "http://127.0.0.1:3773",
    "baseDir": null,
    "provider": "claudeAgent"
  }
}
```

| Key | Default | Meaning |
|---|---|---|
| `url` | `http://127.0.0.1:3773` | the `t3 service` endpoint on this machine; 0xagent never starts, restarts or installs it |
| `baseDir` | `null` | the T3 base dir; `null` means the T3 service default |
| `provider` | `claudeAgent` | the T3 provider that runs the agents |

Unknown keys in the `t3` block are rejected. There is no access or allow setting: permissions follow locked decision D1. Each thread is launched `approval-required`, and 0xagent's allow-all PreToolUse hook (on `*`, in the worktree's `.claude/settings.local.json`) approves every tool call, so nothing prompts; 0xagent's own lead guard still blocks, because a block outranks an allow. The T3 app may still label such a thread "Supervised" although nothing prompts.

#### The credential picker and its ceiling

`lib/t3/cli.mjs` `pickCredential()` chooses the token 0xagent talks to the t3 MCP server with:

| Situation | Token used | Ceiling returned |
|---|---|---|
| A full-access credential exists (`$XDG_STATE_HOME/0xagent-t3/full-access.json`, default `~/.local/state/0xagent-t3/`, with `token` and `expiresAt`) and has not expired | that credential | `full-access` |
| No credential, or it is expired or malformed (a one-line warning says which) | the minted `mcp-client` token (`t3 auth session issue --subject mcp-client --ttl 1h`, cached at mode 600 in `$XDG_RUNTIME_DIR/0xagent-t3/token`) | `approval-required`, plus the allow hook (D1) |

A missing credential is normal, not a failure.

#### 0xagent t3 login: the full-access credential

`0xagent t3 login [--url <t3 server>] [--callback-port <n>] [--cwd <repo>]` signs 0xagent in at the T3 server so new threads launch in `full-access`. The server defaults to the repo's `t3.url` (else `http://127.0.0.1:3773`); only its origin is used. Steps (`lib/t3/oauth.mjs`):

1. Reads `/.well-known/oauth-protected-resource/mcp` (the `resource`) and the authorization server metadata.
2. Registers an MCP OAuth client at `/oauth/mcp/register` (`client_name` 0xagent, `token_endpoint_auth_method` none, one loopback `redirect_uri`), builds a PKCE S256 challenge and a random `state`.
3. Prints the **approval URL** (`/oauth/mcp/authorize?...`). Olaf opens it and approves in his browser. 0xagent never approves its own sign-in and never uses a pairing code.
4. Gets the authorization code back (below), checks `state` (a mismatch stores nothing), exchanges it with the `code_verifier` at `/oauth/mcp/token`, and stores the credential.

The credential is `{token, expiresAt}` JSON at `$XDG_STATE_HOME/0xagent-t3/full-access.json` (default `~/.local/state/0xagent-t3/`): file mode 600, directory 700, outside every repo, written atomically. It is the file `pickCredential` already reads, so nothing else is configured. It lasts 30 days (the server's `expires_in`, else 30 days). `0xagent doctor` warns 3 days before it expires. When it lapses or is unreadable, 0xagent falls back to `approval-required` plus the allow hook, with a one-line warning; run `0xagent t3 login` again to renew. Nothing secret (token, code, verifier, state) is printed; errors name only the HTTP status.

**How the code gets back.** The redirect goes to `http://127.0.0.1:<port>/callback`, a listener 0xagent opens on a free port (`--callback-port` pins it) for the length of the login (10 minutes). Two ways to deliver it:

- Browser on the same machine as 0xagent: nothing to do, the redirect reaches the listener.
- Browser on Olaf's laptop, T3 and 0xagent on the VPS: forward both ports, then open the printed URL on the laptop. T3 listens on 127.0.0.1 on the VPS, so the approval page needs its own tunnel, and the redirect needs the callback port:

  ```
  ssh -L 3773:127.0.0.1:3773 -L 38500:127.0.0.1:38500 olaf@vps
  0xagent t3 login --callback-port 38500      # on the VPS
  ```

  Replace 3773 with the T3 port. Open the printed URL unchanged (the URL holds `127.0.0.1:3773`, which is the tunnel).
- No callback tunnel: approve with only the T3 tunnel (`ssh -L 3773:127.0.0.1:3773 olaf@vps`). The final redirect page fails to load in the laptop browser; copy the full address from the browser bar and paste it into the terminal where `0xagent t3 login` runs (a TTY is needed for the paste).

#### 0xagent doctor: the t3 section

When the `t3` binary is on PATH or the backend is t3, `0xagent doctor` prints `t3 version`, `t3 service status`, `t3 mcp` (reachable at `t3.url`), `t3 token` (the mint works), `t3 tools` (the eight required tools are in `tools/list`, missing ones named) and `t3 credential` (present or absent, expiry, the ceiling; warns 3 days before expiry and when expired). It never starts, restarts or installs the t3 server and never prints a token. Details: [doctor.md](doctor.md#the-t3-section).

On hc, `0xagent run` prints the orchestrator's terminal: `... backend=hc terminal=t3`.

The hc backend runs Claude Code and Pi agents (see [Pi on hc](#pi-on-hc)). 0xagent never falls back to herdr on its own.

0xagent never starts herdr-core itself. Any hc command, even `hc server status` or `hc connect`, starts a core when none runs, so before every hc call 0xagent checks for the core's socket (`$XDG_RUNTIME_DIR/herdr-core/<HC_SESSION or default>.sock`). Without it `0xagent run` fails at once ("herdr-core is not running ...") and later calls report hc as unavailable. `0xagent doctor` checks the socket and the `herdr-core serve` process the same read-only way.

## Agent identity: agents.json and the git guard

A hook (handoff, lead guard, autonomy) must know which job and which agent it runs for. hc and herdr panes carry that in their env; a T3 thread gets no per-thread env or argv, only `T3CODE_THREAD_ID`. So 0xagent also keeps a map per job:

- **`.0xagent/jobs/<id>/agents.json`** (`lib/agents.mjs`), keyed by the pane id on hc and herdr (the T3 thread id on t3): `{ worker, role, backend, pane, state, at }`, plus `sessionId` and `transcriptPath` once the agent's first hook call recorded them. `role` is `orchestrator`, `worker` or `verifier`.
- **Written** at every agent start (the lead at `0xagent run` and `0xagent resume`, each `0xagent worker` pane, the verifier), at a context handoff (the old pane's record is closed, the successor's pane is recorded) and at every close: `0xagent done`, `0xagent stop` and a failed start close every live record; cleanup closing a worker pane, or an unused duplicate pane, closes that one. Records are never deleted (`state: "closed"`, `closedAt`). A failed write warns and never stops the job.
- **Resolution order** in the hooks: `OXAGENT_JOB` / `OXAGENT_WORKER` when set, source `env`; else `T3CODE_THREAD_ID` looked up in the job's `agents.json`, source `map`. The lead guard applies only when the role is `orchestrator`.

The autonomy guard (`docs/autonomy.md`) does not depend on pane env either: `core.hooksPath` is set in the **job worktree's own config**, for every backend. When 0xagent creates or opens a job worktree (`0xagent run`, `0xagent worker`, `0xagent resume`, a handoff, a restored worktree) it runs `git config extensions.worktreeConfig true` (in the repo's shared config, which git requires) and `git config --worktree core.hooksPath <repo>/.0xagent/hooks` (only in that worktree's `config.worktree`). The main checkout's config keeps its own `core.hooksPath`. `git -C <worktree> config --worktree --get core.hooksPath` shows it.

- **hc and herdr get both:** they can set per-agent env (`caps.perAgentEnv`), so every pane also gets `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=<repo>/.0xagent/hooks` as before. A pane's git stays guarded anywhere, including a commit through the main checkout (`git -C <repo> commit`).
- **A backend without per-agent env (t3)** gets only the worktree config. Git inside the job worktree is guarded; **a commit through the main checkout is not guarded by 0xagent (known gap)**. `0xagent push` and `0xagent land` still check the level.
- The hooks look up the repo's own hooksPath in the local, global or system config with the `GIT_CONFIG_*` env stripped, so they never chain back into 0xagent's own dir when both the env and the worktree config are set.

## Layers: lib/backend/ over lib/term.mjs

0xagent's commands and the watcher never build backend argv themselves. They call the backend interface in `lib/backend/index.mjs` (`reachable`, `openGroup`, `start`, `prompt`, `interrupt`, `status`, `wait`, `question`, `tail`, `session`, `rename`, `list`, `close`, `closeGroup`, `pids`, plus `caps`). `select(name)` picks the adapter for a job's backend; `useBackend` / `assignBackend` in `bin/0xagent.mjs` call it. `lib/backend/herdr.mjs` is the adapter for both hc and herdr: it builds the herdr argv (with `split`, `keys`, `submit`, `panes` and `pane` for verbs the interface does not name) and hands it to `lib/term.mjs`, which runs it on herdr or translates it for hc as described below. Its methods return term's raw `{ code, text, json }`, except `prompt` and `question` below and the screen/keys methods.

### Prompts, questions and the screen (caps.screen, caps.keys)

0xagent's core (`bin/0xagent.mjs`, `lib/watch.mjs`) never reads an agent's pane text and never types keys into it to decide anything. It asks the backend:

- `prompt(handle, text)` returns the send reply plus `delivered`: `true` or `false` when the backend knows whether the prompt took, `null` when it cannot tell at send time. herdr and hc answer `null`; 0xagent then confirms delivery itself from `status()` (the agent goes `working`, or `blocked` on a permission dialog) and retries with backoff, as before. A backend that answers `true`/`false` is believed and not polled.
- `question(pane)` returns `{ question, shown, popup }`: the needs-input question extracted from the screen (ANSI, frames and box lines dropped; the last block, with the question above a block of options), whether the screen reads like a question (`shown`; idle with no question is posted as `stuck`), and a known housekeeping popup (`{ name, keys }` or `null`). The watcher posts `question` in the needs-input webhook and never sees the raw screen.

What needs a terminal screen or keystrokes lives in the herdr adapter (`lib/backend/herdr.mjs`) and is gated by its `caps`. Core reaches it only through `terminal(adapter)` in `lib/backend/index.mjs`, which checks the caps first and, when they are false, skips the behaviour without calling the adapter:

| Behaviour | Adapter method | Needs | When the cap is false |
|---|---|---|---|
| Claude's folder-trust dialog after a lead, worker or successor start (fail fast with the manual fix) | `trustDialog(pane)` | `caps.screen` | no check: a backend without a terminal has no such dialog |
| Enter nudge for a prompt pasted but not submitted (delivery retries, queued mid-turn prompts) | `nudge(handle, pane)` -> `{ nudged }` | `caps.screen` and `caps.keys` | no nudge; delivery is judged by `prompt().delivered` and `status()` alone |
| "Never started" proof before closing a duplicate worker pane (no activity glyphs, empty input box, no task echo) | `screenUnused(pane, task)` | `caps.screen` | nothing is proven unused, so the pane is kept |
| Dismissing Claude Code / Pi housekeeping popups ("Teach auto mode...", session feedback) | `dismiss(handle, popup)` | `caps.keys` | not dismissed; the watcher posts the alert instead |

herdr and hc have both caps, so they behave exactly as before. The popup table is `HOUSEKEEPING_POPUPS` in `lib/backend/herdr.mjs`. Two screen reads stay outside these caps on purpose: the last pane lines quoted in an ended-without-result wake (skipped when `caps.screen` is false) and `interrupt` (ctrl+c), which is a backend verb of its own.

## How hc maps onto 0xagent (lib/term.mjs)

`lib/term.mjs` keeps herdr's verb set as 0xagent's interface (so `herdr agent prompt`, `herdr pane close` and similar in the other docs mean that verb on the job's backend): on herdr each call runs as it always did; on hc each verb is translated to herdr-core's JSON-RPC API (`hc connect`).

| herdr verb 0xagent uses | hc |
|---|---|
| `workspace create`, `pane split` | no empty panes in hc: 0xagent records a pending pane (cwd, env, workspace, parent) in `$XDG_RUNTIME_DIR/0xagent-hc/<pane>.json` and returns its id (`hp-…`; workspaces are `hw-…`) |
| `agent start <name> --kind claude\|pi --pane P -- args` | `terminal.run` of `claude args` or `pi args` with P's cwd and env (pi also gets `PI_PROGRAM_STATUS=1`), labels `oxagent_agent`, `oxagent_pane`, `oxagent_ws`, `oxagent_job` and the [app's](#jobs-in-the-herdr-app) `herdr.space` / `herdr.tab`, hc name = the agent name; then waits for the agent's own status `idle` |
| worker / verifier / successor pane | the same, with `parent` = the terminal of the pane it was split from (the orchestrator, for workers), `outlive_parent` and `no_notify` (hc types no notes into the orchestrator) |
| `agent get`, `agent list` | `terminal.list` / `terminal.get`: status is the agent's own OSC 7501 report (`idle`, `working`, `done`, `blocked`, `error`) |
| `agent prompt` | `terminal.send` |
| `agent send-keys` | `terminal.keys` (key names lower-cased) |
| `agent wait --until …` | polls `terminal.get` |
| `agent rename` | relabels `oxagent_agent` (an hc name is fixed at start) |
| `pane read` | `terminal.read` |
| `pane get`, `pane list` | the terminal behind the `oxagent_pane` label is live |
| `pane close` | `terminal.kill`, then `terminal.rm` |
| `workspace close` | kill and remove every terminal labelled with that `oxagent_ws`; nothing else |

Finish and needs-input detection is unchanged: the watcher reads the same statuses (`done`, `blocked`, `idle`) and the same pane text, now from hc.

Panes on hc are children of `herdr-core hold`; the memory guard and the leftover sweep count those as panes too.

## Jobs in the Herdr app

The Herdr app shows an hc terminal only when it carries the labels `herdr.space=<id>` and `herdr.tab=<id>`; unlabelled terminals stay hidden (herdr-app's `src/SKILL.md` and `defaults/AGENTS.md`). An id the app does not know becomes a new space or tab. So on hc every 0xagent job is **one space**, and its orchestrator, each worker and the verifier are **a tab each**:

| Label 0xagent sets at `terminal.run` | Value |
|---|---|
| `herdr.space` | `sp` + 32 hex, from the job id: the same for every agent of a job |
| `herdr.tab` | `tb` + 32 hex, from the job id and the agent's pane: a successor after a handoff gets a tab of its own |
| `oxagent_space_name`, `oxagent_tab_name` | the names 0xagent wants: `0xagent <job slug>` (the id without its timestamp) and the role (`orchestrator`, the worker's name, `verifier`) |

The app names a space it made this way after its first terminal's folder (here the worktree) and its tabs `1, 2, ...`. Names are set with the app's `space.rename` / `tab.rename`, which store them in the layout the app keeps in the core's `herdr-app` document (`doc.get` / `doc.set`; `{ spaces: [{ id, name, folder, tabs: [{ id, name, root }] }] }`). There is no label for a name. So once an agent is ready, 0xagent waits up to `OXAGENT_HC_NAME_WAIT_MS` (5000) for the app to place its terminal, then writes the names into that document:

- only the `name` of spaces and tabs whose ids 0xagent's labels carry, and only while that name is empty: a name someone gave in the app stays;
- with `doc.set`'s version check, retried on a conflict; the app takes the write like a rename from another screen;
- best effort: a failure never fails a launch. With no layout document (no app has ever drawn this machine) there is no wait. A tab not placed in time is named by the next agent start on this machine, from its labels.

0xagent never writes the `where` label: the app writes it (`<space> / <tab>`, which `hc ls` shows) from its layout, and the worker shows under its orchestrator in the app's Agents list because hc's `parent` is the orchestrator. A space closes when its last tab does, so `0xagent done` / `workspace close` (kill and remove) clears the job out of the app. hc's own notes to the parent stay off (`no_notify`): 0xagent's watcher reports workers.

`OXAGENT_HC_SPACES=off` keeps jobs out of the app (no `herdr.*` labels, no layout writes).

## Pi on hc

Pi has reported its state with OSC 7501, the Program Status Protocol herdr-core reads, since **Pi 1.1.0** (2026-10-07): `working` while a run or compaction is in progress, `done` when a run finished, `idle` at start or after a cancel, `blocked` while an extension dialog or a login waits for you (the message is the dialog title), `error` when a run ended with an error that is not retried. Reports carry no prompts or model output. So hc tracks Pi like Claude Code, natively; no Pi extension is involved.

- The herdr TUI's own Pi integration (`herdr integration install pi`, `~/.pi/agent/extensions/herdr-agent-state.ts`, v8) reports to the herdr TUI's socket only and does nothing in an hc terminal. It can stay installed: under hc it is a no-op, under the herdr TUI it still works.
- Pi normally reports only after the terminal answers its support query (`OSC 7501 ; ?`); herdr-core answers it. 0xagent also sets `PI_PROGRAM_STATUS=1` in its Pi panes, so Pi reports without depending on that probe.
- `0xagent run` checks `pi --version` (with the pane's PATH) for a `--kind pi` job on hc. Older than 1.1.0: it refuses before it makes anything, with the update command (`npm i -g @earendil-works/pi-coding-agent@latest`) and the herdr fallback. `0xagent doctor` shows the same as `pi status`.
- Pi 1.x differs from 0.8x in ways a user notices: the TUI runs fullscreen by default (`tuiMode: "regular"` restores scrollback) and some extension APIs changed (1.0.3, 1.2.0). 0xagent's own Pi hook uses only `tool_result`, `getContextUsage` and `sendMessage(..., { deliverAs: "steer" })`, which 1.4.0 still has.
- Updating Pi with `npm i -g` rewrites the files running Pi sessions load lazily (Pi's own changelog notes codemode failing after an update removed the running install). Installing the new version beside the old one and pointing `pi` at it leaves running seats alone; they pick it up on their next start.

### Telling when a Pi seat is done or blocked (for a seat watcher)

For a script outside 0xagent watching a Pi seat started with hc, for example from the Mac with `hc run --on hetzner --bg ...`:

1. **One-time setup on the machine Pi runs on:** Pi 1.1.0 or later (`pi --version`). herdr-core starts programs with its own minimal PATH (`/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:...`), where neither `pi` nor the `node` its `#!/usr/bin/env node` needs is found, and `hc run` has no `--env`. So start the seat through `env`:
   ```sh
   hc run --on hetzner --bg --name <seat> --cwd <dir> \
     env PATH=/home/olaf/.local/bin:/home/olaf/.nvm/versions/node/v24.20.0/bin:/usr/local/bin:/usr/bin:/bin \
         PI_PROGRAM_STATUS=1 pi [--session-id <id>] [pi args]
   ```
   `PI_PROGRAM_STATUS=1` is optional with herdr-core (it answers Pi's probe) but makes reporting independent of the probe.
2. **Check that it reports:** `hc get hetzner/<t> --json` shows `"reported": true` and `"status": {"app": "pi", "state": "idle"}` a few seconds after start. `reported: false` with `status: null` means an old Pi or `PI_PROGRAM_STATUS=0`.
3. **Done or blocked:** read `hc get hetzner/<t> --json` (or JSON-RPC `terminal.get` through `hc connect`; `hc ls --json` is a compact view without status):
   - `.state`: `live` or `finished` (the program exited: `.exit_code`, `.reason`).
   - `.status.state`: `working`, `done`, `idle`, `blocked`, `error`; `.status.msg` is the session name, the dialog title (blocked) or the first error line (error).
   - `.turn`: goes up each time the status leaves `working`. Record it when the task is sent (`hc send` returns `turn` too); the seat finished that task when `.turn` is higher and `.status.state` is `done` (or `error`). `blocked` needs a person; `idle` after a turn means it was cancelled.
4. **Waiting without polling:** `hc wait hetzner/<t> --timeout 180 --json` returns when the turn ends (`reason: status`, with `status` and `turn`) or the program exits (`reason: exit`). `reason: timeout` (`ended: false`) is a check-in: wait again. `hc events --terminal hetzner/<t> --json` streams one JSON line per change instead.
5. **The answer text:** `hc read hetzner/<t> --lines 60`, or Pi's session file (`~/.pi/agent/sessions/--<cwd with / as ->--/<timestamp>_<session-id>.jsonl` on the machine Pi runs on; pass `--session-id` at start to know the id).
6. **Do not** health-check with `hc server status` or other hc commands against a machine whose core may be down: any hc command starts a core when none runs.

## Limits

- After a context handoff the old agent keeps its hc name (the successor gets the agent name only as a label and, when free, as its hc name). `hc ls` can then show the retired agent under the original name.
- `0xagent worker --pane <id>` takes only a pane 0xagent opened on hc, not an arbitrary terminal.
- hc terminals start with the core's environment plus what 0xagent passes (PATH, OXAGENT_JOB, OXAGENT_WORKER, ports, git hooks; the git hooks are also in the worktree config); the core's own PATH is usually minimal, so 0xagent always passes its PATH. `OXAGENT_PANE_ENV=NAME,NAME` copies more of 0xagent's own variables into every hc pane, for example `OXAGENT_PANE_ENV=NODE_EXTRA_CA_CERTS` for a finish webhook behind a private CA; panes started from a pane pass the same ones.
- Pending pane files live in `$XDG_RUNTIME_DIR` (cleared on reboot); an agent that already runs does not need them.
