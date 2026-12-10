// The steer-after-result wake gap: a worker whose result is already woken, steered afterwards, then gone
// (hc: pane gone; t3: thread settled/failed/interrupted) without a new result wakes the orchestrator once per steer.
import { execFileSync, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const ROOT = join(import.meta.dirname, "..");
const OXAGENT = join(ROOT, "bin", "0xagent.mjs");
const ADAPTER = join(import.meta.dirname, "fixtures", "t3-watch-adapter.mjs");
const GAP = /worker \w+ ended after a steer without a new result/;

// ---- hc: fake herdr, pane gone = no pane-<name> file ----
function hc() {
  const base = mkdtempSync(join(tmpdir(), "0xagent-gap-"));
  process.on("exit", () => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, "repo");
  const bin = join(base, "bin");
  const st = join(base, "state");
  for (const d of [repo, bin, join(base, "home"), join(base, "run"), st]) mkdirSync(d, { recursive: true });
  writeFileSync(join(bin, "herdr"), `#!/bin/sh
S="${st}"
case "$1 $2" in
  "agent list") echo '{"result":{"agents":[]}}';;
  "agent prompt") printf '%s\\n-----\\n' "$4" >> "$S/prompts-$3"; echo working > "$S/status-$3"; echo '{"result":{}}';;
  "agent get")
    [ -e "$S/pane-$3" ] || { echo '{"error":{"message":"not found"}}'; exit 1; }
    echo "{\\"result\\":{\\"agent\\":{\\"agent_status\\":\\"$(cat "$S/status-$3" 2>/dev/null || echo idle)\\",\\"interactive_ready\\":true,\\"pane_id\\":\\"$(cat "$S/pane-$3")\\"}}}";;
  "pane read") printf '╭────╮\\n│ ❯ │\\n╰────╯\\n';;
  *) echo '{}';;
esac
`);
  writeFileSync(join(bin, "agent-browser"), "#!/bin/sh\necho '{}'\n");
  for (const n of ["herdr", "agent-browser"]) chmodSync(join(bin, n), 0o755);
  execFileSync("git", ["init", "-q"], { cwd: repo });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: join(base, "home"), XDG_RUNTIME_DIR: join(base, "run"), AGENT_BROWSER_SOCKET_DIR: "", OXAGENT_NO_WATCH: "1", OXAGENT_MEMORY_GUARD: "off", OXAGENT_PROMPT_POLL_MS: "10", OXAGENT_PROMPT_WAIT_MS: "300", OXAGENT_READY_WAIT_MS: "1500", OXAGENT_WAKE_GRACE_MS: "0" };
  delete env.OXAGENT_JOB;
  const oxagent = (args) => spawnSync(process.execPath, [OXAGENT, ...args, "--cwd", repo], { encoding: "utf8", env });
  oxagent(["init"]);
  const id = oxagent(["new", "--kind", "pi", "--title", "w", "--goal", "g", "--no-gate"]).stdout.trim();
  const path = join(repo, ".0xagent", "jobs", `${id}.json`);
  const dir = join(repo, ".0xagent", "jobs", id);
  const read = () => JSON.parse(readFileSync(path, "utf8"));
  const patch = (fn) => {
    const j = read();
    fn(j);
    writeFileSync(path, JSON.stringify(j));
  };
  mkdirSync(join(dir, "results"), { recursive: true });
  const resultPath = join(dir, "results", "w1.json");
  patch((j) => Object.assign(j, { status: "running", pane: "p-orch", agent: "orch", sessionId: "lead-1", worktree: join(repo, "wt"), workers: [{ name: "w1", pane: "p-w1", kind: "pi", sessionId: "s-w1", startedAt: new Date().toISOString(), result: resultPath }] }));
  const agent = (name, status = "idle") => {
    writeFileSync(join(st, `pane-${name}`), `p-${name}`);
    writeFileSync(join(st, `status-${name}`), status);
  };
  agent("orch");
  agent("w1");
  const gone = () => rmSync(join(st, "pane-w1"));
  const prompts = () => (existsSync(join(st, "prompts-orch")) ? readFileSync(join(st, "prompts-orch"), "utf8") : "").split("-----\n").filter((p) => p.trim());
  const writeResult = (when) => {
    writeFileSync(resultPath, JSON.stringify({ worker: "w1", ok: true, result: "done it" }));
    utimesSync(resultPath, when / 1000, when / 1000);
  };
  const steer = (when) => patch((j) => j.steers.push({ at: new Date(when).toISOString(), message: "again", to: "w1", from: "orchestrator", delivery: "delivered" }));
  const wakeOnce = () => oxagent(["wake", id]).stdout;
  return { read, agent, gone, prompts, writeResult, steer, wakeOnce, status: (n, s) => writeFileSync(join(st, `status-${n}`), s) };
}

