// Per-job backend choice: --backend on 0xagent new and 0xagent run, OXAGENT_BACKEND, the repo config's
// "backend" and "t3" block, the t3 refusal, and 0xagent doctor's view of every source.
import { execFileSync, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as backends from "../lib/backend/index.mjs";
import * as doctor from "../lib/doctor.mjs";

const OXAGENT = join(import.meta.dirname, "..", "bin", "0xagent.mjs");

// A minimal fake hc: enough of herdr-core's JSON-RPC for 0xagent run to start a lead.
const FAKE_HC = `#!/usr/bin/env node
const fs = require("node:fs");
const stateFile = process.env.FAKE_HC_STATE;
const s = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : { next: 1, terminals: [] };
const req = JSON.parse(fs.readFileSync(0, "utf8").trim().split("\\n")[0]);
fs.appendFileSync(process.env.FAKE_HC_LOG, req.method + "\\n");
const p = req.params || {};
const find = (t) => s.terminals.find((x) => x.address === t) || s.terminals.find((x) => x.state === "live" && x.name === t);
const reply = (result) => { fs.writeFileSync(stateFile, JSON.stringify(s)); console.log(JSON.stringify({ jsonrpc: "2.0", id: req.id, result })); };
const fail = (kind, message) => console.log(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32000, message, data: { kind } } }));
const matches = (t) => (p.all || t.state === "live") && Object.entries(p.labels || {}).every(([k, v]) => t.labels[k] === v);
switch (req.method) {
  case "terminal.run": { const t = { address: "t" + s.next++, name: p.name || null, argv: p.argv, cwd: p.cwd, env: p.env, labels: p.labels || {}, parent: p.parent || null, state: "live", reported: true, status: { app: "claude-code", state: "idle" }, screen: "❯ " }; s.terminals.push(t); reply(t); break; }
  case "terminal.list": reply({ terminals: s.terminals.filter(matches), hidden_finished: 0, machines: [] }); break;
  case "terminal.get": { const t = find(p.terminal); t ? reply(t) : fail("not_found", "no terminal"); break; }
  case "terminal.send": { const t = find(p.terminal); if (!t) { fail("not_found", "no terminal"); break; } t.status = { app: "claude-code", state: "working" }; reply({ started: true, status: "idle", turn: 0 }); break; }
  case "terminal.keys": { const t = find(p.terminal); t ? reply({ turn: 0, status: t.status?.state }) : fail("not_found", "no terminal"); break; }
  case "terminal.read": { const t = find(p.terminal); t ? reply({ text: t.screen, complete: true, how: "screen" }) : fail("not_found", "no terminal"); break; }
  case "terminal.label": { const t = find(p.terminal); if (!t) { fail("not_found", "no terminal"); break; } Object.assign(t.labels, p.labels); reply(t); break; }
  case "terminal.kill": { const t = find(p.terminal); if (!t) { fail("not_found", "no terminal"); break; } t.state = "finished"; reply(t); break; }
  case "terminal.rm": { s.terminals = s.terminals.filter((x) => x.address !== p.terminal); reply({ removed: p.terminal }); break; }
  case "doc.get": reply({ value: null, version: 0 }); break;
  case "doc.set": reply({ version: 1 }); break;
  default: fail("invalid_params", "unknown method " + req.method);
}
`;

function scratch() {
  const base = mkdtempSync(join(tmpdir(), "0xagent-backend-choice-"));
  process.on("exit", () => rmSync(base, { recursive: true, force: true }));
  const bin = join(base, "bin");
  const run = join(base, "run");
  const repo = join(base, "repo");
  for (const d of [bin, run, repo, join(base, "home"), join(run, "herdr-core")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(run, "herdr-core", "default.sock"), "");
  const state = join(base, "hc-state.json");
  const log = join(base, "hc.log");
  writeFileSync(log, "");
  writeFileSync(join(bin, "hc"), FAKE_HC);
  writeFileSync(join(bin, "claude"), `#!/bin/sh\necho "Options:"\necho "  --model <model>   Model alias (e.g. 'sonnet', 'haiku' or 'opus') or full name."\n`);
  writeFileSync(join(bin, "agent-browser"), "#!/bin/sh\necho '{}'\n");
  // herdr records each call and fails, so a job on herdr is seen by its calls and stops early.
  writeFileSync(join(bin, "herdr"), `#!/bin/sh\necho "herdr $*" >> "${base}/herdr.log"\necho '{"error":{"message":"herdr called"}}'\nexit 1\n`);
  writeFileSync(join(bin, "pi"), `#!/bin/sh\necho 1.4.0\n`);
  for (const n of ["hc", "claude", "agent-browser", "herdr", "pi"]) chmodSync(join(bin, n), 0o755);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: join(base, "home"), XDG_RUNTIME_DIR: run, XDG_CONFIG_HOME: join(base, "config"), FAKE_HC_STATE: state, FAKE_HC_LOG: log, OXAGENT_HC_POLL_MS: "20", AGENT_BROWSER_SOCKET_DIR: "", OXAGENT_NO_WATCH: "1", OXAGENT_MEMORY_GUARD: "off", OXAGENT_READY_WAIT_MS: "3000", OXAGENT_PROMPT_WAIT_MS: "3000", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  for (const k of ["OXAGENT_JOB", "OXAGENT_BACKEND"]) delete env[k];
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, env });
  execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "init"], { cwd: repo, env });
  const oxagent = (args, extra = {}) => spawnSync(process.execPath, [OXAGENT, ...args, "--cwd", repo], { encoding: "utf8", env: { ...env, ...extra } });
  assert.equal(oxagent(["init"]).status, 0);
  const configFile = join(repo, ".0xagent", "config.json");
  const baseConfig = JSON.parse(readFileSync(configFile, "utf8"));
  const config = (extra) => writeFileSync(configFile, JSON.stringify({ ...baseConfig, ...extra }, null, 2));
  const jobOf = (id) => JSON.parse(readFileSync(join(repo, ".0xagent", "jobs", `${id}.json`), "utf8"));
  let n = 0;
  const newJob = (args = [], extra = {}) => {
    const got = oxagent(["new", "--title", `bc ${++n}`, "--goal", "g", "--no-gate", ...args], extra);
    assert.equal(got.status, 0, got.stderr);
    return got.stdout.trim();
  };
  const hcCalls = () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
  const herdrCalls = () => (existsSync(join(base, "herdr.log")) ? readFileSync(join(base, "herdr.log"), "utf8") : "");
  return { base, repo, env, oxagent, config, jobOf, newJob, hcCalls, herdrCalls };
}

