import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, existsSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { checkVerifierToolCall, logRefusal, piGuardExtension } from "../lib/orchestrator-guard.mjs";

const GUARD = join(dirname(fileURLToPath(import.meta.url)), "..", "lib", "orchestrator-guard.mjs");

function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "0xagent-vguard-")));
  const worktree = join(root, "wt");
  const jobDir = join(root, "job");
  mkdirSync(join(worktree, "src"), { recursive: true });
  mkdirSync(join(jobDir, "results"), { recursive: true });
  mkdirSync(join(jobDir, "notes"), { recursive: true });
  return { root, worktree, jobDir, log: join(jobDir, "decisions.tsv") };
}

const check = (s, tool, file_path, cwd) =>
  checkVerifierToolCall({ tool, input: { file_path }, cwd: cwd ?? s.worktree, worktree: s.worktree, jobDir: s.jobDir });

function run(s, stdin, extra = ["--verifier"]) {
  return spawnSync(process.execPath, [GUARD, "claude", s.jobDir, s.worktree, ...extra], { input: stdin, encoding: "utf8" });
}

const call = (tool_name, tool_input, cwd) => JSON.stringify({ tool_name, tool_input, cwd });
const rows = (s) => readFileSync(s.log, "utf8").split("\n").filter(Boolean).slice(1);

test("Write to a product file is refused and logs one 'refused Write' row naming the verifier rule", () => {
  const s = setup();
  const target = join(s.worktree, "src", "x.js");
  const r = run(s, call("Write", { file_path: target }, s.worktree));
  assert.equal(r.status, 2);
  assert.match(r.stderr, /verifier pane may not Write/);
  const got = rows(s);
  assert.equal(got.length, 1);
  const cells = got[0].split("\t");
  assert.equal(cells[1], "guard");
  assert.equal(cells[2], "refused Write");
  assert.match(cells[3], /verifier pane may only write results\/, notes\/ and the checks file/);
  assert.equal(cells[4], target);
  assert.equal(cells[5], "refused");
});

test("checks and feature-map files in the worktree are allowed; the old orka/orca names are not", () => {
  const s = setup();
  for (const name of ["0xagent.verify.json", "0xagent.features.md"]) {
    assert.deepEqual(check(s, "Edit", join(s.worktree, name)), { ok: true }, name);
  }
  for (const name of ["orka.verify.json", "orca.features.md"]) assert.equal(check(s, "Edit", join(s.worktree, name)).ok, false, name);
  assert.deepEqual(check(s, "Write", "0xagent.verify.json"), { ok: true });
  assert.equal(check(s, "Write", join(s.worktree, "src", "0xagent.verify.json")).ok, false);
});

test("results/ and notes/ in the job dir are allowed, also nested and relative", () => {
  const s = setup();
  assert.deepEqual(check(s, "Write", join(s.jobDir, "results", "verifier.json")), { ok: true });
  assert.deepEqual(check(s, "Write", join(s.jobDir, "notes", "verifier.txt")), { ok: true });
  assert.deepEqual(check(s, "Write", join(s.jobDir, "results", "shots", "a.png")), { ok: true });
  assert.deepEqual(check(s, "Write", "results/v.json", s.jobDir), { ok: true });
});

test("other job dir files are refused", () => {
  const s = setup();
  for (const name of ["job.json", "decisions.tsv", "results-x/a.json"]) {
    assert.equal(check(s, "Write", join(s.jobDir, name)).ok, false, name);
  }
  assert.equal(check(s, "Write", join(s.jobDir, "results")).ok, false);
});

test("paths outside the worktree and job dir are refused", () => {
  const s = setup();
  assert.equal(check(s, "Write", "/tmp/x").ok, false);
  assert.equal(check(s, "Write", join(homedir(), ".claude", "settings.json")).ok, false);
  assert.equal(check(s, "Write", join(s.root, "elsewhere.txt")).ok, false);
});

test(".. and symlink escapes out of results/ are refused", () => {
  const s = setup();
  const dotdot = check(s, "Write", `${s.jobDir}/results/../job.json`);
  assert.equal(dotdot.ok, false);
  assert.equal(dotdot.path, join(s.jobDir, "job.json"));
  symlinkSync(s.worktree, join(s.jobDir, "results", "link"));
  const viaLink = check(s, "Write", join(s.jobDir, "results", "link", "src", "x.js"));
  assert.equal(viaLink.ok, false);
  assert.equal(viaLink.path, join(s.worktree, "src", "x.js"));
  symlinkSync(join(s.worktree, "src", "y.js"), join(s.jobDir, "notes", "y.txt"));
  assert.equal(check(s, "Write", join(s.jobDir, "notes", "y.txt")).ok, false);
});

