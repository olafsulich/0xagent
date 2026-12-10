import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import test from "node:test";
import { makeJob, scratch } from "./fixtures/hygiene-fakes.mjs";

// All panes here are fake hc terminals; nothing real is ever killed.
const kills = (t) => t.hcCalls().filter((c) => c.method === "terminal.kill");
const order = (t) => t.hcCalls().map((c) => c.method).filter((m) => m === "terminal.kill" || m === "terminal.rm");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("stop closes the orchestrator pane with kill then rm, after the status is on disk", () => {
  const t = scratch();
  const j = makeJob(t, "running", { workers: [{ name: "w1", pane: "hp-w1", role: "builder" }] });
  t.setTerminals([j.pane, "hp-w1"]);
  const r = t.oxagent(["stop", j.id, "enough"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /cleanup: closed orchestrator pane /);
  assert.equal(j.read().status, "stopped");
  const orch = kills(t).find((c) => c.params.terminal === "t1");
  assert.ok(orch, "the orchestrator terminal was killed");
  assert.equal(orch.jobStatus[j.id], "stopped", "status was already written when kill ran");
  const methods = order(t);
  assert.ok(methods.indexOf("terminal.kill") < methods.lastIndexOf("terminal.rm"));
  assert.deepEqual(t.livePanes(), []);
  assert.equal(t.terminals().length, 0, "killed and removed");
  assert.equal(j.read().cleanup.orchestrator.pane, j.pane);
  assert.equal(j.read().cleanup.orchestrator.how, "closed");
  assert.deepEqual(t.herdrCalls(), [], "no herdr call on the hc backend");
});

test("done after approve closes the orchestrator pane once the job is done", () => {
  const t = scratch();
  const j = makeJob(t, "review", { workers: [{ name: "w1", pane: "hp-w1", role: "builder" }] });
  t.setTerminals([j.pane, "hp-w1"]);
  // The orchestrator pane has no agent here, so approve records the sign-off and says to run done itself.
  t.oxagent(["approve", j.id]);
  assert.equal(j.read().status, "review");
  assert.deepEqual(kills(t), [], "approve alone closes nothing");
  const r = t.oxagent(["done", j.id]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(j.read().status, "done");
  assert.ok(kills(t).length > 0 && kills(t).every((c) => c.jobStatus[j.id] === "done"), "every kill came after the done write");
  assert.deepEqual(t.livePanes(), []);
  assert.equal(j.read().cleanup.orchestrator.how, "closed");
});

test("a second stop or done, and a pane that is already gone, are not errors", () => {
  const t = scratch();
  const gone = makeJob(t, "running");
  t.setTerminals([]);
  const first = t.oxagent(["stop", gone.id]);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /orchestrator pane already gone/);
  assert.equal(gone.read().cleanup.orchestrator.how, "already gone");
  const again = t.oxagent(["stop", gone.id]);
  assert.equal(again.status, 0);
  assert.match(again.stdout, /already stopped/);
  assert.equal(t.oxagent(["done", gone.id]).status, 0);

  const j = makeJob(t, "running");
  t.setTerminals([j.pane]);
  assert.equal(t.oxagent(["done", j.id]).status, 0);
  const n = kills(t).length;
  const second = t.oxagent(["done", j.id]);
  assert.equal(second.status, 0);
  assert.match(second.stdout, /already done/);
  assert.equal(kills(t).length, n, "no second kill");
});

test("--keep leaves the orchestrator pane open, also on the job record", () => {
  const t = scratch();
  const j = makeJob(t, "running");
  t.setTerminals([j.pane]);
  const r = t.oxagent(["done", j.id, "--keep"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(kills(t), []);
  assert.deepEqual(t.livePanes(), [j.pane]);
  const k = makeJob(t, "running", { keep: true });
  t.setTerminals([j.pane, k.pane]);
  t.oxagent(["stop", k.id]);
  assert.deepEqual(kills(t), []);
});

test("--dry-run says it would close the pane and closes nothing", () => {
  const t = scratch();
  const j = makeJob(t, "running");
  t.setTerminals([j.pane]);
  const r = t.oxagent(["stop", j.id, "--dry-run"]);
  assert.match(r.stdout, new RegExp(`would close orchestrator pane ${j.pane}`));
  assert.deepEqual(kills(t), []);
  assert.equal(j.read().status, "running");
});

test("the worker pane of a running job is never closed by stop or done of another job, a refused done, or cleanup", () => {
  const t = scratch();
  const run = makeJob(t, "running", { signoff: undefined, workers: [{ name: "w1", pane: "hp-run-w1", role: "builder" }] });
  const other = makeJob(t, "running");
  t.setTerminals([run.pane, "hp-run-w1", other.pane]);
  const refused = t.oxagent(["done", run.id]);
  assert.equal(refused.status, 1, "no sign-off, so done is refused");
  t.oxagent(["stop", other.id]);
  t.oxagent(["cleanup"]);
  t.oxagent(["cleanup", "--include-unowned"]);
  t.oxagent(["cleanup", "--check"]);
  assert.deepEqual(t.livePanes().sort(), [run.pane, "hp-run-w1"].sort());
  assert.equal(run.read().status, "running");
});

test("from the job's own pane the close is deferred to a detached helper that runs after the command ends", async () => {
  const t = scratch();
  const j = makeJob(t, "running");
  t.setTerminals([j.pane]);
  const r = t.oxagent(["done", j.id], { OXAGENT_JOB: j.id, OXAGENT_NO_WATCH: "1" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /closing orchestrator pane .* when this command ends/);
  assert.equal(j.read().status, "done");
  for (let i = 0; i < 80 && t.livePanes().length; i++) await sleep(100);
  assert.deepEqual(t.livePanes(), [], "the helper closed the pane");
  assert.ok(kills(t).length > 0 && kills(t).every((c) => c.jobStatus[j.id] === "done"));
  writeFileSync(t.log, "");
});
