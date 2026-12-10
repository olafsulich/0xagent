import { execFileSync, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const OXAGENT = join(import.meta.dirname, "..", "bin", "0xagent.mjs");

// A real repo with a linked job worktree, herdr and claude stubbed on PATH. Gates are off so a
// verifier start goes straight to its pane.
function scratch({ kind = "claude", config = { gates: false } } = {}) {
  const base = mkdtempSync(join(tmpdir(), "0xagent-verifier-lock-"));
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
  "agent get") if [ -e "${base}/status-$3" ]; then echo '{"result":{"agent":{"agent_status":"'"$(cat "${base}/status-$3")"'","interactive_ready":true}}}'; exit 0; fi
    if ! grep -qx "$3" "${base}/agents" 2>/dev/null; then echo '{"error":{"message":"not found"}}'; exit 1; fi
    if [ -e "${base}/prompted-$3" ]; then echo '{"result":{"agent":{"agent_status":"working","interactive_ready":true}}}'; else echo '{"result":{"agent":{"agent_status":"idle","interactive_ready":true}}}'; fi;;
  "agent prompt") touch "${base}/prompted-$3"; if [ -e "${base}/status-$3" ]; then echo working > "${base}/status-$3"; fi; echo '{"result":{}}';;
  "pane split") echo '{"result":{"pane":{"pane_id":"p-split"}}}';;
  *) echo '{}';;
esac
`);
  writeFileSync(join(bin, "claude"), `#!/bin/sh
