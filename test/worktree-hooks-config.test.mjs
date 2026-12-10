import { execFileSync, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const OXAGENT = join(import.meta.dirname, "..", "bin", "0xagent.mjs");

// A temp repo (never the main checkout), a fake herdr that logs its arguments (as in
// test/autonomy.test.mjs) and an 0xagent config dir inside the scratch.
function scratch() {
  const base = mkdtempSync(join(tmpdir(), "0xagent-wtcfg-"));
  process.on("exit", () => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, "repo");
  const bin = join(base, "bin");
  for (const d of [repo, bin, join(base, "home"), join(base, "run")]) mkdirSync(d, { recursive: true });
  const log = join(base, "calls.log");
  writeFileSync(log, "");
  writeFileSync(
    join(bin, "herdr"),
    `#!/bin/sh
printf 'herdr %s\\n' "$*" >> "${log}"
case "$1 $2" in
  "workspace create") rm -f "${base}/prompted" "${base}"/seen-*; echo '{"result":{"root_pane":{"pane_id":"p-root"}}}';;
  "pane split") echo '{"result":{"pane":{"pane_id":"p-split"}}}';;
  "agent list") echo '{"result":{"agents":[]}}';;
  "agent get")
    if [ ! -e "${base}/prompted" ]; then
      if [ ! -e "${base}/seen-$3" ]; then touch "${base}/seen-$3"; echo '{"error":{"code":"agent_not_found","message":"no"}}'; exit 1; fi
      echo '{"result":{"agent":{"agent_status":"idle","interactive_ready":true,"pane_id":"p-split"}}}'; exit 0
    fi
    echo '{"result":{"agent":{"agent_status":"working","pane_id":"p-split"}}}';;
  "agent prompt") touch "${base}/prompted"; echo '{"result":{}}';;
  *) echo '{"result":{}}';;
esac
`,
  );
  writeFileSync(join(bin, "claude"), `#!/bin/sh\necho "Options:"\necho "  --model <model>   Model alias (e.g. 'sonnet', 'haiku' or 'opus') or full name."\n`);
  writeFileSync(join(bin, "agent-browser"), "#!/bin/sh\necho '{}'\n");
  for (const n of ["herdr", "claude", "agent-browser"]) chmodSync(join(bin, n), 0o755);
  const gitEnv = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  const env = { ...process.env, ...gitEnv, PATH: `${bin}:${process.env.PATH}`, HOME: join(base, "home"), XDG_RUNTIME_DIR: join(base, "run"), XDG_CONFIG_HOME: join(base, "config"), AGENT_BROWSER_SOCKET_DIR: "", OXAGENT_BACKEND: "herdr", OXAGENT_NO_WATCH: "1", OXAGENT_MEMORY_GUARD: "off", OXAGENT_READY_WAIT_MS: "3000", OXAGENT_PROMPT_WAIT_MS: "3000" };
  for (const k of ["OXAGENT_JOB", "OXAGENT_WORKER"]) delete env[k];
  const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { cwd: opts.cwd || repo, encoding: "utf8", env: { ...env, ...(opts.env || {}) } });
  const g = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", env }).trim();
  g("init", "-q", "-b", "main");
  g("commit", "-q", "--allow-empty", "-m", "init");
  const oxagent = (args) => run(process.execPath, [OXAGENT, ...args, "--cwd", repo]);
  oxagent(["init"]);
  g("add", ".gitignore");
  g("commit", "-q", "-m", "ignore .0xagent");
  const start = () => {
    const id = oxagent(["new", "--title", "wt", "--goal", "add a file", "--no-gate"]).stdout.trim();
    const r = oxagent(["run", id]);
    assert.equal(r.status, 0, r.stderr);
    return { id, job: JSON.parse(readFileSync(join(repo, ".0xagent", "jobs", `${id}.json`), "utf8")) };
  };
  const decisions = (id) => {
    const path = join(repo, ".0xagent", "jobs", id, "decisions.tsv");
    return existsSync(path) ? readFileSync(path, "utf8") : "";
  };
  return { base, repo, run, g, oxagent, start, decisions, calls: () => readFileSync(log, "utf8") };
}