test("resolveBackend: flag beats OXAGENT_BACKEND beats config beats hc", () => {
  const r = (o) => backends.resolveBackend(o);
  assert.equal(r({ env: {} }).name, "hc");
  assert.equal(r({ env: {} }).source, "default");
  assert.deepEqual(r({ env: {}, config: { backend: "herdr" } }), { ...r({ env: {}, config: { backend: "herdr" } }), name: "herdr", source: '.0xagent/config.json "backend"' });
  assert.equal(r({ env: { OXAGENT_BACKEND: "HC" }, config: { backend: "herdr" } }).name, "hc");
  assert.equal(r({ env: { OXAGENT_BACKEND: "hc" }, config: { backend: "herdr" } }).source, "OXAGENT_BACKEND");
  assert.equal(r({ flag: "herdr", env: { OXAGENT_BACKEND: "hc" }, config: { backend: "hc" } }).name, "herdr");
  assert.equal(r({ flag: "herdr", env: { OXAGENT_BACKEND: "hc" } }).source, "--backend");
  assert.equal(r({ env: { ORKA_BACKEND: "herdr" } }).source, "default", "the old ORKA_BACKEND is not read");
  for (const [o, source] of [
    [{ flag: "t3", env: {} }, "--backend"],
    [{ env: { OXAGENT_BACKEND: "t3" } }, "OXAGENT_BACKEND"],
    [{ env: {}, config: { backend: "t3" } }, '.0xagent/config.json "backend"'],
  ]) assert.deepEqual([r(o).name, r(o).source], ["t3", source], "t3 is accepted by the parser");
  assert.throws(() => r({ flag: "tmux", env: {} }), { message: '--backend must be one of hc, t3, herdr, got "tmux"' });
  assert.throws(() => r({ env: { OXAGENT_BACKEND: "x" } }), { message: 'OXAGENT_BACKEND must be one of hc, t3, herdr, got "x"' });
  assert.throws(() => r({ env: {}, config: { backend: 3 } }), { message: '.0xagent/config.json "backend" must be one of hc, t3, herdr, got "3"' });
  // A bad lower source does not stop a higher one; strict false reports the winner's error.
  assert.equal(r({ flag: "hc", env: { OXAGENT_BACKEND: "x" } }).name, "hc");
  const soft = r({ env: { OXAGENT_BACKEND: "x" }, strict: false });
  assert.equal(soft.name, "");
  assert.match(soft.error, /OXAGENT_BACKEND must be one of hc, t3, herdr/);
  assert.deepEqual(backends.BACKENDS, ["hc", "herdr"], "t3 is a choice, not a built backend");
});

