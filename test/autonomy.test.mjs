import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { allows, guardEnv, pushActions } from "../lib/autonomy.mjs";

const execFileAsync = promisify(execFile);
const OXAGENT = join(import.meta.dirname, "..", "bin", "0xagent.mjs");

// A real git repo with a bare origin, a fake herdr (logs its arguments, agents start working once
// prompted) and an 0xagent config dir inside the scratch, so no test touches ~/.config.
let tplCache = null;
function templateRepos() {
  if (tplCache) return tplCache;
  const base = mkdtempSync(join(tmpdir(), "0xagent-autonomy-tpl-"));
  process.on("exit", () => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, "repo");
  const remote = join(base, "remote.git");
  for (const d of [repo, join(base, "home"), join(base, "run")]) mkdirSync(d, { recursive: true });
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", HOME: join(base, "home"), XDG_RUNTIME_DIR: join(base, "run"), XDG_CONFIG_HOME: join(base, "home", ".config") };
  delete env.OXAGENT_JOB;
  const g = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", env }).trim();
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  g("init", "-q", "-b", "main");
  g("commit", "-q", "--allow-empty", "-m", "init");
  g("remote", "add", "origin", remote);
  spawnSync(process.execPath, [OXAGENT, "init", "--cwd", repo], { encoding: "utf8", env });
  g("add", ".gitignore");
  g("commit", "-q", "-m", "ignore .0xagent");
  g("push", "-q", "origin", "main");
  tplCache = { repo, remote };
  return tplCache;
}

function scratch() {
  const base = mkdtempSync(join(tmpdir(), "0xagent-autonomy-"));
  process.on("exit", () => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, "repo");
  const remote = join(base, "remote.git");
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
  delete env.OXAGENT_JOB;
  const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { cwd: opts.cwd || repo, encoding: "utf8", env: { ...env, ...(opts.env || {}) }, input: opts.input });
  const g = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", env }).trim();
  // The repo + bare origin + `0xagent init` are identical for every scratch: build them once, then copy
  // (each git/0xagent spawn costs ~0.5 s wall, and this setup was ~8 spawns per scratch). Only the
  // origin path inside .git/config differs, so it is rewritten.
  const tpl = templateRepos();
  cpSync(tpl.repo, repo, { recursive: true });
  cpSync(tpl.remote, remote, { recursive: true });
  writeFileSync(join(repo, ".git", "config"), readFileSync(join(repo, ".git", "config"), "utf8").replaceAll(tpl.remote, remote));
  const oxagent = (args, opts = {}) => run(process.execPath, [OXAGENT, ...args, "--cwd", opts.cwd || repo], opts);
  const jobFile = (id) => join(repo, ".0xagent", "jobs", `${id}.json`);
  const read = (id) => JSON.parse(readFileSync(jobFile(id), "utf8"));
  const write = (id, job) => writeFileSync(jobFile(id), JSON.stringify(job));
  const decisions = (id) => {
    const path = join(repo, ".0xagent", "jobs", id, "decisions.tsv");
    return existsSync(path) ? readFileSync(path, "utf8") : "";
  };
  const fresh = () => {
    writeFileSync(log, "");
    for (const f of readdirSync(base)) if (f === "prompted" || f.startsWith("seen-")) rmSync(join(base, f));
  };
  // git as a job pane runs it: core.hooksPath from the env 0xagent gives every pane.
  const paneGit = (id, cwd, ...args) => {
    const hooks = join(repo, ".0xagent", "hooks");
    return run("git", args, { cwd, env: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: hooks, OXAGENT_JOB: id } });
  };
  // git as a pane without per-agent env (t3) runs it: only the job worktree's own config guards it.
  const plainGit = (cwd, ...args) => run("git", args, { cwd });
  const setLevel = (level) => assert.equal(oxagent(["autonomy", "set", level]).status, 0);
  // A running job with a real worktree and one commit on its branch.
  const runningJob = () => {
    const id = oxagent(["new", "--title", "aut", "--goal", "add a file", "--no-gate"]).stdout.trim();
    const r = oxagent(["run", id]);
    assert.equal(r.status, 0, r.stderr);
    const job = read(id);
    writeFileSync(join(job.worktree, "feature.txt"), "new\n");
    execFileSync("git", ["add", "feature.txt"], { cwd: job.worktree, env });
    execFileSync("git", ["commit", "-q", "-m", "feature"], { cwd: job.worktree, env });
    return { id, job };
  };
  const markDone = (id) => {
    const job = read(id);
    Object.assign(job, { status: "done", finished: new Date().toISOString(), verifier: { rounds: 1, verdict: "pass", history: [{ round: 1, verdict: "pass", failing: [] }], stale: false } });
    write(id, job);
  };
  return { base, repo, remote, env, g, oxagent, run, read, write, decisions, fresh, paneGit, plainGit, setLevel, runningJob, markDone, calls: () => readFileSync(log, "utf8") };
}

