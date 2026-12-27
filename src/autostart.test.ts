import "./testkit.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig, validate, DEFAULTS } from "./config.ts";
import { cpuPressureSome60 } from "./resources.ts";
import { watchOnce } from "./runs.ts";
import type { Ctx } from "./runs.ts";
import type { Runtime } from "./runtime.ts";
import { autoStartTick } from "./autostart.ts";
import { getRun, listRuns, readEvents, setRunState } from "./store.ts";
import { LocalTasks, parseDepends } from "./tasks.ts";
import { scratchRepo } from "./testkit.ts";

const task = (title: string, status: string, depends?: string): string =>
  `# ${title}\n\nStatus: ${status}\n${depends === undefined ? "" : `Depends: ${depends}\n`}Created: 2026-12-01\nUpdated: 2026-12-01\n\n## What\n\nDo it.\n`;

function fakeRuntime() {
  const started: string[] = [];
  const rt: Runtime = {
    name: "t3",
    async reachable() { return { ok: true, why: "" }; },
    async openWorkspace() { return { projectId: "p1" }; },
    async start(o) { started.push(o.title); return { runtime: "t3", threadId: `t${started.length}`, projectId: o.projectId, link: null }; },
    async send() { return { delivered: true }; },
    async status() { return { state: "working" as const, link: null, backgroundAwaited: 0 }; },
    async events(_ids, cursor) { return { events: [], cursor }; },
    async stop() {},
    async archive() {},
  };
  return { rt, started };
}

function setup(files: Record<string, string>, project: Record<string, unknown> = {}) {
  const repo = scratchRepo({ ...files, "0xagent.json": JSON.stringify(project) });
  const f = fakeRuntime();
  const state = { mem: 9000, cpu: null as number | null };
  const ctx: Ctx = { main: repo, cfg: loadConfig(repo), runtime: f.rt, memMb: () => state.mem, cpuPct: () => state.cpu, procs: () => [] };
  const events = (type: string) => readEvents(repo).filter((e) => e.type === type);
  return { repo, f, ctx, state, events };
}

const done = (repo: string, ref: string): void => new LocalTasks(repo, "tasks").finish(ref, { status: "done", summary: "merged" });

test("Depends header: missing, '-', empty, one ref, several refs, bare ids", () => {
  assert.deepEqual(parseDepends(undefined), []);
  assert.deepEqual(parseDepends("-"), []);
  assert.deepEqual(parseDepends(""), []);
  assert.deepEqual(parseDepends("tasks/0009"), ["tasks/0009"]);
  assert.deepEqual(parseDepends("tasks/0009, tasks/0010"), ["tasks/0009", "tasks/0010"]);
  assert.deepEqual(parseDepends("0009 0010,0009"), ["0009", "0010"]);
  const { repo } = setup({ "tasks/0001-a.md": task("A", "ready"), "tasks/0002-b.md": task("B", "ready", "-"), "tasks/0003-c.md": task("C", "ready", "tasks/0001, 0002") });
  const src = new LocalTasks(repo, "tasks");
  assert.deepEqual(src.get("0001").depends, []);
  assert.deepEqual(src.get("0002").depends, []);
  assert.deepEqual(src.get("0003").depends, ["tasks/0001", "0002"]);
});

test("the CPU pressure reader: normal, high, and null for a missing, unreadable or unparsable file", () => {
  const dir = mkdtempSync(join(tmpdir(), "0xa-psi-"));
  const at = (name: string, text: string): string => { const f = join(dir, name); writeFileSync(f, text); return f; };
  assert.equal(cpuPressureSome60(at("normal", "some avg10=0.50 avg60=3.21 avg300=1.00 total=123\n")), 3.21);
  assert.equal(cpuPressureSome60(at("high", "some avg10=99.00 avg60=87.5 avg300=40.00 total=9\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n")), 87.5);
  assert.equal(cpuPressureSome60(at("full-only", "full avg10=1.00 avg60=5.00 avg300=1.00 total=1\n")), null);
  assert.equal(cpuPressureSome60(at("junk", "nothing here")), null);
  assert.equal(cpuPressureSome60(at("empty", "")), null);
  assert.equal(cpuPressureSome60(join(dir, "missing")), null);
  assert.equal(cpuPressureSome60(dir), null, "a directory is unreadable");
});