test("hc: woken result, later steer, pane gone -> one gap wake; a second tick sends nothing", () => {
  const t = hc();
  const t0 = Date.now() - 600000;
  t.writeResult(t0);
  assert.match(t.wakeOnce(), /wake w1: wake sent/);
  assert.equal(t.prompts().length, 1);
  t.status("orch", "idle");
  t.steer(t0 + 60000);
  t.wakeOnce();
  assert.equal(t.prompts().length, 1, "pane alive: no gap wake");
  t.gone();
  t.wakeOnce(); // grace starts (0 ms)
  t.wakeOnce();
  const got = t.prompts();
  assert.equal(got.length, 2);
  assert.match(got[1], GAP);
  assert.match(got[1], /^0xagent wake: worker w1 ended after a steer without a new result \(pane gone\)/);
  assert.equal(t.read().wakes.afterSteer.w1.mode, "now");
  t.status("orch", "idle");
  t.wakeOnce();
  assert.equal(t.prompts().length, 2, "once per steer");
});

test("hc: queued mid-turn while the orchestrator works", () => {
  const t = hc();
  const t0 = Date.now() - 600000;
  t.writeResult(t0);
  t.wakeOnce();
  t.steer(t0 + 60000);
  t.gone();
  t.status("orch", "working");
  t.wakeOnce();
  assert.match(t.wakeOnce(), /ended-after-steer wake queued mid-turn/);
  assert.equal(t.read().wakes.afterSteer.w1.mode, "queue");
});

test("hc: a result rewritten after the steer gets only the finish wake", () => {
  const t = hc();
  const t0 = Date.now() - 600000;
  t.writeResult(t0);
  t.wakeOnce();
  t.steer(t0 + 60000);
  t.writeResult(t0 + 120000);
  t.gone();
  t.wakeOnce();
  t.wakeOnce();
  const got = t.prompts();
  assert.equal(got.length, 2);
  assert.match(got[1], /^0xagent wake: worker w1 finished/);
  assert.equal(got.filter((p) => GAP.test(p)).length, 0);
  assert.equal(t.read().wakes.afterSteer, undefined);
});

test("hc: no steer after the result and the pane gone -> no wake", () => {
  const t = hc();
  const t0 = Date.now() - 600000;
  t.steer(t0 - 60000); // before the result
  t.writeResult(t0);
  t.wakeOnce();
  t.gone();
  t.wakeOnce();
  t.wakeOnce();
  assert.equal(t.prompts().length, 1);
});