test("levels: L1 by default, set writes 0xagent's own config keyed by repo path, never the target repo", () => {
  const t = scratch();
  let r = t.oxagent(["autonomy"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /autonomy: L1 \(branch and commit \(default\)\)/);
  assert.match(r.stdout, /source: default/);
  t.setLevel("L2");
  const cfg = JSON.parse(readFileSync(join(t.base, "config", "0xagent", "config.json"), "utf8"));
  assert.equal(cfg.repos[t.repo].autonomy, "L2");
  assert.match(t.oxagent(["autonomy"]).stdout, /autonomy: L2/);
  assert.equal(t.g("status", "--porcelain"), "");
  r = t.oxagent(["autonomy", "set", "L3"], { env: { OXAGENT_JOB: "some-job" } });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /refused inside a job pane/);
  assert.notEqual(t.oxagent(["autonomy", "set", "L9"]).status, 0);
});

test("allows and pushActions map actions to levels", () => {
  assert.equal(allows("L1", "commit").ok, true);
  assert.equal(allows("L0", "commit").ok, false);
  assert.deepEqual(allows("L1", "push"), { ok: false, need: "L2" });
  assert.equal(allows("L2", "push-main").ok, false);
  assert.equal(allows("L3", "merge").ok, true);
  assert.deepEqual(pushActions("refs/heads/a 1 refs/heads/0xagent/x 0\nrefs/heads/main 1 refs/heads/main 0\n"), ["push", "push-main"]);
});

test("0xagent run gives every pane the guard hooks (core.hooksPath env) and tells agents the level", () => {
  const t = scratch();
  const { id } = t.runningJob();
  const hooks = join(t.repo, ".0xagent", "hooks");
  for (const h of ["pre-commit", "pre-push", "pre-merge-commit"]) assert.ok(existsSync(join(hooks, h)), h);
  assert.match(t.calls(), new RegExp(`herdr workspace create .*--env GIT_CONFIG_COUNT=1 --env GIT_CONFIG_KEY_0=core.hooksPath --env GIT_CONFIG_VALUE_0=${hooks}`));
  assert.match(t.calls(), /Autonomy: this repo is at L1 \(branch and commit \(default\)\)/);
  t.fresh();
  assert.equal(t.oxagent(["worker", "--job", id, "--name", "builder", "--task", "GOAL: x\nSCOPE: a\nACCEPTANCE: b"]).status, 0);
  assert.match(t.calls(), /herdr pane split .*--env GIT_CONFIG_VALUE_0=/);
});