test("t3Config: defaults, types and unknown keys", () => {
  const d = { url: "http://127.0.0.1:3773", baseDir: null, provider: "claudeAgent" };
  assert.deepEqual(backends.t3Config(undefined), d);
  assert.deepEqual(backends.t3Config(null), d);
  assert.deepEqual(backends.t3Config({}), d);
  assert.deepEqual(backends.t3Config({ url: "http://h:1", baseDir: "/srv/t3", provider: "codex" }), { url: "http://h:1", baseDir: "/srv/t3", provider: "codex" });
  assert.deepEqual(backends.t3Config({ baseDir: null }), d);
  for (const [block, re] of [
    [[], /"t3" must be an object/],
    ["x", /"t3" must be an object/],
    [{ url: 3 }, /"t3.url" must be a non-empty string/],
    [{ url: "" }, /"t3.url" must be a non-empty string/],
    [{ baseDir: 1 }, /"t3.baseDir" must be a non-empty string or null/],
    [{ baseDir: false }, /"t3.baseDir" must be a non-empty string or null/],
    [{ provider: {} }, /"t3.provider" must be a non-empty string/],
    [{ access: "supervised" }, /"t3" has unknown key\(s\) access; allowed: url, baseDir, provider/],
    [{ allow: ["Bash"] }, /"t3" has unknown key\(s\) allow/],
    [{ url: "http://h:1", access: "x", allow: [] }, /unknown key\(s\) access, allow/],
  ]) assert.throws(() => backends.t3Config(block), re, JSON.stringify(block));
});

test("0xagent new and run: a bad t3 config block or backend name fails, naming the source and the choices", () => {
  const t = scratch();
  t.config({ t3: { url: "http://h:1", access: "supervised" } });
  let got = t.oxagent(["new", "--title", "a", "--goal", "g"]);
  assert.notEqual(got.status, 0);
  assert.match(got.stderr, /\.0xagent\/config\.json "t3" has unknown key\(s\) access/);
  t.config({ t3: { baseDir: 7 } });
  assert.match(t.oxagent(["new", "--title", "a", "--goal", "g"]).stderr, /"t3.baseDir" must be/);
  t.config({ t3: { url: "http://127.0.0.1:3773", baseDir: null, provider: "claudeAgent" } });
  const id = t.newJob();
  t.config({ backend: "screen" });
  got = t.oxagent(["run", id]);
  assert.notEqual(got.status, 0);
  assert.match(got.stderr, /\.0xagent\/config\.json "backend" must be one of hc, t3, herdr, got "screen"/);
  got = t.oxagent(["run", id], { OXAGENT_BACKEND: "zellij" });
  assert.match(got.stderr, /OXAGENT_BACKEND must be one of hc, t3, herdr, got "zellij"/);
  got = t.oxagent(["new", "--title", "b", "--goal", "g", "--backend", "tmux"]);
  assert.match(got.stderr, /--backend must be one of hc, t3, herdr, got "tmux"/);
  got = t.oxagent(["run", id, "--backend", "tmux"]);
  assert.match(got.stderr, /--backend must be one of hc, t3, herdr, got "tmux"/);
  assert.equal(t.jobOf(id).status, "queued");
  assert.deepEqual(t.hcCalls(), []);
});