test("config: maxCpuPressureSome60 defaults to 70, 0 or null turn it off, out of range is refused; maxLiveTasks is a positive whole number", () => {
  const { repo } = setup({ "tasks/0001-a.md": task("A", "ready") });
  assert.equal(loadConfig(repo).project.maxCpuPressureSome60, 70);
  assert.equal(loadConfig(repo).project.maxLiveTasks, undefined);
  for (const bad of [-1, 101, "70", NaN]) assert.throws(() => validate({ ...DEFAULTS, maxCpuPressureSome60: bad as any }, "x"), /maxCpuPressureSome60/);
  for (const ok of [0, null, 50, 100]) validate({ ...DEFAULTS, maxCpuPressureSome60: ok }, "x");
  for (const bad of [0, 1.5, "2"]) assert.throws(() => validate({ ...DEFAULTS, maxLiveTasks: bad as any }, "x"), /maxLiveTasks/);
  validate({ ...DEFAULTS, maxLiveTasks: 2 }, "x");
});

test("the CPU gate leaves a queued run queued (never failed), tells once, and starts it on a later tick when pressure drops", async () => {
  const { repo, f, ctx, state, events } = setup({ "tasks/0001-a.md": task("A", "ready") });
  const { startTask } = await import("./start.ts");
  state.cpu = 95;
  const run = await startTask(ctx, "tasks/0001");
  assert.equal(run.state, "queued");
  const w = { cursor: null, reconciled: true };
  await watchOnce(ctx, w, 1);
  await watchOnce(ctx, w, 1);
  assert.equal(getRun(repo, run.id).state, "queued");
  assert.equal(f.started.length, 0);
  assert.equal(events("run.waiting-for-cpu").length, 1, "once per wait, not every tick");
  assert.deepEqual(events("run.waiting-for-cpu")[0].data, { some60: 95, max: 70 });
  state.cpu = 40;
  await watchOnce(ctx, w, 1);
  assert.equal(getRun(repo, run.id).state, "working");
  assert.equal(f.started.length, 1);
  assert.equal(listRuns(repo).filter((r) => r.state === "failed").length, 0);
});

test("the CPU gate is off for 0 or null and for an unknown reading", async () => {
  for (const [project, cpu] of [[{ maxCpuPressureSome60: 0 }, 99], [{ maxCpuPressureSome60: null }, 99], [{}, null]] as const) {
    const { ctx, state } = setup({ "tasks/0001-a.md": task("A", "ready") }, project);
    state.cpu = cpu;
    const { startTask } = await import("./start.ts");
    assert.equal((await startTask(ctx, "tasks/0001")).state, "working");
  }
});

test("auto-start: a ready task waits while a dependency is open, starts once all are done, and never twice", async () => {
  const { repo, f, ctx, events } = setup({
    "tasks/0001-a.md": task("A", "active"),
    "tasks/0002-b.md": task("B", "done"),
    "tasks/0003-c.md": task("C", "ready", "tasks/0001, 0002"),
  });
  assert.equal(await autoStartTick(ctx), 0);
  assert.equal(f.started.length, 0, "tasks/0001 is still open");
  assert.equal(events("task.autostarted").length, 0);
  done(repo, "tasks/0001");
  await autoStartTick(ctx);
  assert.equal(f.started.length, 1);
  const [ev] = events("task.autostarted");
  assert.equal(ev.taskRef, "tasks/0003");
  assert.deepEqual(ev.data, { depends: ["tasks/0001", "0002"] });
  const run = listRuns(repo).find((r) => r.taskRef === "tasks/0003")!;
  assert.deepEqual(run.stamp.startedBy, { kind: "event", name: "watcher" });
  assert.equal(new LocalTasks(repo, "tasks").get("0003").status, "active");
  await autoStartTick(ctx);
  await autoStartTick(ctx);
  assert.equal(f.started.length, 1, "not started again on later ticks");
  assert.equal(listRuns(repo).filter((r) => r.taskRef === "tasks/0003").length, 1);
});

