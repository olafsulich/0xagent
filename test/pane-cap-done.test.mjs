import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { oxagentPaneCount } from "../lib/guard.mjs";
import { paneIsDone, recordedLivePanes, workerFinished } from "../lib/hygiene.mjs";
import { fakePaneProcess, makeJob, scratch } from "./fixtures/hygiene-fakes.mjs";

const LIVE = new Set(["running", "awaiting-direction", "review"]);
const jobs = new Map([
  ["run", { id: "run", status: "running", workers: [{ name: "busy" }, { name: "fin" }, { name: "shut", closed: "x" }, { name: "old", retired: true }] }],
  ["rev", { id: "rev", status: "review", workers: [] }],
  ["dn", { id: "dn", status: "done", workers: [{ name: "w1" }] }],
  ["st", { id: "st", status: "stopped" }],
  ["fl", { id: "fl", status: "failed" }],
]);
const state = (job, w) => ({ busy: { resultExists: false, agentStatus: "working" }, fin: { resultExists: true, agentStatus: "idle" } })[w.name] || {};
const done = (job, worker = null) => paneIsDone({ job, worker }, { jobs, live: LIVE, workerState: state });

test("a pane is done when its job is done, stopped or failed; review and running are live", () => {
  for (const id of ["dn", "st", "fl"]) assert.equal(done(id), true, id);
  assert.equal(done("dn", "w1"), true);
  assert.equal(done("rev"), false);
  assert.equal(done("run"), false, "the orchestrator of a running job counts");
  assert.equal(done("nobody"), false, "a job this repo does not know counts");
});

test("a finished worker's pane is done, a working or result-less one is not", () => {
  assert.equal(done("run", "busy"), false, "working, no result");
  assert.equal(done("run", "fin"), true, "result written and idle");
  assert.equal(done("run", "shut"), true, "closed");
  assert.equal(done("run", "old"), true, "retired");
  assert.equal(done("run", "unrecorded"), false);
  assert.equal(workerFinished({ name: "x" }, { resultExists: true, agentStatus: "working" }), false);
  assert.equal(workerFinished({ name: "x" }, { resultExists: true, agentStatus: "blocked" }), false);
  assert.equal(workerFinished({ name: "x" }, { resultExists: false, agentStatus: "idle" }), false);
  assert.equal(workerFinished(undefined, { resultExists: true }), false);
});

test("the pane count drops finished workers and the panes of a done job, and keeps a working worker", () => {
  const proc = scratch().proc;
  fakePaneProcess(proc, 10, { job: "run" });
  fakePaneProcess(proc, 11, { job: "run", worker: "busy" });
  fakePaneProcess(proc, 12, { job: "run", worker: "fin" });
  fakePaneProcess(proc, 13, { job: "dn" });
  fakePaneProcess(proc, 14, { job: "dn", worker: "w1" });
  fakePaneProcess(proc, 15, { job: "elsewhere" });
  assert.equal(oxagentPaneCount(proc), 6, "without isDone every pane counts");
  const counted = oxagentPaneCount(proc, { isDone: (p) => paneIsDone(p, { jobs, live: LIVE, workerState: state }) });
  assert.equal(counted, 3, "run orchestrator, working worker, unknown job");
});

test("the fallback without /proc applies the same rule to the job records", () => {
  const records = [
    { id: "a", status: "running", pane: "p0", workers: [{ name: "busy", pane: "p1" }, { name: "fin", pane: "p2" }, { name: "shut", pane: "p3", closed: "x" }, { name: "lead-twin", pane: "p0" }] },
    { id: "b", status: "done", pane: "p9", workers: [{ name: "w", pane: "p8" }] },
  ];
  assert.equal(recordedLivePanes(records, { live: LIVE, workerState: state }), 2, "orchestrator and the working worker");
});

test("0xagent status counts live panes without finished workers or done jobs", () => {
  const t = scratch();
  const run = makeJob(t, "running", { workers: [{ name: "busy", pane: "p1", role: "builder" }, { name: "fin", pane: "p2", role: "builder", result: join(t.base, "fin.json") }] });
  const dn = makeJob(t, "done");
  writeFileSync(join(t.base, "fin.json"), '{"ok":true}');
  mkdirSync(join(t.base, "proc"), { recursive: true });
  fakePaneProcess(t.proc, 10, { job: run.id });
  fakePaneProcess(t.proc, 11, { job: run.id, worker: "busy" });
  fakePaneProcess(t.proc, 12, { job: run.id, worker: "fin" });
  fakePaneProcess(t.proc, 13, { job: dn.id });
  const r = t.oxagent(["status"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /live panes 2\b/);
});
