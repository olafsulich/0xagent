# Feature map

## General
- Keep in mind:
  - getToken must cache the refreshed token itself: the client calls getToken({refresh:true}) on each request that gets a 401, so a stateless getToken costs a refresh per request.
  - npm test takes about 3 minutes; run it in the background.
  - orka doctor t3 section mints a real 1h mcp-client session token each run (never printed)
  - npm run lint only scans top-level bin/lib/test/scripts, so lib/t3/*.mjs is not syntax-checked by it
  - fake t3 in test/fixtures/t3-fake/t3 logs argv to $T3_FAKE_LOG; tests pass bin and env explicitly
  - test/rebrand.test.mjs greps bin/orka.mjs for 'function jobEnvArgs': keep that helper name
  - bin/orka.mjs must not build herdr argv or call term.call: test/backend-herdr.test.mjs fails on a ["pane|agent|workspace", ...] array there
  - Core must reach screen/keys behaviour via backends.terminal(bk) (caps-gated), never bk.tail/keys/submit directly; test/backend-herdr.test.mjs enforces it statically
  - Job worktrees carry core.hooksPath in config.worktree. git commands in them run orka's guard even without ORKA_JOB, and the job is found from the cwd
  - Job worktrees carry core.hooksPath in config.worktree. Git there runs orka's guard even without ORKA_JOB, and the job is found from the cwd. hc and herdr panes also keep the GIT_CONFIG_* env
- Last verified: 2026-11-18 at 0962cc86ee9231ae066ffb1da7a47d367c08d4d0 (verifier 20261118230720259-stall-after-n-consecutiv, round 1): test/playbooks.test.mjs, test/feature-map.test.mjs, test/feature-map-keep.test.mjs: 26 pass, 0 fail (run inside a worktree whose path contains "stall"). 2026-12-05 at 26a0fa8 (verifier 20261205230625165-backend-seam-herdr-hc-be, round 1): `npm test` 586 pass, 0 fail, including test/backend-herdr.test.mjs, whose argv guard (no herdr argv or term.call in bin/orka.mjs or lib/watch.mjs) passes. 2026-12-05 at c6405c9 (verifier 20261205230625165-backend-seam-herdr-hc-be, round 2): `npm test` 586 pass, 0 fail (results/verifier-5-npm-test.txt); greps for herdr argv and term.call outside lib/backend/ empty, lib/term.mjs unchanged since 7da7c10 (results/verifier-5-checks.txt). 2026-12-06 at 2d71c5a (verifier-4, job 20261206000100284-backend-choice-pick-hc-t, round 1): test/backend-herdr.test.mjs, test/rebrand.test.mjs, test/hc-backend.test.mjs, test/readme-docs.test.mjs, test/workspace-deps.test.mjs: 58 pass, 0 fail (results/verifier-4-regression.txt); the bin/orka.mjs herdr-argv and jobEnvArgs guards hold. 2026-12-06 at 636463468691217b568f26f44bf7fd554018a640 (verifier-4, job 20261206001740910-screen-caps-terminal-onl, round 1): test/backend-herdr.test.mjs, test/needs-input.test.mjs, test/ended-without-result.test.mjs, test/backend-choice.test.mjs, test/hc-backend.test.mjs: 70 pass, 0 fail in one run (results/verifier-4-targeted-tests.txt); the screen/keys grep guards in bin/orka.mjs and lib/watch.mjs hold (results/verifier-4-checks.txt). 2026-12-06 at 2168f5c (verifier-4, job 20261206003752091-agent-identity-hooks-fin, round 1): test/backend-herdr.test.mjs, test/rebrand.test.mjs, test/readme-docs.test.mjs, test/autonomy.test.mjs, test/hermetic-env.test.mjs: pass in the 90-test run (results/verifier-4-touched-features.txt); the jobEnvArgs and herdr-argv guards hold, and no GIT_CONFIG_* env reaches herdr calls (test/worktree-hooks-config.test.mjs)

## Stall detection (stallOf, --stall-after, verifier class sweep)
- Reach: `node bin/orka.mjs new --kind claude --title t --goal g --stall-after 4 --cwd <repo>` (repo after `orka init`); a stall then shows in `orka status <id>`
- Drive: `node --import ./scripts/hermetic-env.mjs --test test/stall-rounds.test.mjs` (feeds results/verifier.json round by round through the real bin/orka.mjs with herdr and claude stubbed on PATH)
- Prove: 10 of 10 pass, including the diagram-framework-shaped fixture (5 fail rounds, disjoint check names: stall kind "rounds" at round 3, still stalled at round 5); `--stall-after 4` delays it to round 4; a pass round resets the count; kind "checks" still fires at round 2; the verifier prompt has "Class sweep" only for kind "rounds". Non-integer and <2 values are rejected before any job is created (see results/stall-after-validation.txt)
- Last verified: 2026-11-18 at 0962cc86ee9231ae066ffb1da7a47d367c08d4d0 (verifier 20261118230720259-stall-after-n-consecutiv, round 1)
- Keep in mind:
  - The fixture drops the real round-5 pass of diagram-framework job 20261017100043258-agent-setup-dark-diagram (real history: fail 2-4, pass 5, fail 6-7, pass 8). Under the real history the rounds stall fires at round 4, not round 3.
  - stallOf returns null when a round in the window is missing from history (gate rounds without a verdict break the count)
  - Real-herdr path not exercised: the tests use herdr and claude stubs; orka status and worker prompts are the real bin/orka.mjs code
# Features

## Orchestrator write guard (Claude PreToolUse)
- Reach: `node lib/orchestrator-guard.mjs claude <jobDir> <worktree>` with a PreToolUse JSON on stdin (no URL; CLI hook, run by Claude Code from `context/claude-settings-lead.json`)
- Drive: pipe `{"tool_name":"Edit","tool_input":{"file_path":"<worktree>/README.md"},"cwd":"<worktree>"}` into the command with a scratch jobDir
- Prove: `npm test -- test/orchestrator-guard.test.mjs` (10 pass); by hand: Edit in worktree -> exit 2 + stderr "orka: the orchestrator pane may not Edit ..." + one `guard` / `refused Edit` / `refused` row in `<jobDir>/decisions.tsv`; Write to `<jobDir>/summary.txt` -> exit 0, no row
- Last verified: 2026-12-05 at b8aaeef207f4a982218abf4e9b34ee116ce2decb (verifier 20261205223133523-verifier-write-guard-and, round 2; the job's changes are uncommitted in that tree). Verifier mode by hand: 11 probes exit as expected (product 2, results/notes/orka.verify.json/orka.features.md 0, job.json/decisions.tsv/tmp/../traversal/symlink-escape 2), 7 refusal rows; results/verifier-5-guard-probes.txt. Lead mode: test/orchestrator-guard.test.mjs 10/10, diff vs b8aaeef empty. 2026-12-06 at 3fe018aceef509bd593f2fb0f564697b461caddc (verifier-5, job 20261206003752091-agent-identity-hooks-fin, round 2): by hand via the real hook with only T3CODE_THREAD_ID (no ORKA_*): lead thread Edit exit 2, builder thread Edit exit 0 (results/verifier-5-byhand-t3-identity.txt); test/orchestrator-guard.test.mjs and test/verifier-guard.test.mjs pass in the 614-test `npm test` (results/verifier-5-npm-test.txt). The verifier-mode probe list from b8aaeef was not re-run. 2026-12-06 at 2168f5c (verifier-4, job 20261206003752091-agent-identity-hooks-fin, round 1): test/orchestrator-guard.test.mjs and test/verifier-guard.test.mjs pass in a 90-test run with the other touched files (results/verifier-4-touched-features.txt)
- Keep in mind:
  - it matches only Edit, Write, MultiEdit and NotebookEdit; Bash is not watched (the prompt and docs/autonomy.md say so)
  - the guard log header is written once; a refusal row needs `decisions.tsv` inside the job dir
  - --verifier flips the guard to an allowlist: only <jobDir>/results/, <jobDir>/notes/ and <worktree>/orka.verify.json|orka.features.md (+ legacy orca.*); prove with node --test test/verifier-guard.test.mjs (12 pass)
  - verifier mode resolves a dangling leaf symlink before checking; Bash is not guarded in either mode

## Checks ratchet (verifier round, lib/checks-ratchet.mjs)
- Reach: no URL; CLI: `orka worker <id> --role verifier` snapshots the checks file to `<jobDir>/verify-snapshot.round-<N>.json`, and the fold runs in `orka status` / `orka done` / `orka digest` (bin/orka.mjs withChecksRatchet)
- Drive: `node --import ./scripts/hermetic-env.mjs --test test/checks-ratchet.test.mjs test/verifier-lock.test.mjs`; or import `ratchet` from lib/checks-ratchet.mjs with two strings
- Prove: `node --import ./scripts/hermetic-env.mjs --test test/checks-ratchet.test.mjs` 14/14 and `test/verifier-lock.test.mjs` 11/11 (results/verifier-5-verifier-lock-hermetic.txt); 11 independent probes of `ratchet()` in results/verifier-5-ratchet-probes.txt (reorder blocks, equals change blocks, weaker step + added step blocks, stronger step + added step ok, includes lengthened ok, emptied/unparseable blocks, script edit blocks)
- Last verified: 2026-12-05 at b8aaeef207f4a982218abf4e9b34ee116ce2decb (verifier 20261205223133523-verifier-write-guard-and, round 2; uncommitted). Plain `node --test` of verifier-lock fails in an orka pane (leaked GIT_CONFIG hooks, see General); use the preload
- Keep in mind:
  - script (non-JSON) checks: any content change blocks, added lines included (a new script file is accepted as written)
  - the fold covers every reader of results/verifier.json: wake (ratchetedRaw, the wake says `verdict fail` and names checks-ratchet), status, digest, done, review, the next round (withChecksRatchet)
  - JSON steps: a reordered step is blocked (over-strict, not a silent weakening); a changed `note` key on a step also blocks (the key set must match)
  - the snapshot sits at the job dir root (verify-snapshot.round-N.json), which the verifier guard refuses, so the verifier cannot rewrite its own baseline

## Thin orchestrator prompt and lead settings
- Reach: `npm test -- test/thin-orchestrator.test.mjs` (the lead pane wiring is built by `paneExtras` in `bin/orka.mjs`; `grep -n "solo" bin/orka.mjs` prints nothing)
- Drive: the test calls the real `orchestratorPrompt` for each playbook and the real `paneExtras` for lead and worker panes
- Prove: 7 pass; lead `claude-settings-lead.json` has PreToolUse matcher `Edit|Write|MultiEdit|NotebookEdit`, worker `claude-settings.json` has no PreToolUse, `pi-lead.mjs` imports `piGuardExtension`
- Last verified: 2026-11-22 at commit `32b0b4f4ca1e9189bf293c78f5df1b6cf800e218`
- Keep in mind:
  - the Pi lead path is proven by the extension contract (`piGuardExtension` with a fake `pi.on`), not by a live pi process
  - no solo playbook exists; the multi-worker model is unchanged

## Orchestrator docs (thin role)
- Reach: `grep -n orchestrator-guard README.md docs/*.md` (hits docs/autonomy.md, docs/workers.md, docs/layout.md, docs/models.md)
- Drive: read docs/autonomy.md "Orchestrator guard" section
- Prove: `npm test -- test/readme-docs.test.mjs` (8 pass)
- Last verified: 2026-11-22 at commit `32b0b4f4ca1e9189bf293c78f5df1b6cf800e218`
- Keep in mind:
  - docs say "There is no solo mode" and say the guard is not a sandbox
  - Run tests only via npm test (hermetic env preload); the ended-without-result wake needs a first tick to stamp job.wakeSeen before the grace can elapse

## Watcher idle alerts: waiting, stuck, needs-input
- Reach: `orka watch <id>` (detached watcher on a running job); the decision logic is `watchJob` in lib/watch.mjs, wired to `workersLive` in bin/orka.mjs (cmdWatch deps)
- Drive: no UI. Fake herdr + watchJob deps in test/needs-input.test.mjs (lead idle, `workersLive` true/false, pane with or without a question)
- Prove: `npm test -- test/needs-input.test.mjs` (23/23 at 34ec74f, 2026-11-22); expects `waiting <id>: workers live` and no post when workers are live; one `kind: "stuck"` post when no worker is live and the pane shows no question; `kind: "needs-input"` when the pane shows a question
- Last verified: 2026-12-05 at 26a0fa8 (verifier 20261205230625165-backend-seam-herdr-hc-be, round 1): `npm test` 586 pass, 0 fail, the needs-input tests among them (results/verifier-4-npm-test.txt); the watcher's herdr calls now go through lib/backend/ and were checked argv-identical to 7da7c10 (results/verifier-4-differential.txt). Round 2 at c6405c9: `npm test` 586 pass, 0 fail (results/verifier-5-npm-test.txt); the live `orka watch` path was not run. 2026-12-06 at 636463468691217b568f26f44bf7fd554018a640 (verifier-4, job 20261206001740910-screen-caps-terminal-onl, round 1): test/needs-input.test.mjs (23) and the watcher's question/dismiss tests in test/backend-herdr.test.mjs, incl. the caps-false test (no screen or key call, the question still posted): pass in the 70-test run (results/verifier-4-targeted-tests.txt); the live `orka watch` path was not run again (it would drive a real herdr pane)
- Keep in mind:
  - `deps.workersLive` absent = legacy path; production always supplies it, so a question-less idle lead posts `stuck`
  - Mismatch, open: docs/webhooks.md says a throwing `workersLive` keeps the legacy needs-input post, but lib/watch.mjs treats a throw as not live, so a question-less pane posts `stuck`. The throw test only uses a pane with a question, so it does not catch this
  - Verified with the watchJob harness only; no live herdr watcher run (the live `orka watch` path was not exercised in rounds 1 or 2)
  - watchJob deps are question(pane) -> {question, shown, popup} and dismiss(agent, popup); readPane/sendKeys are gone. HOUSEKEEPING_POPUPS now lives in lib/backend/herdr.mjs

## Ended-without-result wake
- Reach: `orka wake <id>` (one pass of the watcher's wake tick, bin/orka.mjs wakeTick) and `orka wake <id> --live` (prints `workers live: true|false`). Direct CLI reach on the live job was NOT run in round 2: the permission classifier denied the call, so this entry is proven through the spawnSync harness only
- Drive: `npm test -- test/ended-without-result.test.mjs` builds a scratch repo with a fake herdr (status-<name>, pane-<name>, text-<name> files) and runs the real CLI via spawnSync; `ago()` backdates job.wakeSeen past the grace
- Prove: same command, 4/4 at 34ec74f (2026-11-22). Expects one wake with "ended its turn without a result" plus the last pane lines, `job.wakes.endedWithoutResult.<name>` set, no second wake, no wake within grace, no wake when the result file exists, `--dry-run` writes nothing
- Last verified: 2026-12-05 at 26a0fa8 (verifier 20261205230625165-backend-seam-herdr-hc-be, round 1): `npm test` 586 pass, 0 fail, including the ended-without-result tests (results/verifier-4-npm-test.txt). Round 2 at c6405c9: `npm test` 586 pass, 0 fail (results/verifier-5-npm-test.txt). Direct `orka wake` on a live job not run this round. 2026-12-06 at 636463468691217b568f26f44bf7fd554018a640 (verifier-4, job 20261206001740910-screen-caps-terminal-onl, round 1): `node --import ./scripts/hermetic-env.mjs --test test/ended-without-result.test.mjs` 4/4 pass (the excerpt now goes through tui().screen; results/verifier-4-targeted-tests.txt)
- Keep in mind:
  - The grace starts only when a tick first sees the worker ended (job.wakeSeen); `WAKE_GRACE_MS` env overrides the 60s default
  - A worker that is done or idle with no result counts as live (workersLive true) until its wake is delivered or held, so the lead is never posted `stuck` in that window
  - The last-pane excerpt is the one pane read core still makes (bin/orka.mjs ~3458, base ~3480), gated by tui().screen. The screen/keys job did not move it; it is not trust, nudge, activity, popup or question, so it is outside its move list

## Workspace deps per worktree (pnpm-workspace.yaml, package.json workspaces, worktreeSetup)
- Reach: `node bin/orka.mjs doctor --job <id>` in a repo that is a pnpm (or package.json) workspace, with a job worktree (no URL; CLI)
- Drive: `bash results/verifier-r2-proof.sh` (job results dir): builds pnpm-workspace fixtures in a scratch dir (packages/core, apps/web with "@fx/core": "workspace:*"; main + job worktrees in each of the cases: real empty root node_modules, root symlink to main, none, worktreeSetup failing and succeeding; single-package repo) and runs the real `bin/orka.mjs doctor --cwd <fixture> --job <id> [--fix]` with pnpm 9 via an npx shim on PATH
- Prove: `node --import ./scripts/hermetic-env.mjs --test test/workspace-deps.test.mjs` (13 tests); the script output (results/verifier-r2-workspace-proof.txt): doctor fails with the fix line, `--fix` runs `pnpm install --frozen-lockfile --prefer-offline` in the worktree, doctor node_modules ok after, require.resolve('@fx/core') from the worktree apps/web prints the job's value, main's node_modules/.pnpm/lock.yaml mtime unchanged, single-package worktree gets a link and a real dir stays real
- Last verified: 2026-12-05 at 97ca7ed602c0c6a9f870b194d77e22ddcf4a49a6 (verifier 20261205213848494-deps-per-worktree-pnpm-w, round 2; the job's changes are uncommitted in that tree). 2026-12-06 at 2d71c5a (verifier-4, job 20261206000100284-backend-choice-pick-hc-t, round 1): test/workspace-deps.test.mjs in a 58-test run with the other regression files: pass (results/verifier-4-regression.txt); the proof script was not re-run; orka doctor now also prints a backend line (see Per-job backend choice)
- Keep in mind:
  - round 1 OPEN case (real but incomplete root node_modules) is fixed and proven at round 2: planDeps plans the install in place for a real root dir with a missing package node_modules
  - a failing worktreeSetup leaves node_modules absent, so doctor reports FAIL with the hook's fix line; a succeeding hook that installs nothing at the root keeps doctor failing too (by design, it reruns at each worker)
  - the proof script checks main by node_modules mtime: a hash of `find` output with absolute paths gave a false "CHANGED" (observation error, not a product change)

## Checks not run (verifier notRun, "pass, N checks NOT run", gate skipped steps)
- Reach: `orka status <id>` or `orka done <id>` on a job whose results/verifier.json is a pass with a skipped check or a `notRun` list (CLI, no URL); `orka digest <id>` shows the verifier and gate lines
- Drive: `node --import ./scripts/hermetic-env.mjs --test test/not-run.test.mjs test/wake-not-run.test.mjs` (the first file runs the real bin/orka.mjs with a herdr stub; the second calls renderDigest and readResult). By hand: a scratch repo, `orka init`, `orka new --no-gate`, set job.verifier.notRun, then `orka digest <id> --cwd <repo>`
- Prove: round 1 of verifier 20261205221037065-skipped-checks-shown-in- (uncommitted): npm test 541/541 including the 11 new tests; the real `orka digest` output is in results/verifier-4-digest-cli.txt and matches the spec lines
- Last verified: 2026-12-05 at 775d0083148de02a9a85ec005092e6d0be712398 (job 20261205221037065-skipped-checks-shown-in-, uncommitted; verifier round 1)
- Keep in mind:
  - a stale pass prints `verifier: pass (STALE, ...)` with no notRun names: verifierLine returns before the notRun part (not a clean-pass line, but the names are missing)
  - gate skips come from the latest gate round only (job.gates.history.at(-1)); an earlier round skip does not carry into a later verifier round
  - orka verify has no check here: the job has no orka.verify.json, and that file is browser steps, so the CLI acceptance is proven by npm test

## Per-job backend choice (--backend, ORKA_BACKEND, repo config "backend", t3 block, t3 refusal)
- Reach: CLI only, no URL. `node bin/orka.mjs new --title t --goal g --cwd <repo> [--backend hc|t3|herdr]`, then `node bin/orka.mjs run <id> --cwd <repo> [--backend ...]`; `orka doctor --cwd <repo>` prints the `backend:` line (each source and the winner)
- Drive: a scratch repo under /tmp: `git init -b main`, an empty commit, `orka init --cwd <repo>` BEFORE any further commit (a pane's git hook refuses a commit in a repo that is not an orka repo: "not an orka repo"); write `.orka/config.json` keys `backend` and `t3` with python3, then run the commands above
- Prove: `node --import ./scripts/hermetic-env.mjs --test test/backend-choice.test.mjs` (8 pass; precedence, t3 refusal from each source, t3 block validation, doctor lines, hc jobs). By hand at 2d71c5a: `new --backend t3` stores `"backend": "t3"`; `ORKA_BACKEND=hc orka run` and plain `orka run` both fail with `the t3 backend is not built yet (docs/backends.md)` and the job file is byte-identical afterwards (results/verifier-4-byhand-t3.txt); a `t3` block with `access` fails naming the key (same file); doctor lines in results/verifier-4-byhand-doctor.txt
- Last verified: 2026-12-06 at 2d71c5a (verifier-4, job 20261206000100284-backend-choice-pick-hc-t, round 1): the commands above, results in the job's results/ (verifier-4-backend-choice.txt, verifier-4-byhand-t3.txt, verifier-4-byhand-doctor.txt)
- Keep in mind:
  - job.t3 is never written: the field is optional and absent on every job for now (the spec says "empty")
  - the t3 section of docs/backends.md describes the permission model of the unbuilt backend in the present tense (approval-required threads, allow-all hook); read it as design, not behaviour
  - an orka run that would start on herdr or hc is not exercised by hand here (it would start real panes); the stored-choice and config/env order is proven with the fake hc and failing herdr stubs in test/backend-choice.test.mjs
  - on this machine orka doctor exits 1 from unrelated tools (rg, jq, file, ImageMagick, claude trust); the backend line itself is ok or warn as set

## agent-identity
- Reach: no URL; CLI hooks. `node lib/handoff-hook.mjs claude <jobFile> <jobDir> <config>` (PostToolUse JSON on stdin) and `node lib/orchestrator-guard.mjs claude <jobDir> <worktree>` (PreToolUse JSON on stdin), run with only `T3CODE_THREAD_ID` in the env (no ORKA_*/ORCA_*). The map is `<jobDir>/agents.json`, written by `orka run`, `orka worker`, `orka done`, `orka stop`
- Drive: `node --import ./scripts/hermetic-env.mjs --test test/agent-identity.test.mjs test/agents-map.test.mjs test/worktree-hooks-config.test.mjs`. By hand: a scratch repo with `git worktree add`, `git config extensions.worktreeConfig true` and `git config --worktree core.hooksPath <dir>`; a job file plus `agents.json` mapping `thread-lead` to orchestrator and `thread-b` to builder; pipe an Edit into the guard with `env -i PATH=... T3CODE_THREAD_ID=...`
- Prove: `test/agent-identity.test.mjs` 5/5, `test/agents-map.test.mjs` + `test/worktree-hooks-config.test.mjs` 4/4 (round 1 at 2168f5c). By hand at 2168f5c: lead thread Edit refused (exit 2, "orchestrator pane may not Edit"), builder thread Edit allowed (exit 0); decisions.tsv gets a `refused Edit` row; agents.json gets `sessionId` for both threads and a second session does not overwrite it (results/verifier-4-byhand-t3-identity.txt). `git -C <worktree> config --worktree --get core.hooksPath` prints the hooks dir; the main checkout's `core.hooksPath` is unset.
- Last verified: 2026-12-06 at 3fe018aceef509bd593f2fb0f564697b461caddc (verifier-5, job 20261206003752091-agent-identity-hooks-fin, round 2): `test/agent-identity.test.mjs` 5/5, `test/agents-map.test.mjs` + `test/worktree-hooks-config.test.mjs` + `test/autonomy.test.mjs` 22/22, `test/handoff-hook.test.mjs` + `test/orchestrator-guard.test.mjs` + `test/verifier-guard.test.mjs` 29/29, `npm test` 614 pass / 0 fail (exit 0), `npm run lint` 0 problems (exit 0) (results/verifier-5-npm-test.txt, verifier-5-npm-lint.txt, verifier-5-identity-tests.txt, verifier-5-wiring-tests.txt, verifier-5-hook-tests.txt). By hand with only T3CODE_THREAD_ID: guard lead thread exit 2 "orchestrator pane may not Edit", builder thread exit 0; handoff hook records sess-A on first call, a second session sess-B leaves sessionId sess-A (results/verifier-5-byhand-t3-identity.txt). A scratch repo: `git -C <worktree> config --worktree --get core.hooksPath` prints the hooks dir, main `config --get core.hooksPath` empty. Earlier: 2168f5c3cb11846aa0ef667d3b2eae95a21d9a1f (verifier-4, job 20261206003752091-agent-identity-hooks-fin, round 1): the three acceptance files above pass, and test/handoff-hook.test.mjs, test/orchestrator-guard.test.mjs, test/verifier-guard.test.mjs pass 29/29 (results/verifier-4-identity-tests.txt, verifier-4-wiring-tests.txt, verifier-4-preexisting-tests.txt). `npm test` and `npm run lint` were not re-run by this verifier: orka's gate round 1 already passed them.
- Keep in mind:
  - The guard's mode follows the map role only for a T3CODE_THREAD_ID identity; with ORKA_WORKER set (hc), the argv (--verifier or lead) decides, as before
  - recordSession is first-wins: a successor needs a new agents.json key (a new thread or pane), not a reused one, or its session is never recorded