test("the job worktree's own config carries the guard too, for panes without per-agent env", () => {
  const t = scratch();
  const { id, job } = t.runningJob();
  const hooks = join(t.repo, ".0xagent", "hooks");
  assert.equal(t.plainGit(job.worktree, "config", "--worktree", "--get", "core.hooksPath").stdout.trim(), hooks);
  assert.equal(t.plainGit(t.repo, "config", "--get", "core.hooksPath").stdout.trim(), "", "the main checkout's config is untouched");
  assert.equal(t.plainGit(job.worktree, "commit", "-q", "--allow-empty", "-m", "ok").status, 0);
  const push = t.plainGit(job.worktree, "push", "origin", job.branch);
  assert.notEqual(push.status, 0);
  assert.match(push.stderr, /0xagent: refused push: .* is at autonomy L1 \(default\); push needs L2/);
  assert.match(t.decisions(id), /\tautonomy\trefused push\t/, "the job is found from the worktree without OXAGENT_JOB");
});

test("guardEnv: the GIT_CONFIG_* hooksPath env only for a backend with per-agent env", () => {
  assert.deepEqual(guardEnv({ perAgentEnv: true }, "/h"), ["GIT_CONFIG_COUNT=1", "GIT_CONFIG_KEY_0=core.hooksPath", "GIT_CONFIG_VALUE_0=/h"]);
  assert.deepEqual(guardEnv({ perAgentEnv: false }, "/h"), []);
  assert.deepEqual(guardEnv(undefined, "/h"), []);
});

