import { execFileSync, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const OXAGENT = join(import.meta.dirname, "..", "bin", "0xagent.mjs");
const TASK = "GOAL: x\nSCOPE: a\nACCEPTANCE: b";

// A real git repo, a fake herdr (as in test/autonomy.test.mjs; every split gets a fresh pane id) and an
// 0xagent config dir inside the scratch, so no test touches ~/.config.
function scratch() {
  const base = mkdtempSync(join(tmpdir(), "0xagent-agents-"));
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
  "pane split") n=$(cat "${base}/splits" 2>/dev/null || echo 0); n=$((n + 1)); echo $n > "${base}/splits"; echo "{\\"result\\":{\\"pane\\":{\\"pane_id\\":\\"p-split-$n\\"}}}";;
  "agent list") echo '{"result":{"agents":[]}}';;
  "agent get")
    if [ ! -e "${base}/prompted" ]; then
      if [ ! -e "${base}/seen-$3" ]; then touch "${base}/seen-$3"; echo '{"error":{"code":"agent_not_found","message":"no"}}'; exit 1; fi
      echo '{"result":{"agent":{"agent_status":"idle","interactive_ready":true}}}'; exit 0
    fi
    echo '{"result":{"agent":{"agent_status":"working"}}}';;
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
  const g = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", env }).trim();
  g("init", "-q", "-b", "main");
  g("commit", "-q", "--allow-empty", "-m", "init");
  const oxagent = (args) => spawnSync(process.execPath, [OXAGENT, ...args, "--cwd", repo], { cwd: repo, encoding: "utf8", env });
  oxagent(["init"]);
  g("add", ".gitignore");
  g("commit", "-q", "-m", "ignore .0xagent");
  const agents = (id) => JSON.parse(readFileSync(join(repo, ".0xagent", "jobs", id, "agents.json"), "utf8"));
  const start = () => {
    const id = oxagent(["new", "--title", "map", "--goal", "add a file", "--no-gate"]).stdout.trim();
    const r = oxagent(["run", id]);
    assert.equal(r.status, 0, r.stderr);
    return id;
  };
  // A fresh agent name for the next start: the fake reports every name as taken once prompted.
  const worker = (id, name) => {
    for (const f of readdirSync(base)) if (f === "prompted" || f.startsWith("seen-")) rmSync(join(base, f));
    const r = oxagent(["worker", "--job", id, "--name", name, "--task", TASK]);
    assert.equal(r.status, 0, r.stderr);
  };
  return { oxagent, agents, start, worker };
}


test("0xagent run and 0xagent worker write agents.json keyed by pane id; 0xagent stop closes every agent", () => {
  const t = scratch();
  const id = t.start();
  let map = t.agents(id);
  assert.deepEqual(Object.keys(map), ["p-root"]);
  assert.equal(map["p-root"].worker, "orchestrator");
  assert.equal(map["p-root"].role, "orchestrator");
  assert.equal(map["p-root"].backend, "herdr");
  assert.equal(map["p-root"].state, "live");
  t.worker(id, "builder");
  map = t.agents(id);
  assert.equal(map["p-split-1"].worker, "builder");
  assert.equal(map["p-split-1"].role, "worker");
  assert.equal(map["p-split-1"].pane, "p-split-1");
  assert.equal(map["p-split-1"].state, "live");
  assert.equal(t.oxagent(["stop", id, "enough"]).status, 0);
  map = t.agents(id);
  for (const key of ["p-root", "p-split-1"]) {
    assert.equal(map[key].state, "closed", key);
    assert.ok(map[key].closedAt, key);
    assert.ok(map[key].worker, `${key} keeps its record`);
  }
});

test("0xagent done closes the lead and worker records", () => {
  const t = scratch();
  const id = t.start();
  t.worker(id, "builder");
  const r = t.oxagent(["done", id, "--give-up", "test"]);
  assert.equal(r.status, 0, r.stderr);
  const map = t.agents(id);
  assert.deepEqual(
    Object.entries(map).map(([k, v]) => [k, v.worker, v.role, v.state]),
    [
      ["p-root", "orchestrator", "orchestrator", "closed"],
      ["p-split-1", "builder", "worker", "closed"],
    ],
  );
});