test("0xagent new stores only a --backend; OXAGENT_BACKEND and config are left to 0xagent run", () => {
  const t = scratch();
  t.config({ backend: "t3" });
  const flagged = t.newJob(["--backend", "HERDR"], { OXAGENT_BACKEND: "hc" });
  assert.equal(t.jobOf(flagged).backend, "herdr", "the flag beats OXAGENT_BACKEND and config");
  const plain = t.newJob([], { OXAGENT_BACKEND: "herdr" });
  assert.equal("backend" in t.jobOf(plain), false, "no flag: nothing stored, resolved at run");
  assert.equal("t3" in t.jobOf(flagged), false);
  assert.equal("t3" in t.jobOf(plain), false);
});

test("0xagent run: run --backend > stored --backend > OXAGENT_BACKEND > config > hc", () => {
  const t = scratch();
  const runOn = (id, args = [], env = {}) => {
    const got = t.oxagent(["run", id, ...args], env);
    return { got, job: t.jobOf(id) };
  };
  // default: hc, and the job starts.
  let id = t.newJob();
  let { got, job } = runOn(id);
  assert.equal(got.status, 0, got.stderr);
  assert.equal(job.backend, "hc");
  assert.equal(job.status, "running");
  assert.equal("t3" in job, false, "an hc job has no t3 field");
  assert.equal(t.herdrCalls(), "");
  // config herdr: the job records herdr (the herdr stub then fails the start).
  t.config({ backend: "herdr" });
  id = t.newJob();
  ({ job } = runOn(id));
  assert.equal(job.backend, "herdr");
  assert.match(t.herdrCalls(), /herdr /);
  // OXAGENT_BACKEND beats config.
  id = t.newJob();
  ({ got, job } = runOn(id, [], { OXAGENT_BACKEND: "hc" }));
  assert.equal(got.status, 0, got.stderr);
  assert.equal(job.backend, "hc");
  // a stored 0xagent new --backend beats OXAGENT_BACKEND.
  t.config({});
  id = t.newJob(["--backend", "herdr"]);
  ({ job } = runOn(id, [], { OXAGENT_BACKEND: "hc" }));
  assert.equal(job.backend, "herdr");
  // 0xagent run --backend overrides the stored one before start, and beats OXAGENT_BACKEND and config.
  t.config({ backend: "herdr" });
  id = t.newJob(["--backend", "herdr"]);
  ({ got, job } = runOn(id, ["--backend", "hc"], { OXAGENT_BACKEND: "herdr" }));
  assert.equal(got.status, 0, got.stderr);
  assert.equal(job.backend, "hc");
  assert.equal(job.status, "running");
  // job.backend stays the source for later commands: 0xagent status works with OXAGENT_BACKEND changed.
  const status = t.oxagent(["status", id], { OXAGENT_BACKEND: "herdr" });
  assert.equal(status.status, 0, status.stderr);
});