// ---- t3: the fake adapter ----
function t3(extraEnv = {}) {
  const base = mkdtempSync(join(tmpdir(), "0xagent-gap-t3-"));
  process.on("exit", () => rmSync(base, { recursive: true, force: true }));
  const bin = join(base, "bin");
  const repo = join(base, "repo");
  const dir3 = join(base, "t3");
  for (const d of [bin, repo, dir3, join(base, "home")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(bin, "claude"), `#!/bin/sh\necho "Options:"\necho "  --model <model>   Model alias (e.g. 'sonnet', 'haiku' or 'opus') or full name."\n`);
  writeFileSync(join(bin, "agent-browser"), "#!/bin/sh\necho '{}'\n");
  for (const n of ["hc", "herdr"]) writeFileSync(join(bin, n), "#!/bin/sh\nexit 1\n");
  for (const n of ["hc", "claude", "agent-browser", "herdr"]) chmodSync(join(bin, n), 0o755);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: join(base, "home"), XDG_RUNTIME_DIR: join(base, "run"), XDG_CONFIG_HOME: join(base, "config"), OXAGENT_T3_ADAPTER: ADAPTER, T3W_DIR: dir3, OXAGENT_NO_WATCH: "1", OXAGENT_MEMORY_GUARD: "off", AGENT_BROWSER_SOCKET_DIR: "", OXAGENT_WAKE_GRACE_MS: "0", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", ...extraEnv };
  for (const k of ["OXAGENT_JOB", "OXAGENT_BACKEND", "T3CODE_THREAD_ID", "OXAGENT_WORKER"]) delete env[k];
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, env });
  execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "init"], { cwd: repo, env });
  const oxagent = (args) => spawnSync(process.execPath, [OXAGENT, ...args, "--cwd", repo], { encoding: "utf8", env });
  assert.equal(oxagent(["init"]).status, 0);
  const id = oxagent(["new", "--title", "t3 gap", "--goal", "g", "--no-gate", "--backend", "t3"]).stdout.trim();
  assert.equal(oxagent(["run", id]).status, 0);
  const file = join(repo, ".0xagent", "jobs", `${id}.json`);
  const resultFile = join(repo, ".0xagent", "jobs", id, "results", "w1.json");
  mkdirSync(join(repo, ".0xagent", "jobs", id, "results"), { recursive: true });
  const edit = (fn) => {
    const j = JSON.parse(readFileSync(file, "utf8"));
    fn(j);
    writeFileSync(file, JSON.stringify(j, null, 2));
  };
  edit((j) => {
    j.workers = [{ name: "w1", threadId: "th-w1", kind: "claude", role: "builder", task: "t", startedAt: "2026-12-06T00:00:00.000Z", result: resultFile }];
  });
  const prompts = () => {
    try {
      return readFileSync(join(dir3, "calls.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((c) => c.method === "prompt").map((c) => c.args);
    } catch {
      return [];
    }
  };
  const states = (lead, worker) => writeFileSync(join(dir3, "status.json"), JSON.stringify({ "th-1": { state: lead }, "th-w1": { state: worker } }));
  const writeResult = (when) => {
    writeFileSync(resultFile, JSON.stringify({ worker: "w1", ok: true, result: "done it" }));
    utimesSync(resultFile, when / 1000, when / 1000);
  };
  const steer = (when) => edit((j) => (j.steers = [...(j.steers || []), { at: new Date(when).toISOString(), message: "again", to: "w1", from: "orchestrator", delivery: "delivered" }]));
  const wakeOnce = () => oxagent(["wake", id]).stdout;
  return { prompts, states, writeResult, steer, wakeOnce, edit, file };
}

for (const [lead, delivery] of [["settled", "now"], ["working", "queue"]]) {
  for (const [state, outcome] of [["settled", "completed"], ["error", "failed"], ["stopped", "interrupted"]]) {
    test(`t3: steered after a woken result, thread ${state} without a new result -> one wake (${delivery}, ${outcome})`, () => {
      const t = t3();
      const t0 = Date.now() - 600000;
      t.writeResult(t0);
      t.states(lead, "settled");
      t.wakeOnce();
      assert.equal(t.prompts().length, 1, "finish wake");
      t.steer(t0 + 60000);
      t.states(lead, "working");
      t.wakeOnce();
      assert.equal(t.prompts().length, 1, "steered thread is working again: nothing");
      t.states(lead, state);
      t.wakeOnce(); // grace starts
      t.wakeOnce();
      const got = t.prompts();
      assert.equal(got.length, 2);
      assert.equal(got[1].threadId, "th-1");
      assert.equal(got[1].delivery, delivery);
      assert.match(got[1].text, GAP);
      assert.match(got[1].text, new RegExp(`\\(thread settled: ${outcome}\\)`));
      assert.match(t.wakeOnce(), /nothing to wake/);
      assert.equal(t.prompts().length, 2, "once per steer");
    });
  }
}

test("t3: a rewritten result gets only the finish wake; no steer after the result gets nothing", () => {
  const t = t3();
  const t0 = Date.now() - 600000;
  t.writeResult(t0);
  t.states("settled", "settled");
  t.wakeOnce();
  t.steer(t0 + 60000);
  t.writeResult(t0 + 120000);
  t.wakeOnce();
  t.wakeOnce();
  const got = t.prompts();
  assert.equal(got.length, 2);
  assert.match(got[1].text, /worker w1 finished/);
  assert.equal(got.filter((p) => GAP.test(p.text)).length, 0);

  const u = t3();
  u.steer(t0 - 60000);
  u.writeResult(t0);
  u.states("settled", "settled");
  u.wakeOnce();
  u.wakeOnce();
  u.wakeOnce();
  assert.equal(u.prompts().length, 1);
});
