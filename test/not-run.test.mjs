import { execFileSync, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const OXAGENT = join(import.meta.dirname, "..", "bin", "0xagent.mjs");

// A real repo with a linked job worktree and a herdr stub that starts agents. gateBudget "0s" makes
// every gate step of a round "skipped" (round budget spent) without timing races.
function scratch({ config } = {}) {
  const base = mkdtempSync(join(tmpdir(), "0xagent-not-run-"));
  process.on("exit", () => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, "repo");
  const bin = join(base, "bin");
  for (const d of [repo, bin, join(base, "home"), join(base, "run")]) mkdirSync(d, { recursive: true });
  const log = join(base, "calls.log");
  writeFileSync(log, "");
  writeFileSync(join(bin, "herdr"), `#!/bin/sh
echo "herdr $*" >> "${log}"
case "$1 $2" in
  "agent start") echo "$3" >> "${base}/agents"; echo '{"result":{}}';;
  "agent get") if ! grep -qx "$3" "${base}/agents" 2>/dev/null; then echo '{"error":{"message":"not found"}}'; exit 1; fi
    if [ -e "${base}/prompted-$3" ]; then echo '{"result":{"agent":{"agent_status":"working","interactive_ready":true}}}'; else echo '{"result":{"agent":{"agent_status":"idle","interactive_ready":true}}}'; fi;;
  "agent prompt") touch "${base}/prompted-$3"; echo '{"result":{}}';;
  "pane split") echo '{"result":{"pane":{"pane_id":"p-split"}}}';;
  *) echo '{}';;
esac
`);
  writeFileSync(join(bin, "agent-browser"), "#!/bin/sh\necho '{}'\n");
  for (const n of ["herdr", "agent-browser"]) chmodSync(join(bin, n), 0o755);
  const g = (args, cwd = repo) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();
  g(["init", "-q", "-b", "main"]);
  writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { test: "node -e 0" } }));
  g(["add", "-A"]);
  g(["commit", "-qm", "base"]);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: join(base, "home"), XDG_RUNTIME_DIR: join(base, "run"), AGENT_BROWSER_SOCKET_DIR: "", OXAGENT_NO_WATCH: "1", OXAGENT_MEMORY_GUARD: "off", OXAGENT_PROMPT_POLL_MS: "50" };
  const oxagent = (args) => spawnSync("timeout", ["120", process.execPath, OXAGENT, ...args, "--cwd", repo], { encoding: "utf8", env });
  oxagent(["init"]);
  if (config) writeFileSync(join(repo, ".0xagent", "config.json"), JSON.stringify(config));
  const id = oxagent(["new", "--kind", "pi", "--title", "n", "--goal", "g", "--no-gate"]).stdout.trim();
  const wt = join(repo, ".0xagent", "worktrees", id);
  g(["worktree", "add", "-q", "-b", `0xagent/${id}`, wt, "HEAD"]);
  const path = join(repo, ".0xagent", "jobs", `${id}.json`);
  const read = () => JSON.parse(readFileSync(path, "utf8"));
  const patch = (extra) => writeFileSync(path, JSON.stringify({ ...read(), ...extra }));
  patch({ status: "running", pane: "p-1", agent: "orch", worktree: wt, baseCommit: g(["rev-parse", "HEAD"]) });
  const results = join(repo, ".0xagent", "jobs", id, "results");
  mkdirSync(results, { recursive: true });
  const writeResult = (body) => writeFileSync(join(results, "verifier.json"), JSON.stringify({ name: "verifier", role: "verifier", round: 1, summary: "s", ...body }));
  const payload = () => {
    const line = oxagent(["webhook", id, "--dry-run"]).stdout.split("\n").find((l) => l.startsWith("payload: "));
    return JSON.parse(line.slice("payload: ".length));
  };
  const calls = () => readFileSync(log, "utf8");
  return { repo, wt, id, oxagent, read, patch, writeResult, payload, calls };
}

const SKIPPED = { verdict: "pass", failures: [], checks: [{ name: "0xagent verify", outcome: "skipped", notes: "no UI" }], notRun: [{ check: "npm run check", reason: "budget" }] };

