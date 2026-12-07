import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { mayClosePane, proveUnowned } from "../lib/hygiene.mjs";
import { fakePaneProcess, makeJob, scratch } from "./fixtures/hygiene-fakes.mjs";

// Every pane here is a fake hc terminal; nothing real is ever killed. The class under test: a pane-closing
// path closes a pane whose job is still running. One test per path; each ends by asserting what was closed.
const killed = (t) => t.hcCalls().filter((c) => c.method === "terminal.kill").map((c) => c.params.terminal);
const removed = (t) => t.hcCalls().filter((c) => c.method === "terminal.rm").map((c) => c.params.terminal);
const hoursAgo = (h) => new Date(Date.now() - h * 3600 * 1000).toISOString();

// Repo A (the one that runs cleanup) and repo B with a running job whose lead pane is hp-b-lead, sitting
// in B's job worktree. B's hc is never used: its panes are listed by A's backend, as on a shared host.
function twoRepos({ tagged = false, bCwd } = {}) {
  const a = scratch();
  const ownA = makeJob(a, "running");
  const b = scratch();
  const runB = makeJob(b, "running", { pane: "hp-b-lead" });
  const wt = join(b.repo, ".orka", "worktrees", runB.id);
  mkdirSync(wt, { recursive: true });
  if (tagged) fakePaneProcess(a.proc, 900, { job: runB.id, cwd: wt });
  const cwd = bCwd === undefined ? wt : bCwd;
  return { a, b, ownA, runB, wt, panes: (extra = []) => [ownA.pane, { pane: "hp-b-lead", cwd }, ...extra] };
}

test("S2: --include-unowned in repo A never closes the UNTAGGED lead pane of repo B's running job (cwd in B's worktree)", () => {
  const { a, runB, ownA, panes } = twoRepos();
  a.setTerminals(panes(["stranger"]));
  const r = a.orka(["cleanup", "--include-unowned"]);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /closed unowned pane hp-b-lead/);
  assert.deepEqual(a.livePanes().sort(), [ownA.pane, "hp-b-lead"].sort(), "only the proven-unowned stranger closes");
  assert.deepEqual(killed(a), ["t3"]);
  assert.deepEqual(removed(a), ["t3"]);
  assert.equal(runB.read().status, "running");
});

test("S2 with the pane's cwd unknown: not closed, and reported as not attributable", () => {
  const { a, runB, ownA, panes } = twoRepos({ bCwd: null });
  a.setTerminals(panes());
  const check = a.orka(["cleanup", "--check"]);
  assert.match(check.stdout, /cannot be attributed[^\n]*\n {2}pane hp-b-lead \(its cwd is unknown\)/);
  const r = a.orka(["cleanup", "--include-unowned"]);
  assert.match(r.stdout, /kept pane hp-b-lead: not proven unowned \(its cwd is unknown\)/);
  assert.deepEqual(killed(a), []);
  assert.deepEqual(a.livePanes().sort(), [ownA.pane, "hp-b-lead"].sort());
  assert.equal(runB.read().status, "running");
});

test("S2, tagged variant: a tagged process of B's job in the pane's cwd keeps it too", () => {
  const { a, runB, panes } = twoRepos({ tagged: true });
  a.setTerminals(panes(["stranger"]));
  a.orka(["cleanup", "--include-unowned"]);
  assert.deepEqual(killed(a), ["t3"], "only the stranger");
  assert.equal(runB.read().status, "running");
});