echo "Options:"
echo "  --model <model>   Model alias (e.g. 'sonnet' or 'opus') or full name."
`);
  writeFileSync(join(bin, "agent-browser"), "#!/bin/sh\necho '{}'\n");
  for (const n of ["herdr", "claude", "agent-browser"]) chmodSync(join(bin, n), 0o755);
  const g = (args, cwd = repo) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();
  g(["init", "-q", "-b", "main"]);
  writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { test: "node -e 0" } }));
  g(["add", "-A"]);
  g(["commit", "-qm", "base"]);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: join(base, "home"), XDG_RUNTIME_DIR: join(base, "run"), AGENT_BROWSER_SOCKET_DIR: "", OXAGENT_NO_WATCH: "1", OXAGENT_MEMORY_GUARD: "off", OXAGENT_PROMPT_POLL_MS: "50" };
  const oxagent = (args) => spawnSync("timeout", ["120", process.execPath, OXAGENT, ...args, "--cwd", repo], { encoding: "utf8", env });
  oxagent(["init"]);
  const cfgPath = join(repo, ".0xagent", "config.json");
  writeFileSync(cfgPath, JSON.stringify({ ...JSON.parse(readFileSync(cfgPath, "utf8")), ...config }));
  const id = oxagent(["new", "--kind", kind, "--title", "lock", "--goal", "g", "--no-gate"]).stdout.trim();
  const wt = join(repo, ".0xagent", "worktrees", id);
  g(["worktree", "add", "-q", "-b", `0xagent/${id}`, wt, "HEAD"]);
  const path = join(repo, ".0xagent", "jobs", `${id}.json`);
  const read = () => JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...read(), status: "running", pane: "p-1", agent: "orch", worktree: wt, baseCommit: g(["rev-parse", "HEAD"]) }));
  const dir = join(repo, ".0xagent", "jobs", id);
  const writeResult = (body) => {
    mkdirSync(join(dir, "results"), { recursive: true });
    writeFileSync(join(dir, "results", "verifier.json"), JSON.stringify({ name: "verifier", role: "verifier", round: 1, summary: "s", ...body }));
  };
  const checks = (...steps) => writeFileSync(join(wt, "0xagent.verify.json"), JSON.stringify({ steps }));
  const verifier = () => oxagent(["worker", "--job", id, "--name", "verifier", "--role", "verifier", "--task", "GOAL: x\nACCEPTANCE: it works"]);
  const builder = () => oxagent(["worker", "--job", id, "--name", "builder", "--task", "GOAL: x. SCOPE: a. ACCEPTANCE: b."]);
  const status = (name, value) => writeFileSync(join(base, `status-${name}`), value);
  const calls = () => readFileSync(log, "utf8");
  return { repo, wt, id, dir, oxagent, status, calls, read, writeResult, checks, verifier, builder, ctx: join(dir, "context") };
}

const OPEN = ["open", "http://127.0.0.1:29980/"];
const H1 = { visible: "h1" };
const READY = { text: "h1", includes: "Ready" };
const PASS = { verdict: "pass", failures: [], checks: [{ name: "0xagent verify", outcome: "pass" }] };

test("a claude verifier pane gets its own settings file with the --verifier PreToolUse guard", () => {
  const t = scratch();
  const r = t.verifier();
  assert.equal(r.status, 0, r.stderr);
  const file = join(t.ctx, "claude-settings-verifier.json");
  const settings = JSON.parse(readFileSync(file, "utf8"));
  const pre = settings.hooks.PreToolUse;
  assert.equal(pre.length, 1);
  assert.equal(pre[0].matcher, "Edit|Write|MultiEdit|NotebookEdit");
  const cmd = pre[0].hooks[0].command;
  assert.match(cmd, /orchestrator-guard\.mjs/);
  assert.match(cmd, /--verifier/);
  assert.ok(cmd.includes(t.dir), cmd);
  assert.ok(cmd.includes(t.wt), cmd);
  assert.ok(settings.hooks.PostToolUse, "the handoff hook stays");
  const start = readFileSync(join(t.repo, "..", "calls.log"), "utf8").split("\n").find((l) => l.startsWith("herdr agent start verifier"));
  assert.match(start, /claude-settings-verifier\.json/);
});

test("a builder pane keeps the plain settings file with no PreToolUse guard", () => {
  const t = scratch();
  const r = t.builder();
  assert.equal(r.status, 0, r.stderr);
  const settings = JSON.parse(readFileSync(join(t.ctx, "claude-settings.json"), "utf8"));
  assert.equal(settings.hooks.PreToolUse, undefined);
  assert.equal(existsSync(join(t.ctx, "claude-settings-verifier.json")), false);
});

test("a pi verifier pane loads pi-verifier.mjs with piGuardExtension in verifier mode", () => {
  const t = scratch({ kind: "pi" });
  const r = t.verifier();
  assert.equal(r.status, 0, r.stderr);
  const ext = readFileSync(join(t.ctx, "pi-verifier.mjs"), "utf8");
  assert.match(ext, /import \{ piGuardExtension \} from "file:\/\/.*\/lib\/orchestrator-guard\.mjs"/);
  assert.match(ext, /piGuardExtension\(\{"jobDir":".*","worktree":".*","verifier":true\}\)/);
  const b = t.builder();
  assert.equal(b.status, 0, b.stderr);
  assert.doesNotMatch(readFileSync(join(t.ctx, "pi-handoff.mjs"), "utf8"), /piGuardExtension/);
});

test("the verifier start snapshots the checks file for its round", () => {
  const t = scratch();
  t.checks(OPEN, H1);
  assert.equal(t.verifier().status, 0);
  const snap = JSON.parse(readFileSync(join(t.dir, "verify-snapshot.round-1.json"), "utf8"));
  assert.equal(snap.round, 1);
  assert.equal(snap.path, join(t.wt, "0xagent.verify.json"));
  assert.deepEqual(JSON.parse(snap.content), { steps: [OPEN, H1] });
});

test("a round that drops a check fails with failure checks-ratchet, whatever the verifier wrote", () => {
  const t = scratch();
  t.checks(OPEN, H1, READY);
  assert.equal(t.verifier().status, 0);
  t.checks(OPEN, READY); // the verifier removed { visible: "h1" }
  t.writeResult(PASS);
  const status = t.oxagent(["status", t.id]);
  assert.equal(status.status, 0, status.stderr);
  const v = t.read().verifier;
  assert.equal(v.verdict, "fail");
  assert.deepEqual(v.history.at(-1).failing, ["checks-ratchet"]);
  assert.match(status.stdout, /verifier: fail, round 1/);
  const digest = t.oxagent(["digest", t.id]).stdout;
  assert.match(digest, /blocking: checks-ratchet: 0xagent\.verify\.json weakened during verifier round 1: .*step 2 dropped or loosened: \{"visible":"h1"\}/);
});

test("a round that only adds a check keeps its pass", () => {
  const t = scratch();
  t.checks(OPEN, H1);
  assert.equal(t.verifier().status, 0);
  t.checks(OPEN, H1, READY);
  t.writeResult(PASS);
  assert.equal(t.oxagent(["status", t.id]).status, 0);
  const v = t.read().verifier;
  assert.equal(v.verdict, "pass");
  assert.deepEqual(v.history.at(-1).failing, []);
});

test("a round may author the checks file when none existed", () => {
  const t = scratch();
  assert.equal(t.verifier().status, 0);
  t.checks(OPEN, H1);
  t.writeResult(PASS);
  t.oxagent(["status", t.id]);
  assert.equal(t.read().verifier.verdict, "pass");
});

test("verify: false skips the ratchet (no snapshot)", () => {
  const t = scratch({ config: { gates: false, verify: false } });
  t.checks(OPEN, H1);
  assert.equal(t.verifier().status, 0);
  assert.equal(existsSync(join(t.dir, "verify-snapshot.round-1.json")), false);
  rmSync(join(t.wt, "0xagent.verify.json"));
  t.writeResult(PASS);
  t.oxagent(["status", t.id]);
  assert.equal(t.read().verifier.verdict, "pass");
});

test("the wake for a weakened round tells the orchestrator verdict fail and names checks-ratchet", () => {
  const t = scratch();
  t.checks(OPEN, H1, READY);
  assert.equal(t.verifier().status, 0);
  t.checks(OPEN, READY);
  t.writeResult({ ...PASS, summary: "all green" });
  t.status("verifier", "done");
  t.status("orch", "idle");
  const r = t.oxagent(["wake", t.id]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /wake verifier: wake sent/);
  const log = t.calls();
  const wake = log.slice(log.indexOf("herdr agent prompt orch "));
  assert.match(wake, /0xagent wake: verifier verifier finished \(verdict fail, 1 blocking failure\(s\)\)/);
  assert.match(wake, /checks-ratchet: 0xagent\.verify\.json weakened during verifier round 1: .*step 2 dropped or loosened/);
  assert.match(wake, /all green/);
});

test("the wake for a round that only added checks still says verdict pass", () => {
  const t = scratch();
  t.checks(OPEN, H1);
  assert.equal(t.verifier().status, 0);
  t.checks(OPEN, H1, READY);
  t.writeResult(PASS);
  t.status("verifier", "done");
  t.status("orch", "idle");
  assert.equal(t.oxagent(["wake", t.id]).status, 0);
  const log = t.calls();
  const wake = log.slice(log.indexOf("herdr agent prompt orch "));
  assert.match(wake, /0xagent wake: verifier verifier finished \(verdict pass\)/);
  assert.doesNotMatch(wake, /checks-ratchet/);
});

test("a script checks file edited during the round fails it", () => {
  const t = scratch({ config: { gates: false, verify: "check.sh" } });
  writeFileSync(join(t.wt, "check.sh"), "#!/bin/sh\nfalse\n");
  assert.equal(t.verifier().status, 0);
  writeFileSync(join(t.wt, "check.sh"), "#!/bin/sh\nexit 0\nfalse\n");
  t.writeResult(PASS);
  t.oxagent(["status", t.id]);
  const v = t.read().verifier;
  assert.equal(v.verdict, "fail");
  assert.deepEqual(v.history.at(-1).failing, ["checks-ratchet"]);
});