## t3 client (lib/t3: MCP client, CLI wrappers, credential picker, doctor t3 section)
- Reach: no URL for the modules (nothing outside lib/doctor.mjs imports lib/t3 yet). CLI: `node bin/orka.mjs doctor --cwd <repo>` prints the `t3 ...` lines when `t3` is on PATH or the backend is t3. Live server: `http://127.0.0.1:3773/mcp` (systemd user unit t3-code; GET answers 401)
- Drive: `node --import ./scripts/hermetic-env.mjs --test test/t3-mcp.test.mjs test/t3-cli.test.mjs test/t3-doctor.test.mjs` (fake HTTP server, fake t3 at test/fixtures/t3-fake/t3). By hand: `XDG_STATE_HOME=<scratch> node bin/orka.mjs doctor --cwd <repo>` with a scratch `orka-t3/full-access.json` (token + expiresAt); a bad-token `createClient` call against 3773 (expects T3McpError status 401, two getToken calls)
- Prove: at 704e784 (verifier-4, job 20261206032925040-t3-client-mcp-client-and, round 1): t3-mcp 9/9, t3-cli 12/12, t3-doctor 5/5 (results/verifier-4-t3mcp.txt, verifier-4-t3cli.txt, verifier-4-t3doctor.txt). Live `orka doctor`: t3 version v0.1.14, service status, mcp reachable (HTTP 401), token mint works, all 8 required tools present (62 listed), credential absent = ok (results/verifier-4-live-doctor.txt). Scratch credential expiring in 20 days: ok, ceiling full-access; in 2 days: warn, the token value absent from output (results/verifier-4-live-doctor-fa-20-days.txt, verifier-4-live-doctor-fa-2-days.txt). Live 401 probe: T3McpError, status 401, no token in the message (results/verifier-4-live-401-probe.txt)
- Last verified: 2026-12-06 at 704e784 (verifier-4, job 20261206032925040-t3-client-mcp-client-and, round 1). `npm test` 640 pass, 0 fail (results/verifier-4-npm-test.txt); `npm run lint` 0 problems (results/verifier-4-npm-lint.txt)
- Keep in mind:
  - getToken must cache the refreshed token itself: callers pass getToken({refresh:true}) on a 401 and a stateless getToken costs a mint per request
  - pickCredential reads `$XDG_STATE_HOME/orka-t3/full-access.json`; job 10 (`orka t3 login`) does not exist yet, so only a hand-written file reaches the full-access branch
  - tokenPath falls back to tmpdir (`orka-t3-<uid>/token`) when XDG_RUNTIME_DIR is unset; the spec names only XDG_RUNTIME_DIR
  - the doctor's days-left is floored: a credential 2 days from expiry prints "in 1 day" (the warn is still right)
  - pathPrefix puts ~/bin and orka's own dir on PATH, so the t3 section always runs on this machine (`/home/olaf/bin/t3`); a manual `orka doctor` therefore mints a real 1h token each run. Automatic runDoctor calls never pass `extra`, so the section stays out of them
  - docs/doctor.md says automatic doctor runs include the t3 section for a t3 job; the code never does that (only cmdDoctor passes it)
  - t3-doctor's "all green" test feeds doctor.T3_REQUIRED_TOOLS back as the fake server's tool list, so it cannot catch a wrong tool name; the live run (8 of 8 present) is the evidence for the names
  - the fake t3 logs argv to $T3_FAKE_LOG; tests pass bin and env explicitly
  - round 2 (verifier-5, b9098ca): NOT proven. test/t3-doctor.test.mjs "orka doctor CLI" runs bin/orka.mjs doctor with ORKA_T3_BIN=<fake t3> and a repo with no t3.url, so the t3 section contacts the default http://127.0.0.1:3773 (GET /mcp plus POSTs with the fake token; the live t3-code journal logs them as missing_authorization_header / unknown_or_expired_token). Isolated run: 3 log entries. Acceptance (10) "no test contacts 127.0.0.1:3773" fails until that test sets t3.url to its own fake server. hermetic-env's ORKA_T3_BIN="" does not cover tests that set ORKA_T3_BIN to a fake
  - round 2: days-left is now a ceiling: a credential 2 days + 1 h from expiry prints "in 3 days" (2 days - 1 min and 47.5 h print "in 2 days"; all warn). Overstates by up to a day; the 2-day case itself is right