test("all guarded Claude tools are checked; Bash and Read pass", () => {
  const s = setup();
  const product = join(s.worktree, "src", "x.js");
  for (const tool of ["Edit", "Write", "MultiEdit"]) assert.equal(check(s, tool, product).ok, false, tool);
  assert.equal(
    checkVerifierToolCall({ tool: "NotebookEdit", input: { notebook_path: join(s.worktree, "n.ipynb") }, worktree: s.worktree, jobDir: s.jobDir }).ok,
    false,
  );
  assert.deepEqual(checkVerifierToolCall({ tool: "Bash", input: { command: "echo hi > src/x.js" }, worktree: s.worktree, jobDir: s.jobDir }), { ok: true });
  assert.deepEqual(check(s, "Read", product), { ok: true });
  assert.equal(run(s, call("Bash", { command: "echo hi > src/x.js" }, s.worktree)).status, 0);
  assert.equal(existsSync(s.log), false);
});

test("missing jobDir or worktree fails closed", () => {
  const s = setup();
  const target = join(s.jobDir, "results", "v.json");
  assert.equal(checkVerifierToolCall({ tool: "Write", input: { file_path: target }, worktree: s.worktree }).ok, false);
  assert.equal(checkVerifierToolCall({ tool: "Write", input: { file_path: target }, jobDir: s.jobDir }).ok, false);
  assert.equal(checkVerifierToolCall({ tool: "Write", input: {}, worktree: s.worktree, jobDir: s.jobDir }).ok, false);
});

test("CLI --verifier: exit 2 on a product path, 0 on 0xagent.verify.json and results/; lead mode unchanged", () => {
  const s = setup();
  assert.equal(run(s, call("Edit", { file_path: join(s.worktree, "src", "a.mjs") }, s.worktree)).status, 2);
  const ok = run(s, call("Edit", { file_path: join(s.worktree, "0xagent.verify.json") }, s.worktree));
  assert.equal(ok.status, 0);
  assert.equal(ok.stderr, "");
  assert.equal(run(s, call("Write", { file_path: join(s.jobDir, "results", "verifier.json") }, s.worktree)).status, 0);
  assert.equal(run(s, call("Write", { file_path: join(s.jobDir, "job.json") }, s.worktree)).status, 2);
  assert.equal(rows(s).length, 2);
  // the flag may come before the positional args too
  const r = spawnSync(process.execPath, [GUARD, "--verifier", "claude", s.jobDir, s.worktree], {
    input: call("Write", { file_path: "/tmp/x" }, s.worktree),
    encoding: "utf8",
  });
  assert.equal(r.status, 2);
  // without --verifier, the lead rule applies: job dir write allowed, worktree 0xagent.verify.json refused
  assert.equal(run(s, call("Write", { file_path: join(s.jobDir, "job.json") }, s.worktree), []).status, 0);
  assert.equal(run(s, call("Edit", { file_path: join(s.worktree, "0xagent.verify.json") }, s.worktree), []).status, 2);
});

test("CLI --verifier passes garbage stdin", () => {
  const s = setup();
  assert.equal(run(s, "not json {").status, 0);
  assert.equal(run(s, "").status, 0);
});

test("logRefusal with verifier:true writes the verifier why; default keeps the lead why", () => {
  const s = setup();
  logRefusal(s.jobDir, "Write", "/a", { verifier: true });
  logRefusal(s.jobDir, "Write", "/b");
  const [v, lead] = rows(s).map((l) => l.split("\t"));
  assert.match(v[3], /^verifier pane may only write/);
  assert.match(lead[3], /^orchestrator pane may only/);
});

test("piGuardExtension verifier:true blocks product writes and allows results/ and checks files", () => {
  const s = setup();
  let handler;
  piGuardExtension({ jobDir: s.jobDir, worktree: s.worktree, verifier: true })({
    on: (name, fn) => {
      if (name === "tool_call") handler = fn;
    },
  });
  assert.equal(handler({ toolName: "read", input: { path: join(s.worktree, "src", "x.js") } }, { cwd: s.worktree }), undefined);
  assert.equal(handler({ toolName: "write", input: { path: join(s.jobDir, "results", "v.json") } }, { cwd: s.worktree }), undefined);
  assert.equal(handler({ toolName: "edit", input: { path: "0xagent.verify.json" } }, { cwd: s.worktree }), undefined);
  assert.equal(existsSync(s.log), false);
  const got = handler({ toolName: "write", input: { path: "src/x.js" } }, { cwd: s.worktree });
  assert.equal(got.block, true);
  assert.match(got.reason, /verifier pane may not write/);
  assert.equal(handler({ toolName: "edit", input: { path: "/tmp/x" } }, {}).block, true);
  const got2 = rows(s);
  assert.equal(got2.length, 2);
  assert.match(got2[0], /\tguard\trefused write\tverifier pane may only write/);
});
