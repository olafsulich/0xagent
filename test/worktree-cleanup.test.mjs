import { execFileSync, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { formatKb, removableWorktree } from "../lib/lifecycle.mjs";

const OXAGENT = join(import.meta.dirname, "..", "bin", "0xagent.mjs");

// A real git repo with one commit; herdr and agent-browser are stubs that only log.
function scratch() {
  const base = mkdtempSync(join(tmpdir(), "0xagent-wtclean-"));
  process.on("exit", () => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, "repo");
  const bin = join(base, "bin");
  for (const d of [repo, bin, join(base, "home"), join(base, "run", "agent-browser")]) mkdirSync(d, { recursive: true });
  const log = join(base, "calls.log");
  writeFileSync(log, "");
  for (const name of ["herdr", "agent-browser"]) {
    writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${log}"\necho '{}'\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const g = (args, cwd = repo) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  g(["init", "-q", "-b", "main"]);
  g(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"]);
  const env = { PATH: `${bin}:${process.env.PATH}`, HOME: join(base, "home"), XDG_RUNTIME_DIR: join(base, "run"), AGENT_BROWSER_SOCKET_DIR: "", OXAGENT_NO_WATCH: "1", OXAGENT_MEMORY_GUARD: "off" };
  // 0xagent cleanup is wrapped in timeout, so a hang fails the test instead of stalling the suite.
  const oxagent = (args) => spawnSync("timeout", ["60", process.execPath, OXAGENT, ...args, "--cwd", repo], { encoding: "utf8", env: { ...process.env, ...env } });
  oxagent(["init"]);
  return { repo, oxagent, g };
}

// A job record (0xagent new); give it its worktree and status with setup().
function newJob(t, title = "w") {
  const id = t.oxagent(["new", "--kind", "pi", "--title", title, "--goal", "g"]).stdout.trim();
  const path = join(t.repo, ".0xagent", "jobs", `${id}.json`);
  const wt = join(t.repo, ".0xagent", "worktrees", id);
  return { id, path, wt, read: () => JSON.parse(readFileSync(path, "utf8")) };
}

// A real linked worktree on 0xagent/<id> with one commit, the way 0xagent run makes it.
function setup(t, j, status, patch = {}) {
  t.g(["worktree", "add", "-q", "-b", `0xagent/${j.id}`, j.wt, "HEAD"]);
  writeFileSync(join(j.wt, "file.txt"), "x".repeat(4096));
  t.g(["add", "file.txt"], j.wt);
  t.g(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "work"], j.wt);
  const rec = JSON.parse(readFileSync(j.path, "utf8"));
  Object.assign(rec, { status, worktree: j.wt }, status === "running" ? { signoff: { round: 1, at: "2026-10-23T00:00:00Z" } } : {}, patch);
  writeFileSync(j.path, JSON.stringify(rec));
  return j;
}

const job = (t, status, extra = {}) => setup(t, newJob(t, extra.title), status, extra.patch);

const branchExists = (t, id) => spawnSync("git", ["show-ref", "--verify", "--quiet", `refs/heads/0xagent/${id}`], { cwd: t.repo }).status === 0;

test("removableWorktree: only a done, not kept job with a live worktree", () => {
  assert.equal(removableWorktree({ status: "done", worktree: "/x" }), true);
  for (const status of ["failed", "stopped", "running", "queued"]) assert.equal(removableWorktree({ status, worktree: "/x" }), false);
  assert.equal(removableWorktree({ status: "done", worktree: "/x", keep: true }), false);
  assert.equal(removableWorktree({ status: "done", worktree: "/x", worktreeRemoved: "t" }), false);
  assert.equal(removableWorktree({ status: "done", worktree: "" }), false);
  assert.equal(formatKb(2048), "2M");
});

test("done removes the worktree and keeps the branch", () => {
  const t = scratch();
  const j = job(t, "running");
  const r = t.oxagent(["done", j.id]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`cleanup: removed worktree ${j.wt} \\(.*branch 0xagent/${j.id} kept\\)`));
  assert.ok(!existsSync(j.wt));
  assert.ok(branchExists(t, j.id));
  assert.ok(j.read().worktreeRemoved);
  assert.equal(j.read().cleanup.worktree, j.wt);
  assert.match(t.oxagent(["status", j.id]).stdout, /worktree: .*\(removed .*; branch kept\)/);
});

test("done keeps a worktree with uncommitted changes", () => {
  const t = scratch();
  const j = job(t, "running");
  writeFileSync(join(j.wt, "wip.txt"), "unsaved");
  const r = t.oxagent(["done", j.id]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /cleanup: kept worktree .*1 uncommitted change/);
  assert.ok(existsSync(join(j.wt, "wip.txt")));
  assert.equal(j.read().worktreeRemoved, undefined);
});

test("a failed or stopped job keeps its worktree", () => {
  const t = scratch();
  const j = job(t, "running");
  const r = t.oxagent(["done", j.id, "--give-up", "cannot"]);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /worktree/);
  assert.ok(existsSync(j.wt));
  const s = job(t, "running", { title: "s" });
  t.oxagent(["stop", s.id]);
  assert.ok(existsSync(s.wt));
});

test("0xagent cleanup sweeps past done worktrees, dry-run first; running, failed, stopped and kept stay", () => {
  const t = scratch();
  const [done, kept, ...others] = ["d", "k", "running", "failed", "stopped"].map((title) => newJob(t, title));
  setup(t, done, "done");
  setup(t, kept, "done", { keep: true });
  for (const o of others) setup(t, o, o.id.replace(/^[0-9]+-/, ""));
  const dry = t.oxagent(["cleanup", "--dry-run"]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, new RegExp(`cleanup: would remove worktree ${done.wt} \\([0-9.]+[KMG], branch 0xagent/${done.id} kept\\)`));
  assert.match(dry.stdout, /cleanup: would free [0-9.]+[KMG] of done-job worktrees/);
  assert.ok(existsSync(done.wt));
  const r = t.oxagent(["cleanup"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /cleanup: removed worktree/);
  assert.ok(!existsSync(done.wt));
  assert.ok(branchExists(t, done.id));
  for (const o of [...others, kept]) assert.ok(existsSync(o.wt), o.wt);
  assert.match(t.oxagent(["cleanup"]).stdout, /nothing to close/);
});

test("0xagent new never removes another job's worktree; 0xagent cleanup does", () => {
  const t = scratch();
  const done = job(t, "done");
  const r = t.oxagent(["new", "--kind", "pi", "--title", "n", "--goal", "g"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout.trim(), /^[0-9]{17}-n$/);
  assert.doesNotMatch(r.stderr, /cleanup:/);
  assert.ok(existsSync(done.wt));
  assert.match(t.oxagent(["cleanup"]).stdout, /cleanup: removed worktree/);
  assert.ok(!existsSync(done.wt));
});

test("the orchestrator prompt says to commit the verifier's files before done", () => {
  const src = readFileSync(OXAGENT, "utf8");
  assert.match(src, /commit everything in the worktree on the job branch\$\{job\.playbook === "investigation" \? "" : `, including the checks file and feature map the verifier and 0xagent wrote/);
  assert.match(src, /COMMIT_BEFORE_DONE\(job\),/);
});