test("0xagent run puts core.hooksPath in the job worktree's own config, not the repo's", () => {
  const t = scratch();
  const { job } = t.start();
  const hooks = join(t.repo, ".0xagent", "hooks");
  assert.equal(t.run("git", ["config", "--worktree", "--get", "core.hooksPath"], { cwd: job.worktree }).stdout.trim(), hooks);
  assert.equal(t.run("git", ["config", "--get", "core.hooksPath"], { cwd: job.worktree }).stdout.trim(), hooks);
  const main = t.run("git", ["config", "--get", "core.hooksPath"]);
  assert.notEqual(main.status, 0, `main checkout has no hooksPath: ${main.stdout}`);
  assert.equal(t.run("git", ["config", "--worktree", "--get", "core.hooksPath"]).stdout.trim(), "");
  // herdr has per-agent env: its panes also get the env, so the main checkout stays guarded for them.
  assert.match(t.calls(), new RegExp(`herdr workspace create .*--env GIT_CONFIG_VALUE_0=${hooks}`));
});

test("a commit in the worktree above the level is refused (and logged without OXAGENT_JOB); allowed, the repo's own hook runs", () => {
  const t = scratch();
  // The repo's own hooks live in a custom local hooksPath (husky style), relative to the checkout.
  mkdirSync(join(t.repo, ".myhooks"));
  writeFileSync(join(t.repo, ".myhooks", "pre-commit"), `#!/bin/sh\necho own-hook-ran >> "${join(t.base, "own.log")}"\n`);
  chmodSync(join(t.repo, ".myhooks", "pre-commit"), 0o755);
  t.g("add", ".myhooks");
  t.g("commit", "-q", "-m", "own hooks");
  t.g("config", "core.hooksPath", ".myhooks");
  const { id, job } = t.start();
  assert.equal(t.run("git", ["config", "--get", "core.hooksPath"]).stdout.trim(), ".myhooks", "the repo's own hooksPath is untouched");
  // L1 allows a branch commit: the guard passes and chains to the repo's own hook.
  let c = t.run("git", ["commit", "-q", "--allow-empty", "-m", "ok"], { cwd: job.worktree });
  assert.equal(c.status, 0, c.stderr);
  assert.equal(readFileSync(join(t.base, "own.log"), "utf8"), "own-hook-ran\n");
  // With both the pane env and the worktree config, the chain still finds the repo's hook, once.
  const hooks = join(t.repo, ".0xagent", "hooks");
  c = t.run("git", ["commit", "-q", "--allow-empty", "-m", "both"], { cwd: job.worktree, env: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: hooks } });
  assert.equal(c.status, 0, c.stderr);
  assert.equal(readFileSync(join(t.base, "own.log"), "utf8"), "own-hook-ran\nown-hook-ran\n");
  // L0 refuses it, with no OXAGENT_JOB in the env: the job is found by its worktree.
  assert.equal(t.oxagent(["autonomy", "set", "L0"]).status, 0);
  c = t.run("git", ["commit", "-q", "--allow-empty", "-m", "no"], { cwd: job.worktree });
  assert.notEqual(c.status, 0);
  assert.match(c.stderr, /0xagent: refused commit: .* is at autonomy L0; commit needs L1/);
  assert.match(t.decisions(id), /\tautonomy\trefused commit\t/);
  assert.equal(readFileSync(join(t.base, "own.log"), "utf8"), "own-hook-ran\nown-hook-ran\n", "a refused commit never reaches the repo's hook");
  // Without the pane env (a backend with no per-agent env) the main checkout is not guarded by
  // 0xagent (known gap): its own hook runs, 0xagent's does not.
  c = t.run("git", ["commit", "-q", "--allow-empty", "-m", "main"]);
  assert.equal(c.status, 0, c.stderr);
  assert.equal(readFileSync(join(t.base, "own.log"), "utf8"), "own-hook-ran\nown-hook-ran\nown-hook-ran\n");
});
