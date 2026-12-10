import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { classify, idleMinutes, reportLines } from "../lib/hygiene.mjs";
import { fakePaneProcess, makeJob, scratch } from "./fixtures/hygiene-fakes.mjs";

const kills = (t) => t.hcCalls().filter((c) => c.method === "terminal.kill").map((c) => c.params.terminal);
const hoursAgo = (h) => new Date(Date.now() - h * 3600 * 1000).toISOString();

// One of each category, all on fake hc terminals and a fake /proc.
function fixture() {
  const t = scratch();
  const result = join(t.base, "w1.json");
  writeFileSync(result, '{"ok":true,"result":"x"}');
  const running = makeJob(t, "running", { updated: hoursAgo(3), workers: [{ name: "w1", pane: "hp-run-w1", role: "builder", result }] });
  const doneJob = makeJob(t, "done", { workers: [{ name: "w1", pane: "hp-done-w1", role: "builder" }] });
  const wt = join(t.base, "wt");
  mkdirSync(wt);
  const left = makeJob(t, "done", { pane: undefined, workers: [], worktree: wt });
  execFileSync("git", ["branch", left.read().branch || `0xagent/${left.id}`], { cwd: t.repo });
  mkdirSync(join(t.base, "ghost-cwd"));
  fakePaneProcess(t.proc, 700, { job: "ghost-job", cwd: join(t.base, "ghost-cwd") });
  t.setTerminals([running.pane, "hp-run-w1", doneJob.pane, "hp-done-w1", "stranger"]);
  return { t, running, doneJob, left };
}