test("L1: the pane's git may commit on the job branch but a push is refused, with a clear error, and logged", () => {
  const t = scratch();
  const { id, job } = t.runningJob();
  writeFileSync(join(job.worktree, "b.txt"), "b\n");
  t.paneGit(id, job.worktree, "add", "b.txt");
  const commit = t.paneGit(id, job.worktree, "commit", "-q", "-m", "b");
  assert.equal(commit.status, 0, commit.stderr);
  const push = t.paneGit(id, job.worktree, "push", "origin", job.branch);
  assert.notEqual(push.status, 0);
  assert.match(push.stderr, /0xagent: refused push: .* is at autonomy L1 \(default\); push needs L2/);
  assert.equal(spawnSync("git", ["--git-dir", t.remote, "show-ref", "--verify", "--quiet", `refs/heads/${job.branch}`]).status, 1, "nothing reached origin");
  assert.match(t.decisions(id), /\tautonomy\trefused push\trepo at L1; push needs L2\tpre-push on 0xagent\//);
  const main = t.paneGit(id, t.repo, "commit", "-q", "--allow-empty", "-m", "on main");
  assert.notEqual(main.status, 0);
  assert.match(main.stderr, /refused commit-main: .*commit-main needs L3/);
});

test("the guard runs the repo's own hook too", () => {
  const t = scratch();
  const { id, job } = t.runningJob();
  const own = join(t.repo, ".git", "hooks", "pre-commit");
  writeFileSync(own, `#!/bin/sh\necho own-hook-ran >> "${join(t.base, "own.log")}"\n`);
  chmodSync(own, 0o755);
  assert.equal(t.paneGit(id, job.worktree, "commit", "-q", "--allow-empty", "-m", "c").status, 0);
  assert.equal(readFileSync(join(t.base, "own.log"), "utf8"), "own-hook-ran\n");
});

test("L0 refuses even a branch commit; L2 pushes a branch but not main; L3 pushes main", () => {
  const t = scratch();
  const { id, job } = t.runningJob();
  t.setLevel("L0");
  const c = t.paneGit(id, job.worktree, "commit", "-q", "--allow-empty", "-m", "c");
  assert.notEqual(c.status, 0);
  assert.match(c.stderr, /refused commit: .*at autonomy L0; commit needs L1/);
  t.setLevel("L2");
  assert.equal(t.paneGit(id, job.worktree, "push", "-q", "origin", job.branch).status, 0);
  const m = t.paneGit(id, job.worktree, "push", "origin", `${job.branch}:main`);
  assert.notEqual(m.status, 0);
  assert.match(m.stderr, /refused push-main: .*push-main needs L3/);
  t.setLevel("L3");
  assert.equal(t.paneGit(id, job.worktree, "push", "-q", "origin", `${job.branch}:main`).status, 0);
});

test("0xagent push: refused at L1 with a decisions row; at L2 it pushes the job branch", () => {
  const t = scratch();
  const { id, job } = t.runningJob();
  let r = t.oxagent(["push", id]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /0xagent: refused push: .*L1 \(default\); push needs L2/);
  assert.match(t.decisions(id), /\tautonomy\trefused push\t.*\t0xagent push /);
  assert.match(t.oxagent(["push", id, "--pr"]).stderr, /refused pr/);
  t.setLevel("L2");
  r = t.oxagent(["push", id]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(spawnSync("git", ["--git-dir", t.remote, "rev-parse", job.branch], { encoding: "utf8" }).stdout.trim(), execFileSync("git", ["rev-parse", "HEAD"], { cwd: job.worktree, encoding: "utf8" }).trim());
});

test("0xagent land: refused below L3; at L3 merges --no-ff into main and --push pushes it", () => {
  const t = scratch();
  const { id, job } = t.runningJob();
  t.markDone(id);
  t.setLevel("L2");
  let r = t.oxagent(["land", id]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /refused merge: .*merge needs L3/);
  t.setLevel("L3");
  r = t.oxagent(["land", id, "--push"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(t.g("log", "-1", "--format=%s %p", "main"), new RegExp(`^Merge ${job.branch}: aut [0-9a-f]+ [0-9a-f]+$`));
  assert.equal(t.g("show", "main:feature.txt"), "new");
  assert.equal(spawnSync("git", ["--git-dir", t.remote, "rev-parse", "main"], { encoding: "utf8" }).stdout.trim(), t.g("rev-parse", "main"));
  assert.match(t.decisions(id), /\tautonomy\tlanded 0xagent\/.* on main\t/);
});

test("0xagent land aborts a conflicting merge and leaves main as it was", () => {
  const t = scratch();
  const { id } = t.runningJob();
  t.markDone(id);
  t.setLevel("L3");
  writeFileSync(join(t.repo, "feature.txt"), "other\n");
  t.g("add", "feature.txt");
  t.g("commit", "-q", "-m", "conflicting");
  const before = t.g("rev-parse", "main");
  const r = t.oxagent(["land", id]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /merge conflict .*merge aborted/);
  assert.equal(t.g("rev-parse", "main"), before);
  assert.equal(t.g("status", "--porcelain"), "");
});

test("0xagent chain --dry-run names what a pass would do at the repo's level", () => {
  const t = scratch();
  mkdirSync(join(t.repo, "tasks"));
  writeFileSync(join(t.repo, "tasks", "01-thing.md"), "# 01 thing\n");
  writeFileSync(join(t.repo, ".0xagent", "chain-queue"), "# queue\n01 haiku\n");
  let r = t.oxagent(["chain", "--dry-run"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /no chain\.signoff set for this repo; using auto .*Change it with 0xagent chain --signoff each\|end\|auto/);
  assert.match(r.stderr, /sign-off auto, autonomy L1: on a verifier pass sign off, merge into main \(no push\)/);
  r = t.oxagent(["chain", "--dry-run", "--signoff", "each"]);
  assert.match(r.stderr, /autonomy L1: on a verifier pass keep the branch for review/);
  assert.match(r.stderr, /dry-run: 0xagent new --title 'task 01 thing' --verifier-model haiku/);
  assert.equal(readFileSync(join(t.repo, ".0xagent", "chain-queue"), "utf8"), "# queue\n01 haiku\n", "dry-run pops nothing");
  t.setLevel("L3");
  assert.match(t.oxagent(["chain", "--dry-run", "--signoff", "each"]).stderr, /autonomy L3: on a verifier pass merge into main, test, push main/);
  assert.match(t.oxagent(["chain", "--dry-run", "--signoff", "end"]).stderr, /on a verifier pass leave it in review and stack the next task on its branch/);
  assert.match(t.oxagent(["chain", "--dry-run", "--signoff", "sometimes"]).stderr, /--signoff must be each, end or auto/);
});

test("chain.signoff: --signoff saves it per repo; with no TTY an unset repo gets auto, said once", () => {
  const t = scratch();
  mkdirSync(join(t.repo, "tasks"));
  writeFileSync(join(t.repo, "tasks", "01-thing.md"), "# 01 thing\n");
  writeFileSync(join(t.repo, ".0xagent", "chain-queue"), "");
  const cfg = () => JSON.parse(readFileSync(join(t.repo, ".0xagent", "config.json"), "utf8"));
  let r = t.oxagent(["chain"]);
  assert.match(r.stderr, /using auto/);
  assert.equal(cfg().chain.signoff, "auto");
  assert.doesNotMatch(t.oxagent(["chain"]).stderr, /using auto/, "said once");
  t.oxagent(["chain", "--signoff", "end"]);
  assert.equal(cfg().chain.signoff, "end");
  assert.match(t.oxagent(["chain"]).stderr, /sign-off end/);
});

// Runs 0xagent chain in the background; when the job it starts appears, a commit lands on its branch and it is marked done + pass.
// mark(id, wt): what the job's agents do once it runs (default: done + verifier pass).
async function chainOnce(t, { signoff = "each", mark = async (id) => t.markDone(id), file = "feature.txt" } = {}) {
  mkdirSync(join(t.repo, "tasks"), { recursive: true });
  writeFileSync(join(t.repo, "tasks", "01-thing.md"), "# 01 thing\n");
  writeFileSync(join(t.repo, ".0xagent", "chain-queue"), "01\n");
  const env = { ...t.env, OXAGENT_CHAIN_POLL_MS: "100", OXAGENT_CHAIN_MIN_MEM_MB: "0", OXAGENT_CHAIN_MAX_LOAD: "100000" };
  const child = spawn(process.execPath, [OXAGENT, "chain", "--signoff", signoff, "--cwd", t.repo], { env, stdio: ["ignore", "ignore", "pipe"] });
  let err = "";
  child.stderr.on("data", (d) => (err += d));
  const exited = new Promise((resolve) => child.on("exit", (code) => resolve(code)));
  try {
    const current = join(t.repo, ".0xagent", "chain-current");
    const deadline = Date.now() + 20000;
    let id = "";
    while (!id && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
      const candidate = (existsSync(current) ? readFileSync(current, "utf8") : "").trim().split(/\s+/)[1];
      // Wait for 0xagent run to finish (status running), or it would save over the done status below.
      if (candidate && existsSync(join(t.repo, ".0xagent", "jobs", `${candidate}.json`)) && t.read(candidate).status === "running") id = candidate;
    }
    assert.ok(id, `chain never started a job:\n${err}`);
    const wt = t.read(id).worktree;
    writeFileSync(join(wt, file), "new\n");
    // Async git: the chain child keeps running meanwhile.
    await execFileAsync("git", ["add", file], { cwd: wt, env: t.env });
    await execFileAsync("git", ["commit", "-q", "-m", "feature"], { cwd: wt, env: t.env });
    await mark(id, wt);
    const job = t.read(id);
    const code = await Promise.race([exited, new Promise((r) => setTimeout(() => r("timeout"), 20000))]);
    return { id, code, err, job };
  } finally {
    if (child.exitCode === null) child.kill();
  }
}

test("0xagent chain at L1 runs the queue and keeps a passing branch for review: no merge, no push", async () => {
  const t = scratch();
  const before = t.g("rev-parse", "main");
  const { id, code, err } = await chainOnce(t);
  assert.equal(code, 0, err);
  assert.match(err, /verifier pass; kept on 0xagent\/.* for review \(autonomy L1: no push, no merge\)/);
  assert.match(err, /queue empty, chain done/);
  assert.equal(t.g("rev-parse", "main"), before);
  assert.match(t.decisions(id), /\tautonomy\tchain kept 0xagent\//);
  assert.match(readFileSync(join(t.repo, ".0xagent", "chain.log"), "utf8"), /0xagent chain start .*autonomy L1/);
  assert.ok(!existsSync(join(t.repo, ".0xagent", "chain.lock")), "lock released");
});

test("0xagent chain at L3 merges, and pushes main after a pass", async () => {
  const t = scratch();
  t.setLevel("L3");
  const { code, err, job } = await chainOnce(t);
  assert.equal(code, 0, err);
  assert.match(t.g("log", "-1", "--format=%s", "main"), new RegExp(`^Merge ${job.branch}: task 01 thing$`));
  assert.equal(spawnSync("git", ["--git-dir", t.remote, "rev-parse", "main"], { encoding: "utf8" }).stdout.trim(), t.g("rev-parse", "main"));
});

// The job reaches review with a verifier pass; once 0xagent chain signs it off, "the orchestrator" runs done.
const reviewThenDone = (t) => async (id) => {
  const job = t.read(id);
  Object.assign(job, { status: "review", review: { round: 1, at: new Date().toISOString(), requests: 1 }, verifier: { rounds: 1, verdict: "pass", history: [{ round: 1, verdict: "pass", failing: [] }], stale: false } });
  t.write(id, job);
  t.fresh();
  writeFileSync(join(t.base, `seen-${job.agent}`), "");
  for (let i = 0; i < 200 && !t.read(id).signoff; i++) await new Promise((r) => setTimeout(r, 50));
  const signed = t.read(id);
  if (signed.signoff) t.write(id, { ...signed, status: "done", finished: new Date().toISOString() });
};

test("chain auto at L1: a job in review with a verifier pass is merged into main, signed off by 0xagent and finished; no push", async () => {
  const t = scratch();
  const remoteBefore = spawnSync("git", ["--git-dir", t.remote, "rev-parse", "main"], { encoding: "utf8" }).stdout.trim();
  const { id, code, err, job } = await chainOnce(t, { signoff: "auto", mark: reviewThenDone(t) });
  assert.equal(code, 0, err);
  assert.match(t.g("log", "-1", "--format=%s", "main"), new RegExp(`^Merge ${job.branch}: task 01 thing$`));
  assert.equal(t.g("show", "main:feature.txt"), "new");
  const done = t.read(id);
  assert.deepEqual([done.status, done.signoff.by], ["done", "auto"]);
  assert.match(t.decisions(id), /\treview\tsigned off by 0xagent chain \(auto\)\t.*\tchain\.signoff auto\t/);
  assert.match(t.decisions(id), /\tautonomy\tlanded 0xagent\/.* on main\trepo at L1/);
  assert.match(t.calls(), /herdr agent prompt j\w+ 0xagent chain signed off the result automatically \(chain\.signoff auto\): verifier passed; merged into main by 0xagent chain\nRun 0xagent done/);
  assert.match(err, /merged into main; the next task starts from there/);
  assert.equal(spawnSync("git", ["--git-dir", t.remote, "rev-parse", "main"], { encoding: "utf8" }).stdout.trim(), remoteBefore, "L1: no push");
});

test("chain auto: a merge conflict stops the chain with the job left in review; main untouched", async () => {
  const t = scratch();
  let before = "";
  const mark = async (id) => {
    // main moves on with its own feature.txt after the job branched: the merge must conflict.
    writeFileSync(join(t.repo, "feature.txt"), "main's own\n");
    t.g("add", "feature.txt");
    t.g("commit", "-q", "-m", "conflicting");
    before = t.g("rev-parse", "main");
    const job = t.read(id);
    Object.assign(job, { status: "review", verifier: { rounds: 1, verdict: "pass", history: [{ round: 1, verdict: "pass", failing: [] }], stale: false } });
    t.write(id, job);
  };
  const { id, code, err } = await chainOnce(t, { signoff: "auto", mark });
  assert.equal(code, 2, err);
  assert.match(err, /CHAIN STOPPED: task 01: 0xagent\/.* not merged \(merge conflict .*\); job .* stays in review for Olaf/);
  assert.equal(t.read(id).status, "review");
  assert.equal(t.read(id).signoff, undefined);
  assert.equal(t.g("rev-parse", "main"), before);
  assert.equal(t.g("status", "--porcelain", "--untracked-files=no"), "", "the merge was aborted");
});

test("chain end: a job left in review does not block; the next task stacks on its branch; one review list at the end", async () => {
  const t = scratch();
  mkdirSync(join(t.repo, "tasks"), { recursive: true });
  writeFileSync(join(t.repo, "tasks", "01-one.md"), "# 01 one\n");
  writeFileSync(join(t.repo, "tasks", "02-two.md"), "# 02 two\n");
  writeFileSync(join(t.repo, ".0xagent", "chain-queue"), "01\n02\n");
  const env = { ...t.env, OXAGENT_CHAIN_POLL_MS: "100", OXAGENT_CHAIN_MIN_MEM_MB: "0", OXAGENT_CHAIN_MAX_LOAD: "100000" };
  const child = spawn(process.execPath, [OXAGENT, "chain", "--signoff", "end", "--cwd", t.repo], { env, stdio: ["ignore", "ignore", "pipe"] });
  let err = "";
  child.stderr.on("data", (d) => (err += d));
  const exited = new Promise((resolve) => child.on("exit", resolve));
  const current = join(t.repo, ".0xagent", "chain-current");
  const waitJob = async (not) => {
    for (let i = 0; i < 400; i++) {
      await new Promise((r) => setTimeout(r, 50));
      const c = (existsSync(current) ? readFileSync(current, "utf8") : "").trim().split(/\s+/)[1];
      if (c && c !== not && existsSync(join(t.repo, ".0xagent", "jobs", `${c}.json`)) && t.read(c).status === "running") return c;
    }
    assert.fail(`no job started:\n${err}`);
  };
  const toReview = async (id, file) => {
    const wt = t.read(id).worktree;
    writeFileSync(join(wt, file), "x\n");
    await execFileAsync("git", ["add", file], { cwd: wt, env: t.env });
    await execFileAsync("git", ["commit", "-q", "-m", file], { cwd: wt, env: t.env });
    const job = t.read(id);
    Object.assign(job, { status: "review", verifier: { rounds: 1, verdict: "pass", history: [{ round: 1, verdict: "pass", failing: [] }], stale: false } });
    t.write(id, job);
  };
  try {
    const first = await waitJob();
    await toReview(first, "one.txt");
    const second = await waitJob(first);
    const job2 = t.read(second);
    assert.equal(job2.stackOn, `0xagent/${first}`);
    assert.equal(job2.baseCommit, t.g("rev-parse", `0xagent/${first}`));
    assert.ok(existsSync(join(job2.worktree, "one.txt")), "the second task starts from the first one's work");
    await toReview(second, "two.txt");
    const code = await Promise.race([exited, new Promise((r) => setTimeout(() => r("timeout"), 20000))]);
    assert.equal(code, 0, err);
    assert.match(err, new RegExp(`2 job\\(s\\) wait for one review, oldest first: ${first} \\(0xagent/${first}\\), ${second} \\(0xagent/${second}\\); 0xagent approve <id> each`));
    assert.deepEqual([t.read(first).status, t.read(second).status], ["review", "review"]);
    assert.match(t.decisions(first), /\tchain\tleft in review \(chain\.signoff end\)/);
  } finally {
    if (child.exitCode === null) child.kill();
  }
});