test("auto-start: the watcher tick starts it; drafts, tasks without Depends and active tasks are left alone", async () => {
  const { repo, f, ctx } = setup({
    "tasks/0001-a.md": task("A", "done"),
    "tasks/0002-draft.md": task("D", "draft", "0001"),
    "tasks/0003-plain.md": task("P", "ready"),
    "tasks/0004-taken.md": task("T", "active", "0001"),
    "tasks/0005-go.md": task("G", "ready", "0001"),
  });
  await watchOnce(ctx, { cursor: null, reconciled: true }, 1);
  assert.deepEqual(listRuns(repo).map((r) => r.taskRef), ["tasks/0005"]);
  assert.equal(f.started.length, 1);
});

test("auto-start: CPU, memory and maxLiveTasks hold a ready task without failing it; it starts when they allow; each wait is told once", async () => {
  const { repo, f, ctx, state, events } = setup({ "tasks/0001-a.md": task("A", "done"), "tasks/0002-b.md": task("B", "ready", "0001") }, { maxLiveTasks: 1 });
  state.cpu = 90;
  assert.equal(await autoStartTick(ctx), 1);
  assert.equal(await autoStartTick(ctx), 1);
  assert.equal(events("run.waiting-for-cpu").length, 1);
  state.cpu = 10;
  state.mem = 100;
  assert.equal(await autoStartTick(ctx), 1);
  assert.equal(await autoStartTick(ctx), 1);
  assert.equal(events("task.autostart-waiting").filter((e) => e.data?.reason === "memory").length, 1);
  assert.equal(f.started.length, 0);
  state.mem = 9000;
  // A task with a live lead fills the limit of 1.
  const { startTask } = await import("./start.ts");
  writeFileSync(join(repo, "tasks/0003-x.md"), task("X", "ready"));
  const other = new LocalTasks(repo, "tasks");
  await startTask(ctx, other.list().find((t) => t.ref === "tasks/0003")!.ref);
  assert.equal(await autoStartTick(ctx), 1);
  assert.equal(events("task.autostart-waiting").filter((e) => e.data?.reason === "limit").length, 1);
  for (const r of listRuns(repo)) assert.notEqual(r.state, "failed");
  const x = listRuns(repo).find((r) => r.taskRef === "tasks/0003")!;
  const { setRunState } = await import("./store.ts");
  setRunState(repo, x.id, "done");
  assert.equal(await autoStartTick(ctx), 0);
  assert.equal(listRuns(repo).filter((r) => r.taskRef === "tasks/0002").length, 1, "started once the limit allowed");
  assert.equal(events("task.autostarted").length, 1);
});

test("auto-start: an unknown or failed prerequisite leaves the task waiting and is recorded once", async () => {
  const { repo, f, ctx, events } = setup({
    "tasks/0001-a.md": task("A", "blocked"),
    "tasks/0002-b.md": task("B", "ready", "tasks/0001"),
    "tasks/0003-c.md": task("C", "ready", "tasks/0099, gh:12"),
  });
  for (let i = 0; i < 3; i++) await autoStartTick(ctx);
  assert.equal(f.started.length, 0);
  assert.equal(events("task.dependency-failed").length, 1);
  assert.deepEqual(events("task.dependency-failed")[0].data, { dependency: "tasks/0001" });
  assert.equal(events("task.dependency-unknown").length, 2, "one per unknown ref");
  assert.equal(listRuns(repo).length, 0);
});

test("the CPU gate holds a task's lead but never a Worker of a running lead", async () => {
  const { repo, f, ctx, state, events } = setup({ "tasks/0001-a.md": task("A", "ready") });
  const { startTask } = await import("./start.ts");
  const { spawn } = await import("./runs.ts");
  const lead = await startTask(ctx, "tasks/0001");
  assert.equal(lead.state, "working");
  state.cpu = 95;
  const worker = await spawn(ctx, { template: "builder", handoff: "x", parentId: lead.id, claims: ["src/**"], startedBy: { kind: "run", name: lead.id } });
  assert.equal(worker.state, "working", "a Worker is not held by CPU pressure");
  assert.equal(events("run.waiting-for-cpu").length, 0);
  writeFileSync(join(repo, "tasks/0002-b.md"), task("B", "ready"));
  const other = await startTask(ctx, "tasks/0002");
  assert.equal(other.state, "queued", "a new lead is held");
  assert.equal(events("run.waiting-for-cpu").length, 1);
  assert.equal(f.started.length, 2);
});