test("cleanup --check exits 1 and lists every category, each once, and never the running job's worker", () => {
  const { t, running, doneJob, left } = fixture();
  const r = t.oxagent(["cleanup", "--check"]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /panes of finished jobs \(2\)/);
  assert.match(r.stdout, new RegExp(`${doneJob.id} \\[done\\] orchestrator lead pane ${doneJob.pane}`));
  assert.match(r.stdout, /worker w1 pane hp-done-w1/);
  assert.match(r.stdout, /0xagent-tagged panes not tied to any known job \(1\):\n {2}pid 700 job ghost-job/);
  assert.match(r.stdout, new RegExp(`orchestrators idle over 30 min with an unread worker result \\(1\\):\\n {2}${running.id} pane ${running.pane} idle 1[78]\\d min, result of w1 not woken`));
  assert.match(r.stdout, new RegExp(`worktrees and merged branches of finished jobs \\(1\\):\\n {2}${left.id} \\[done\\] worktree .*branch 0xagent/${left.id}.* \\(merged\\)`));
  assert.match(r.stdout, /not 0xagent's \(owned by another tool[^)]*\) \(1\):\n {2}pane stranger/);
  assert.doesNotMatch(r.stdout, /hp-run-w1/, "a running job's worker pane is never listed");
  assert.deepEqual(kills(t), [], "--check closes nothing");
  assert.equal(t.livePanes().length, 5);
});

test("cleanup --check exits 0 on a clean fixture", () => {
  const t = scratch();
  const result = join(t.base, "w1.json");
  writeFileSync(result, '{"ok":true}');
  const running = makeJob(t, "running", { updated: new Date().toISOString(), workers: [{ name: "w1", pane: "hp-w1", role: "builder", result }] });
  t.setTerminals([running.pane, "hp-w1"]);
  const r = t.oxagent(["cleanup", "--check"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /hygiene: clean/);
});

test("an idle orchestrator needs an unread result: woken results and fresh activity are not reported", () => {
  const t = scratch();
  const result = join(t.base, "w1.json");
  writeFileSync(result, '{"ok":true}');
  const running = makeJob(t, "running", { updated: hoursAgo(5), workers: [{ name: "w1", pane: "hp-w1", role: "builder", result }] });
  t.setTerminals([running.pane, "hp-w1"]);
  assert.equal(t.oxagent(["cleanup", "--check"]).status, 1);
  assert.equal(t.oxagent(["cleanup", "--check", "--idle-minutes", "600"]).status, 0, "idle under the flag");
  const cfgPath = join(t.repo, ".0xagent", "config.json");
  let cfg = {};
  try { cfg = JSON.parse(readFileSync(cfgPath, "utf8")); } catch {}
  writeFileSync(cfgPath, JSON.stringify({ ...cfg, hygiene: { idleMinutes: 600 } }));
  assert.equal(t.oxagent(["cleanup", "--check"]).status, 0, "idle under the config key");
  writeFileSync(cfgPath, JSON.stringify(cfg));
  const job = running.read();
  const stat = JSON.parse(execFileSync("node", ["-e", `const s=require("fs").statSync(${JSON.stringify(result)});console.log(JSON.stringify({m:Math.round(s.mtimeMs),z:s.size}))`], { encoding: "utf8" }));
  job.wakes = { [`w1|${stat.m}|${stat.z}`]: { worker: "w1", at: hoursAgo(4) } };
  writeFileSync(running.path, JSON.stringify(job));
  assert.equal(t.oxagent(["cleanup", "--check"]).status, 0, "the orchestrator was woken for that result");
  assert.equal(t.oxagent(["cleanup", "--check", "--idle-minutes", "x"]).status, 1);
});

test("an unattributed pane is listed under not 0xagent's and not closed, even by plain cleanup", () => {
  const t = scratch();
  const j = makeJob(t, "running");
  t.setTerminals([j.pane, "stranger"]);
  const check = t.oxagent(["cleanup", "--check"]);
  assert.equal(check.status, 0, "an unowned pane alone is not stale 0xagent state");
  assert.match(check.stdout, /not 0xagent's[^\n]*\n {2}pane stranger/);
  const plain = t.oxagent(["cleanup"]);
  assert.equal(plain.status, 0, plain.stderr);
  assert.deepEqual(t.livePanes().sort(), [j.pane, "stranger"].sort());
  const dry = t.oxagent(["cleanup", "--include-unowned", "--dry-run"]);
  assert.match(dry.stdout, /would close unowned pane stranger/);
  assert.equal(t.livePanes().length, 2);
  t.oxagent(["cleanup", "--include-unowned"]);
  assert.deepEqual(t.livePanes(), [j.pane], "only the explicit flag closes it, and a running job's pane stays");
});

test("plain cleanup closes a done job's leftover panes, orchestrator included, and leaves running jobs alone", () => {
  const { t, running, doneJob } = fixture();
  const r = t.oxagent(["cleanup"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`cleanup: closed orchestrator pane ${doneJob.pane} \\(lead, ${doneJob.id} done\\)`));
  assert.match(r.stdout, /cleanup: closed worker pane hp-done-w1/);
  assert.deepEqual(t.livePanes().sort(), [running.pane, "hp-run-w1", "stranger"].sort());
  assert.equal(doneJob.read().cleanup.orchestrator.pane, doneJob.pane);
  assert.equal(doneJob.read().workers[0].closed.length > 0, true);
  const again = t.oxagent(["cleanup"]);
  assert.doesNotMatch(again.stdout, /closed (orchestrator|worker) pane/);
  assert.equal(running.read().status, "running");
});

test("plain cleanup --dry-run lists the panes it would close and closes none", () => {
  const { t, doneJob } = fixture();
  const r = t.oxagent(["cleanup", "--dry-run"]);
  assert.match(r.stdout, new RegExp(`would close orchestrator pane ${doneJob.pane}`));
  assert.deepEqual(kills(t), []);
});

test("--keep jobs are not reported or closed", () => {
  const t = scratch();
  const kept = makeJob(t, "done", { keep: true });
  t.setTerminals([kept.pane]);
  assert.equal(t.oxagent(["cleanup", "--check"]).status, 0);
  t.oxagent(["cleanup"]);
  assert.deepEqual(t.livePanes(), [kept.pane]);
});

test("help text shows the flag", () => {
  const t = scratch();
  const r = t.oxagent(["cleanup", "--check", "--help"]);
  assert.match(r.stdout, /0xagent cleanup --check \[--idle-minutes <30>\]/);
  assert.match(r.stdout, /\[--include-unowned\]/);
});

test("classify: pure categories, with unknown pane lists never failing the check", () => {
  const jobs = [
    { id: "d", status: "failed", pane: "p1", agent: "lead", workers: [{ name: "v", role: "verifier", pane: "p2" }, { name: "w", pane: "p3", closed: "x" }] },
    { id: "r", status: "running", pane: "p4", workers: [{ name: "w", pane: "p5" }] },
  ];
  const base = { jobs, now: 10_000_000, idleMs: 60_000, lastActivity: () => 1, unwoken: () => [], worktreeExists: () => false, mergedBranch: () => null, tagged: null, listed: null };
  const r = classify({ ...base, livePanes: null });
  assert.deepEqual(r.finished.map((p) => [p.pane, p.role]), [["p1", "orchestrator"], ["p2", "verifier"]]);
  assert.equal(r.finished.some((p) => p.pane === "p5"), false);
  assert.deepEqual(classify({ ...base, livePanes: new Set(["p2"]) }).finished.map((p) => p.pane), ["p2"]);
  assert.equal(classify({ ...base, livePanes: new Set(), jobs: [jobs[1]] }).found, 0);
  const idle = classify({ ...base, livePanes: new Set(), unwoken: () => ["w"] });
  assert.equal(idle.idle[0].job, "r");
  assert.equal(classify({ ...base, livePanes: new Set(), unwoken: () => ["w"], lastActivity: () => 9_990_000 }).idle.length, 0);
  assert.equal(idleMinutes({ hygiene: { idleMinutes: 5 } }), 5);
  assert.equal(idleMinutes({ hygiene: { idleMinutes: 5 } }, "9"), 9);
  assert.equal(idleMinutes({}, undefined), 30);
  assert.equal(idleMinutes({ hygiene: { idleMinutes: "no" } }), 30);
  assert.match(reportLines(r).join("\n"), /panes of finished jobs \(2\)/);
});

test("a running job of a second repo is never stale here; a tagged pane with no record anywhere still is", () => {
  const t = scratch();
  const other = join(t.base, "other");
  mkdirSync(join(other, ".0xagent", "jobs"), { recursive: true });
  mkdirSync(join(other, ".0xagent", "worktrees", "remote-job"), { recursive: true });
  writeFileSync(join(other, ".0xagent", "jobs", "remote-job.json"), JSON.stringify({ id: "remote-job", status: "running" }));
  fakePaneProcess(t.proc, 800, { job: "remote-job", cwd: join(other, ".0xagent", "worktrees", "remote-job") });
  let r = t.oxagent(["cleanup", "--check"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /remote-job/);
  assert.match(r.stdout, /hygiene: clean/);
  mkdirSync(join(t.base, "nowhere"));
  fakePaneProcess(t.proc, 801, { job: "lost-job", cwd: join(t.base, "nowhere") });
  r = t.oxagent(["cleanup", "--check"]);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /not tied to any known job \(1\):\n {2}pid 801 job lost-job/);
  assert.deepEqual(kills(t), []);
});

// verifier-4 probe: repo A runs --include-unowned while repo B has a running job with a lead pane.
test("--include-unowned never closes a pane of another repo's running job, found by its tagged process", () => {
  const a = scratch();
  const ownA = makeJob(a, "running");
  const b = scratch();
  const runB = makeJob(b, "running", { pane: "hp-b-lead" });
  fakePaneProcess(a.proc, 900, { job: runB.id, cwd: b.repo });
  a.setTerminals([ownA.pane, "hp-b-lead", "stranger"]);
  const check = a.oxagent(["cleanup", "--check"]);
  assert.match(check.stdout, /not 0xagent's[^\n]*\n {2}pane stranger \(idle\)/);
  assert.doesNotMatch(check.stdout, /hp-b-lead/);
  const r = a.oxagent(["cleanup", "--include-unowned"]);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /hp-b-lead/);
  assert.deepEqual(a.livePanes().sort(), [ownA.pane, "hp-b-lead"].sort(), "only the untagged pane without a record closes");
  assert.equal(runB.read().status, "running");
  assert.equal(a.hcCalls().filter((c) => /^terminal\.(kill|rm)$/.test(c.method) && c.params.terminal === "t2").length, 0);
});

test("a tagged pane with no record anywhere is reported, and no unowned pane is closed while one exists", () => {
  const t = scratch();
  const j = makeJob(t, "running");
  mkdirSync(join(t.base, "nowhere"));
  fakePaneProcess(t.proc, 901, { job: "lost-job", cwd: join(t.base, "nowhere") });
  t.setTerminals([j.pane, "stranger"]);
  assert.match(t.oxagent(["cleanup", "--check"]).stdout, /not tied to any known job \(1\):\n {2}pid 901 job lost-job/);
  const r = t.oxagent(["cleanup", "--include-unowned"]);
  assert.match(r.stdout, /1 tagged pane\(s\) have no job record anywhere/);
  assert.deepEqual(kills(t), []);
  assert.equal(t.livePanes().length, 2);
});

test("a done job of another repo: its panes are listed under finished jobs, not not-0xagent's, and plain cleanup closes them", () => {
  const a = scratch();
  makeJob(a, "running");
  const b = scratch();
  const doneB = makeJob(b, "done", { pane: "hp-b-done" });
  fakePaneProcess(a.proc, 902, { job: doneB.id, cwd: b.repo });
  a.setTerminals(["hp-b-done"]);
  const check = a.oxagent(["cleanup", "--check"]);
  assert.equal(check.status, 1);
  assert.match(check.stdout, new RegExp(`panes of finished jobs \\(1\\):\\n {2}${doneB.id} \\[done\\] orchestrator`));
  assert.doesNotMatch(check.stdout, /not 0xagent's/);
  assert.match(a.oxagent(["cleanup"]).stdout, /closed orchestrator pane hp-b-done/);
  assert.deepEqual(a.livePanes(), []);
  assert.equal(doneB.read().cleanup.orchestrator.pane, "hp-b-done");
});
