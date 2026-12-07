import assert from "node:assert/strict";
import { utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fakePaneProcess, makeJob, scratch } from "./fixtures/hygiene-fakes.mjs";

// hc keeps a worker "working" while a leftover background shell runs. The result file says it ended.
function fixture(ageMin) {
  const t = scratch();
  const result = join(t.base, "w1.json");
  writeFileSync(result, '{"ok":true,"result":"done"}');
  const when = (Date.now() - ageMin * 60000) / 1000;
  utimesSync(result, when, when);
  const j = makeJob(t, "running", { agent: "lead", workers: [{ name: "w1", pane: "hp-w1", role: "builder", result }] });
  t.setTerminals([{ pane: j.pane, agent: "lead", state: "idle" }, { pane: "hp-w1", agent: "w1", state: "working" }]);
  const sends = () => t.hcCalls().filter((c) => c.method === "terminal.send" && c.params.terminal === "t1");
  return { t, j, sends };
}

test("wakeTick sends one wake for a worker still 'working' whose result is older than the settle time", () => {
  const { t, j, sends } = fixture(10);
  const r = t.orka(["wake", j.id]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /wake w1: wake sent/);
  assert.equal(sends().length, 1);
  assert.equal(Object.keys(j.read().wakes || {}).length, 1);
  t.orka(["wake", j.id]);
  assert.equal(sends().length, 1, "one wake only");
});

test("wakeTick sends none when the result is younger than the settle time", () => {
  const { t, j, sends } = fixture(1);
  const r = t.orka(["wake", j.id]);
  assert.match(r.stdout, /wake w1: waiting: w1 is working/);
  assert.equal(sends().length, 0);
  assert.equal(j.read().wakes, undefined);
});

test("workersLive is false for the stale-working worker once it has been woken, true while the result is young", () => {
  const stale = fixture(10);
  assert.match(stale.t.orka(["wake", stale.j.id, "--live"]).stdout, /workers live: true/, "not woken yet");
  stale.t.orka(["wake", stale.j.id]);
  assert.match(stale.t.orka(["wake", stale.j.id, "--live"]).stdout, /workers live: false/);
  const young = fixture(1);
  assert.match(young.t.orka(["wake", young.j.id, "--live"]).stdout, /workers live: true/);
});

test("the pane cap treats a stale-working worker with a result as finished", () => {
  for (const [age, panes] of [[10, 1], [1, 2]]) {
    const { t, j } = fixture(age);
    fakePaneProcess(t.proc, 10, { job: j.id });
    fakePaneProcess(t.proc, 11, { job: j.id, worker: "w1" });
    assert.match(t.orka(["status"]).stdout, new RegExp(`live panes ${panes}\\b`), `result ${age} min old`);
  }
});

// The verifier's probe: a re-tasked worker (woken result, then a steer, status working) is really working.
test("a worker steered after its woken result stays live, counted and unwoken while it works", () => {
  const { t, j } = fixture(60);
  t.orka(["wake", j.id]);
  const job = j.read();
  assert.equal(Object.keys(job.wakes).length, 1);
  job.steers = [{ to: "w1", at: new Date(Date.now() - 5 * 60000).toISOString(), delivery: "sent", text: "next task" }];
  writeFileSync(j.path, JSON.stringify(job));
  const sent = () => t.hcCalls().filter((c) => c.method === "terminal.send" && c.params.terminal === "t1").length;
  const before = sent();
  assert.match(t.orka(["wake", j.id, "--live"]).stdout, /workers live: true/);
  t.orka(["wake", j.id]);
  assert.equal(sent(), before, "no extra wake");
  fakePaneProcess(t.proc, 10, { job: j.id });
  fakePaneProcess(t.proc, 11, { job: j.id, worker: "w1" });
  assert.match(t.orka(["status"]).stdout, /live panes 2\b/);
});