test("a second CPU wait is told again once a tick found the pressure below the ceiling", async () => {
  const { ctx, state, events } = setup({ "tasks/0001-a.md": task("A", "ready") });
  const { startTask } = await import("./start.ts");
  const { tryStart } = await import("./runs.ts");
  state.cpu = 95;
  const run = await startTask(ctx, "tasks/0001");
  assert.equal(events("run.waiting-for-cpu").length, 1);
  state.cpu = 10;
  state.mem = 100; // below the ceiling, but memory still holds it
  assert.equal((await tryStart(ctx, getRun(ctx.main, run.id))).state, "queued");
  state.cpu = 95;
  state.mem = 9000;
  await tryStart(ctx, getRun(ctx.main, run.id));
  assert.equal(events("run.waiting-for-cpu").length, 2);
});

test("auto-start: a task whose file still reads ready after its start is never started a second time", async () => {
  const files = { "tasks/0001-a.md": task("A", "done"), "tasks/0002-b.md": task("B", "ready", "0001") };
  // Branch mode: the task moves on its own branch, so main's file keeps reading ready.
  const project = { tasks: { source: "files", dir: "tasks", writes: "branch" } };
  for (const forget of ["state", "runs"] as const) {
    const { repo, f, ctx } = setup(files, project);
    await autoStartTick(ctx);
    assert.equal(f.started.length, 1);
    assert.equal(new LocalTasks(repo, "tasks", { writes: "branch" }).get("0002").status, "ready", "main still reads ready");
    const [run] = listRuns(repo);
    setRunState(repo, run.id, "done"); // the lead ended: no live lead is left to stop a second start
    if (forget === "state") rmSync(join(repo, ".0xagent/autostart.json")); // only the run record remains
    else rmSync(join(repo, ".0xagent/runs", run.id), { recursive: true }); // only autostart.json remains
    await autoStartTick(ctx);
    await autoStartTick(ctx);
    assert.equal(f.started.length, 1, `not started again (kept: ${forget === "state" ? "run record" : "autostart.json"})`);
  }
});

test("watcher tick: a lead held by CPU at the head of the queue does not block a Worker queued behind it", async () => {
  const { repo, f, ctx, state } = setup({ "tasks/0001-a.md": task("A", "ready"), "tasks/0002-b.md": task("B", "ready") });
  const { startTask } = await import("./start.ts");
  const { spawn } = await import("./runs.ts");
  const lead = await startTask(ctx, "tasks/0001");
  state.mem = 100; // the Worker queues on memory
  const worker = await spawn(ctx, { template: "builder", handoff: "x", parentId: lead.id, claims: ["src/**"], startedBy: { kind: "run", name: lead.id } });
  assert.equal(worker.state, "queued");
  state.mem = 9000;
  state.cpu = 95;
  const head = await startTask(ctx, "tasks/0002"); // queued on CPU, created after the Worker
  assert.equal(head.state, "queued");
  // The lead ahead of the Worker in listRuns order: age it past the Worker.
  const { patchRun } = await import("./store.ts");
  patchRun(repo, head.id, () => ({ created: "2000-01-01T00:00:00.000Z" }));
  assert.deepEqual(listRuns(repo).filter((r) => r.state === "queued").map((r) => r.id), [head.id, worker.id]);
  await watchOnce(ctx, { cursor: null, reconciled: true }, 1);
  assert.equal(getRun(repo, worker.id).state, "working", "the Worker starts");
  assert.equal(getRun(repo, head.id).state, "queued", "the lead stays queued, not failed");
  assert.equal(f.started.length, 2);
  // Memory short still keeps the order: nothing behind a run waiting for memory starts.
  state.cpu = null;
  state.mem = 100;
  const w2 = await spawn(ctx, { template: "builder", handoff: "y", parentId: lead.id, claims: ["docs/**"], startedBy: { kind: "run", name: lead.id } });
  await watchOnce(ctx, { cursor: null, reconciled: true }, 1);
  assert.deepEqual([getRun(repo, head.id).state, getRun(repo, w2.id).state], ["queued", "queued"]);
});
