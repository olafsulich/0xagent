# 0xagent doctor and the blocked verdict

Many failed rounds are not code failures: a missing CLI, a broken `node_modules`, a port in use, a browser that will not start, Claude's folder-trust dialog. Those go to the environment, never back to the builders.

## 0xagent doctor

```bash
0xagent doctor [--cwd <repo>]            # the host and the repo
0xagent doctor --job <id> [--fix]        # plus that job's worktree and ports; recorded on the job
```

It prints one line per check (`ok`, `warn` or `FAIL`), with the fix under every problem, and exits 1 when anything fails. Checks:

| check | fails or warns when | fix it prints |
| --- | --- | --- |
| CLIs | `git`, `claude`, `rg`, `jq`, `file`, ImageMagick (`magick` or `identify`) missing: FAIL; `hc`, `agent-browser`, `pi`, `herdr` missing: warn (`herdr` only for the deprecated `OXAGENT_BACKEND=herdr`, [backends.md](backends.md)) | the package to install (`sudo apt install ripgrep` ...); 0xagent never installs it and never uses sudo |
| pi status | with `pi` on PATH: `pi --version` is older than 1.1.0 (no OSC 7501 status, so pi jobs on hc are refused): warn | `npm i -g @earendil-works/pi-coding-agent@latest`; `OXAGENT_BACKEND=herdr` meanwhile |
| herdr-core | with `hc` on PATH: the socket `$XDG_RUNTIME_DIR/herdr-core/<HC_SESSION or default>.sock` exists and a `herdr-core serve` process of this user runs; else warn | open the Herdr app or `hc server start`. Read-only: doctor never runs an hc command, since any of them (even `hc server status`) starts a core |
| node | older than 22, or not on PATH | `nvm install 22` |
| node_modules | the main checkout lacks it (when package.json has dependencies), or the job worktree's link is missing or broken, or its lockfile differs. In a workspace repo ([cleanup.md](cleanup.md#workspace-repos)): FAIL when the worktree has no install of its own (the root `node_modules` is missing or a link, or, for pnpm, a workspace package with dependencies has no `node_modules`), naming what is missing; FAIL, or warn once installed, when the last `worktreeSetup` run failed | `0xagent doctor --job <id> --fix` relinks; a differing lockfile names the install command; a workspace names its install (`pnpm install --frozen-lockfile --prefer-offline`) or `worktreeSetup` command, and `--fix` runs it |
| ports (`--job`) | one of the job's ports is held (`ss -ltnp`) | stop the stale server, or use another job port |
| disk | under 2 GB free: FAIL; over 90% used: warn | `timeout 120 0xagent cleanup --dry-run` |
| memory | MemAvailable under the memory guard's minimum: warn | names the finished jobs that still hold memory, with the `0xagent cleanup --dry-run` that shows what closing them frees; else wait, or close idle panes of finished jobs |
| swap | no swap (`SwapTotal` 0): warn, because a full memory then means the OOM killer ends processes | a 2-4 GB swapfile or zram, set up by hand; 0xagent never uses sudo |
| tmp | the temp folder is a tmpfs (its files are RAM) with over 1 GB in use: warn | `timeout 120 0xagent cleanup --dry-run` lists the Claude scratch folders of finished jobs it would remove |
| claude trust | the repo root is not trusted in `~/.claude.json` (`projects[<repo>].hasTrustDialogAccepted`); skipped for pi jobs | once, by hand: `cd <repo> && claude`, "Yes, I trust this folder", `/exit`. Claude offers no supported way to pre-trust from the command line, so 0xagent only reports it and never accepts the dialog |
| chrome | orphan agent-browser Chrome roots (no running job, older than 2h): warn | `timeout 120 0xagent cleanup` |
| t3 (section) | see [the t3 section](#the-t3-section): only when `t3` is on PATH or the backend is t3 | never starts the server |

### The t3 section

`0xagent doctor` adds a `t3` section when the `t3` binary is on PATH or the backend resolves to t3 (with `--job`, the job's backend). Automatic doctor runs (a pane that did not start, a blocked verifier) never include it (the t3 backend is not built yet); only the `0xagent doctor` command adds it. With no `t3` binary and another backend it prints no t3 lines. `OXAGENT_T3_BIN` names the binary to probe; set but empty it disables the section (`npm test` sets it empty, so no test reaches the real t3 or its server). The probes are async with a 5 s timeout, so a dead server cannot hang doctor. They are read-only: 0xagent never starts, restarts or installs the t3 server, and no token appears in the output (the minted token is only used for `tools/list`).

| line | what it checks | status |
| --- | --- | --- |
| `t3 version` | `t3 --version` | FAIL when it fails |
| `t3 service status` | `t3 service status` (with `--base-dir` from `t3.baseDir`) | FAIL when it fails; the fix says to start or fix the service by hand |
| `t3 mcp` | `<t3.url>/mcp` answers an HTTP request (any status) | FAIL when unreachable; the fix names `t3.url` and says 0xagent never starts the server |
| `t3 token` | `t3 auth session issue --subject mcp-client --ttl 1h --token-only` returns a token | FAIL when the mint fails |
| `t3 tools` | `tools/list` has `t3_thread_launch`, `t3_thread_send`, `t3_thread_wait`, `t3_thread_read`, `t3_thread_interrupt`, `t3_thread_organize`, `t3_pending_request`, `orchestrator_capabilities` | FAIL naming the missing ones; warn (skipped) when `t3 mcp` or `t3 token` already failed |
| `t3 credential` | the full-access credential (`$XDG_STATE_HOME/0xagent-t3/full-access.json`, default `~/.local/state/0xagent-t3/`): present or absent, expiry and the resulting ceiling | absent is ok (ceiling `approval-required`); warn when it expires within 3 days, has expired, or is malformed |

The credential picker (`pickCredential` in `lib/t3/cli.mjs`, see [backends.md](backends.md#the-credential-picker-and-its-ceiling)) decides the ceiling that the `t3 credential` line reports.

`--fix` needs `--job` and does only safe, repo-local repairs: it relinks the job worktree's `node_modules` to the main checkout, or in a workspace repo runs the worktree's install or `worktreeSetup` (the same repair `0xagent worker` does). Anything outside the repo is reported, never changed.

With `--job` the result is recorded on the job (`job.doctor {at, why, ok, failed, warnings, fixes}`), adds a `doctor` row to decisions.tsv, and appears in `0xagent digest`.

On the VPS (2026-10-23, read-only, `0xagent doctor --cwd ~/projects/orca`): rg, jq, file and ImageMagick are FAIL (missing); git, herdr, claude, agent-browser, pi, node v24.20.0, disk 7.9 GB free (90% used), memory, Claude trust of the repo and Chrome are ok.

## The blocked verdict

The verifier writes `"verdict": "blocked"` with `"blocked": {"reason": "<one line>", "evidence": "<exact error>"}` and empty failures when it could not test at all because of the environment. 0xagent then:

- **records the round** (`verifier: blocked by the environment, round N (not a code failure; see 0xagent doctor)`). It does not count toward `--max-rounds` and does not take part in stall detection (a stall needs the same failing check in two consecutive rounds; a blocked round has none);
- **runs `0xagent doctor --job` once per blocked round**, logs it (a `doctor` row: `verifier round N blocked: <reason>`) and puts it in the digest (`verifier blocked (environment, not code; do not route to builders): ...`, the doctor result, and its fixes);
- **refuses to finish:** `0xagent done` and `0xagent review` refuse a blocked verdict (`0xagent done --give-up` still works).

The orchestrator prompt says: route nothing to the builders. If a fix is repo-local, run `0xagent doctor <id> --fix` or do it, then start the verifier again. Anything else (a system package, the trust dialog, sudo) goes to Olaf.

## A pane that does not start

When `0xagent run` cannot start or prompt the orchestrator, or `0xagent worker` cannot start or prompt a worker (the trust dialog shows up as `agent name already used ... status=Blocked`), 0xagent runs the doctor for the job, records it, and adds what it found to the error message.