test("an untagged pane in an orka repo that no record names, or named like an orka lead, is kept", () => {
  const { a, b, ownA, wt, panes } = twoRepos();
  mkdirSync(join(b.repo, "src"), { recursive: true });
  a.setTerminals([ownA.pane, { pane: "hp-in-b", cwd: join(b.repo, "src") }, { pane: "hp-in-wt", cwd: wt }, { pane: "hp-named", agent: "j20261206203315653-x" }, { pane: "hp-in-a", cwd: join(a.repo, "sub") }]);
  const r = a.orka(["cleanup", "--include-unowned"]);
  assert.deepEqual(killed(a), []);
  assert.match(r.stdout, /kept pane hp-in-b: .*inside orka state of /);
  assert.match(r.stdout, /kept pane hp-named: .*name j20261206203315653-x is orka's/);
  assert.equal(a.livePanes().length, 5);
});

test("an untagged pane outside every orka repo with no record match is listed under not orka's, closed only with the flag", () => {
  const a = scratch();
  const own = makeJob(a, "running");
  mkdirSync(join(a.base, "elsewhere"), { recursive: true });
  a.setTerminals([own.pane, "stranger"]);
  const check = a.orka(["cleanup", "--check"]);
  assert.equal(check.status, 0);
  assert.match(check.stdout, /not orka's[^\n]*\n {2}pane stranger/);
  assert.doesNotMatch(check.stdout, /cannot be attributed/);
  a.orka(["cleanup"]);
  assert.deepEqual(killed(a), [], "plain cleanup leaves it");
  a.orka(["cleanup", "--include-unowned"]);
  assert.deepEqual(a.livePanes(), [own.pane]);
});

test("unreadable /proc or a tagged process with an unknown cwd: nothing is proven unowned", () => {
  const a = scratch();
  const own = makeJob(a, "running");
  fakePaneProcess(a.proc, 950, { job: own.id }); // tagged, no cwd link: where it runs is unknown
  a.setTerminals([own.pane, "stranger"]);
  const r = a.orka(["cleanup", "--include-unowned"]);
  assert.match(r.stdout, /kept pane stranger: not proven unowned \(the process table cannot be read\)/);
  assert.deepEqual(killed(a), []);
});

test("hygiene.proveUnowned and mayClosePane: pure rules", () => {
  const jobs = [{ id: "r", status: "running", pane: "p1", agent: "lead", workers: [{ name: "w", pane: "p2" }] }, { id: "d", status: "done", pane: "p3" }];
  const none = () => null;
  const listed = [{ pane_id: "p2", cwd: "/x" }, { pane_id: "q1", cwd: "/out" }, { pane_id: "q2" }, { pane_id: "q3", cwd: "/in", name: "w" }, { pane_id: "q4", cwd: "/in" }, { pane_id: "q5", cwd: "/out", terminal_id: "p1" }];
  const got = proveUnowned(listed, { jobs, orkaRootOf: (c) => (c === "/in" ? "/repo" : none()), taggedCwds: [] });
  assert.deepEqual(got.unowned.map((p) => p.pane), ["q1"]);
  assert.deepEqual(got.kept.map((p) => p.pane).sort(), ["q2", "q3", "q4"]);
  assert.deepEqual(proveUnowned(listed, { jobs, orkaRootOf: none, taggedCwds: null }).unowned, [], "no /proc, no proof");
  assert.deepEqual(proveUnowned(listed, { jobs, orkaRootOf: () => undefined, taggedCwds: [] }).unowned, []);
  assert.equal(mayClosePane("p1", { job: jobs[1], jobs }).ok, false, "a running job names it");
  assert.equal(mayClosePane("p3", { job: jobs[1], jobs }).ok, true);
  for (const status of ["running", "review", "awaiting-direction", "queued", "needs-input", undefined]) assert.equal(mayClosePane("p3", { job: { id: "d", status }, jobs }).ok, false, String(status));
  for (const status of ["done", "stopped", "failed"]) assert.equal(mayClosePane("p3", { job: { id: "d", status }, jobs }).ok, true, status);
});

// closeFinishedPanes (plain cleanup, finished-job path)
test("path closeFinishedPanes: a done job's pane that a running job also names is not closed, tagged or not; the done job's own panes still close", () => {
  for (const tagged of [false, true]) {
    const t = scratch();
    const run = makeJob(t, "running", { workers: [{ name: "w1", pane: "hp-shared", role: "builder" }] });
    const done = makeJob(t, "done", { workers: [{ name: "w1", pane: "hp-shared", role: "builder" }, { name: "w2", pane: "hp-done-w2", role: "builder" }] });
    if (tagged) fakePaneProcess(t.proc, 960, { job: run.id, worker: "w1", cwd: t.repo });
    t.setTerminals([run.pane, "hp-shared", done.pane, "hp-done-w2"]);
    const r = t.orka(["cleanup"]);
    assert.match(r.stdout, /refused to close pane hp-shared: job .* \(running\) names it/);
    assert.deepEqual(t.livePanes().sort(), [run.pane, "hp-shared"].sort(), `tagged=${tagged}`);
    assert.equal(run.read().status, "running");
  }
});

// releaseJob (worker and old-orchestrator panes on done/stop) and closeOrchestratorPane/finishOrchestratorClose
test("path releaseJob + orchestrator close: stop of one job never closes a pane another running job names", () => {
  for (const tagged of [false, true]) {
    const t = scratch();
    const run = makeJob(t, "running", { workers: [{ name: "w1", pane: "hp-run-w1", role: "builder" }] });
    const victim = makeJob(t, "running", { pane: run.pane, workers: [{ name: "x", pane: "hp-run-w1", role: "builder" }, { name: "y", pane: "hp-victim-y", role: "builder" }] });
    if (tagged) fakePaneProcess(t.proc, 961, { job: run.id, worker: "w1", cwd: t.repo });
    t.setTerminals([run.pane, "hp-run-w1", "hp-victim-y"]);
    const r = t.orka(["stop", victim.id]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(t.livePanes().sort(), [run.pane, "hp-run-w1"].sort(), `tagged=${tagged}: only the victim's own worker closes`);
    assert.match(r.stdout, /refused to close pane hp-run-w1/);
    assert.match(r.stdout, new RegExp(`refused to close pane ${run.pane}`));
    assert.equal(run.read().status, "running");
  }
});

test("path releaseJob --dry-run: lists no pane a running job names", () => {
  const t = scratch();
  const run = makeJob(t, "running", { workers: [{ name: "w1", pane: "hp-run-w1", role: "builder" }] });
  const victim = makeJob(t, "running", { workers: [{ name: "x", pane: "hp-run-w1", role: "builder" }] });
  t.setTerminals([run.pane, "hp-run-w1"]);
  const r = t.orka(["stop", victim.id, "--dry-run"]);
  assert.doesNotMatch(r.stdout, /would close worker pane hp-run-w1/);
  assert.deepEqual(killed(t), []);
});

// the detached orka _closepane helper
test("path _closepane: a running job's pane is never closed, a done job's is, one a running job names is not", () => {
  const t = scratch();
  const run = makeJob(t, "running");
  const done = makeJob(t, "done", { pane: "hp-done" });
  const stolen = makeJob(t, "stopped", { pane: run.pane });
  t.setTerminals([run.pane, "hp-done"]);
  t.orka(["_closepane", run.id, "--pane", run.pane, "--delay-ms", "0"]);
  t.orka(["_closepane", stolen.id, "--pane", run.pane, "--delay-ms", "0"]);
  assert.deepEqual(killed(t), [], "neither close went through");
  assert.equal(stolen.read().cleanup?.orchestrator?.how, "not closed");
  t.orka(["_closepane", done.id, "--pane", "hp-done", "--delay-ms", "0"]);
  assert.deepEqual(t.livePanes(), [run.pane]);
});

// sweep: workspace close
test("path sweep workspace close: a stale done job's workspace is not closed while a running job shares it or has a pane in it", () => {
  const t = scratch();
  const old = makeJob(t, "done", { workspace: "w-shared", finished: hoursAgo(30), pane: "hp-old" });
  const run = makeJob(t, "running", { workspace: "w-shared" });
  const old2 = makeJob(t, "stopped", { workspace: "w-other", finished: hoursAgo(30), pane: "hp-old2" });
  const run2 = makeJob(t, "running", { workspace: "w-run2", workers: [{ name: "w", pane: "hp-in-w-other", role: "builder" }] });
  t.setTerminals([{ pane: run.pane, ws: "w-shared" }, { pane: "hp-in-w-other", ws: "w-other" }, { pane: run2.pane, ws: "w-run2" }]);
  const dry = t.orka(["cleanup", "--dry-run"]);
  assert.doesNotMatch(dry.stdout, /would close workspace/);
  const r = t.orka(["cleanup"]);
  assert.match(r.stdout, /refused to close workspace w-shared: job .* \(running\) uses it too/);
  assert.match(r.stdout, /refused to close workspace w-other: its pane hp-in-w-other: job .* \(running\) names it/);
  assert.deepEqual(t.livePanes().sort(), [run.pane, "hp-in-w-other", run2.pane].sort());
  assert.equal(old.read().workspaceClosed, undefined);
  assert.equal(old2.read().workspaceClosed, undefined);
});

// sweep: leftover process kill
test("path sweep leftover kill: tagged processes of a running job are never listed or killed, even if its record says the workspace closed", () => {
  const t = scratch();
  const run = makeJob(t, "running", { workspaceClosed: hoursAgo(5), workspace: "w-1" });
  writeFileSync(join(t.base, "x"), "");
  fakePaneProcess(t.proc, 970, { job: run.id, worker: "w1" });
  writeFileSync(join(t.proc, "970", "cmdline"), "node\0server.mjs\0");
  t.setTerminals([run.pane]);
  const dry = t.orka(["cleanup", "--dry-run"]);
  assert.doesNotMatch(dry.stdout, /leftover pid 970/);
  const r = t.orka(["cleanup"]);
  assert.doesNotMatch(r.stdout, /leftover pid 970/);
  assert.deepEqual(t.livePanes(), [run.pane]);
});