test("t3 from the flag, OXAGENT_BACKEND or config is accepted; an unreachable t3 refuses 0xagent run before anything starts", () => {
  const t = scratch();
  // A stub t3 adapter that reports itself unreachable: nothing here may reach a real t3 server.
  const down = join(t.base, "t3-down.mjs");
  writeFileSync(down, `export function createT3Backend() { return { caps: {}, async reachable() { return { ok: false, why: "t3 is down (stub)" }; } }; }\n`);
  const seam = { OXAGENT_T3_ADAPTER: down };
  const cases = [
    { name: "0xagent new --backend", newArgs: ["--backend", "t3"] },
    { name: "0xagent run --backend", runArgs: ["--backend", "t3"] },
    { name: "OXAGENT_BACKEND", env: { OXAGENT_BACKEND: "t3" } },
    { name: "config", config: { backend: "t3" } },
  ];
  for (const c of cases) {
    t.config(c.config || {});
    const env = { ...seam, ...(c.env || {}) };
    const id = t.newJob(c.newArgs || [], env);
    if (c.newArgs) assert.equal(t.jobOf(id).backend, "t3", c.name);
    const before = t.jobOf(id);
    const got = t.oxagent(["run", id, ...(c.runArgs || [])], env);
    assert.notEqual(got.status, 0, c.name);
    assert.equal(got.stderr.trim().split("\n").at(-1).replace(/^0xagent: /, ""), "t3 is down (stub)", `${c.name}: ${got.stderr}`);
    const job = t.jobOf(id);
    assert.equal(job.status, "queued", c.name);
    assert.equal(job.worktree, "", c.name);
    assert.equal(job.pane, "", c.name);
    assert.deepEqual(job, before, `${c.name}: the refused run changed nothing on the job`);
    assert.equal("t3" in job, false, c.name);
    assert.equal(existsSync(join(t.repo, ".0xagent", "worktrees", id)), false, c.name);
  }
  assert.deepEqual(t.hcCalls(), [], "nothing started on hc");
  assert.equal(t.herdrCalls(), "", "nothing started on herdr");
  // A t3 job can still be moved to hc at run.
  t.config({});
  const id = t.newJob(["--backend", "t3"]);
  const got = t.oxagent(["run", id, "--backend", "hc"]);
  assert.equal(got.status, 0, got.stderr);
  assert.equal(t.jobOf(id).backend, "hc");
});

test("0xagent doctor lists each source's backend and which wins", () => {
  const t = scratch();
  const line = (got) => got.stdout.split("\n").find((l) => / backend: /.test(l)) || "";
  t.config({ backend: "t3" });
  let got = t.oxagent(["doctor"], { OXAGENT_BACKEND: "herdr" });
  let l = line(got);
  assert.match(l, /^\s+ok\s+backend: /, got.stdout);
  assert.match(l, /--backend n\/a/);
  assert.match(l, /OXAGENT_BACKEND herdr/);
  assert.match(l, /\.0xagent\/config\.json "backend" t3/);
  assert.match(l, /default hc/);
  assert.match(l, /wins: OXAGENT_BACKEND -> herdr/);
  got = t.oxagent(["doctor"]);
  l = line(got);
  assert.match(l, /ok\s+backend: .*OXAGENT_BACKEND unset.*wins: \.0xagent\/config\.json "backend" -> t3$/, got.stdout);
  t.config({});
  l = line(t.oxagent(["doctor"]));
  assert.match(l, /ok\s+backend: --backend n\/a \(per command\), OXAGENT_BACKEND unset, \.0xagent\/config\.json "backend" unset, default hc; wins: default -> hc/);
  t.config({ backend: "hc", t3: { allow: ["Bash"] } });
  got = t.oxagent(["doctor"], { OXAGENT_BACKEND: "nope" });
  l = line(got);
  assert.match(l, /FAIL\s+backend: .*OXAGENT_BACKEND invalid \("nope"\).*\.0xagent\/config\.json "backend" hc.*wins: OXAGENT_BACKEND -> invalid/, got.stdout);
  assert.match(l, /unknown key\(s\) allow/);
  assert.equal(got.status, 1);
});

test("doctor.backendCheck renders sources without a probe", () => {
  const { sources } = backends.resolveBackend({ env: { OXAGENT_BACKEND: "hc" }, config: { backend: "herdr" } });
  const c = doctor.backendCheck({ sources });
  assert.equal(c.status, "ok");
  assert.equal(c.detail, '--backend n/a (per command), OXAGENT_BACKEND hc, .0xagent/config.json "backend" herdr, default hc; wins: OXAGENT_BACKEND -> hc');
});