test("a pass with skipped checks and notRun stays a pass and names both checks as NOT run", () => {
  const t = scratch();
  t.patch({ verifier: { rounds: 1, verdict: null, history: [] } });
  t.writeResult(SKIPPED);
  const status = t.oxagent(["status", t.id]);
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /^ {2}verified by verifier: pass, 2 checks NOT run \(0xagent verify, npm run check\), round 1$/m);
  const v = t.read().verifier;
  assert.equal(v.verdict, "pass");
  assert.deepEqual(v.notRun, [
    { check: "0xagent verify", reason: "no UI", source: "verifier" },
    { check: "npm run check", reason: "budget", source: "verifier" },
  ]);
  const p = t.payload();
  assert.equal(p.verifier, "verified by verifier: pass, 2 checks NOT run (0xagent verify, npm run check), round 1");
  assert.equal(p.verification.verdict, "pass");
  assert.deepEqual(p.verification.notRun, v.notRun);
});

test("one check not run says \"1 check NOT run\"; a duplicate name is counted once", () => {
  const t = scratch();
  t.patch({ verifier: { rounds: 1, verdict: null, history: [] } });
  t.writeResult({ verdict: "pass", failures: [], checks: [{ name: "0xagent verify", outcome: "skipped" }], notRun: [{ check: "0xagent verify", reason: "dup" }] });
  assert.match(t.oxagent(["status", t.id]).stdout, /verified by verifier: pass, 1 check NOT run \(0xagent verify\), round 1\n/);
  assert.deepEqual(t.read().verifier.notRun, [{ check: "0xagent verify", reason: "skipped", source: "verifier" }]);
});

test("a pass with nothing skipped keeps the exact old line and the payload has no notRun", () => {
  const t = scratch();
  t.patch({ verifier: { rounds: 1, verdict: null, history: [] } });
  t.writeResult({ verdict: "pass", failures: [], checks: [{ name: "0xagent verify", outcome: "pass" }] });
  assert.match(t.oxagent(["status", t.id]).stdout, /^ {2}verified by verifier: pass, round 1$/m);
  assert.equal(t.read().verifier.notRun, undefined);
  const p = t.payload();
  assert.equal(p.verifier, "verified by verifier: pass, round 1");
  assert.equal("notRun" in p.verification, false);
});

test("notRun never changes a fail verdict and is not shown on it", () => {
  const t = scratch();
  t.patch({ verifier: { rounds: 1, verdict: null, history: [] } });
  t.writeResult({ ...SKIPPED, verdict: "fail", failures: [{ check: "x", evidence: "e" }] });
  assert.match(t.oxagent(["status", t.id]).stdout, /^ {2}verifier: fail, round 1$/m);
  assert.equal(t.read().verifier.verdict, "fail");
});

test("a gate step skipped by the round budget is recorded in gates history and in job.verifier.notRun with source gate", () => {
  const t = scratch({ config: { gateBudget: "0s" } });
  const r = t.oxagent(["worker", "--job", t.id, "--name", "verifier", "--role", "verifier", "--task", "GOAL: x\nACCEPTANCE: it works"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /gate test: skipped/);
  const gates = t.read().gates;
  assert.equal(gates.verdict, "pass", "a skipped gate is not a failure");
  assert.deepEqual(gates.history.at(-1).skipped, [{ gate: "test", why: "round budget spent" }]);
  t.writeResult({ verdict: "pass", failures: [], checks: [{ name: "acceptance", outcome: "pass" }] });
  const status = t.oxagent(["status", t.id]).stdout;
  assert.match(status, /verified by verifier: pass, 1 check NOT run \(test\), round 1/);
  assert.match(status, /gates: round 1 pass, NOT run: test \(round budget spent\)/);
  const v = t.read().verifier;
  assert.equal(v.verdict, "pass");
  assert.deepEqual(v.notRun, [{ check: "test", reason: "round budget spent", source: "gate" }]);
  assert.deepEqual(t.payload().verification.notRun, [{ check: "test", reason: "round budget spent", source: "gate" }]);
});

test("a gate round with nothing skipped records no skipped field", () => {
  const t = scratch();
  const r = t.oxagent(["worker", "--job", t.id, "--name", "verifier", "--role", "verifier", "--task", "GOAL: x\nACCEPTANCE: it works"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal("skipped" in t.read().gates.history.at(-1), false);
});

test("the verifier prompt asks for notRun and says a skip is never omitted", () => {
  const t = scratch({ config: { gates: false } });
  const r = t.oxagent(["worker", "--job", t.id, "--name", "verifier", "--role", "verifier", "--task", "GOAL: x"]);
  assert.equal(r.status, 0, r.stderr);
  const prompt = t.calls().slice(t.calls().indexOf("herdr agent prompt verifier "));
  assert.match(prompt, /"notRun":\[\{"check":"<check name>","reason":"<why it did not run>"\}\]/);
  assert.match(prompt, /Never omit a skip/);
});
