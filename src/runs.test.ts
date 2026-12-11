import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { scratchRepo, TASK } from "./testkit.ts";
import { loadConfig, userConfigDir } from "./config.ts";
import { handle } from "./hook.ts";
import { claimed, claimsOverlap, finish, globToRegExp, spawn, stop, sweep, watchOnce } from "./runs.ts";
import type { Ctx } from "./runs.ts";
import type { Handle, Runtime, SessionEvent } from "./runtime.ts";
import { getRun, listRuns, readEvents, saveAsk } from "./store.ts";
import { openWorkspace } from "./workspace.ts";
import { main as cli, useRuntime } from "./cli.ts";

function fakeRuntime() {
  const sent: { threadId: string; text: string; delivery: string }[] = [];
  const started: { title: string; provider: string; model: string; prompt: string }[] = [];
  const archived: string[] = [];
  const states: Record<string, string> = {};
  let pending: SessionEvent[] = [];
  let n = 0;
  const rt: Runtime = {
    name: "t3",
    async reachable() { return { ok: true, why: "" }; },
    async openWorkspace() { return { projectId: "p1" }; },
    async start(o) { started.push(o); const threadId = `t${++n}`; states[threadId] = "working"; return { runtime: "t3", threadId, projectId: o.projectId, link: `t3://${threadId}` }; },
    async send(h, text, delivery) { sent.push({ threadId: h.threadId, text, delivery }); return { delivered: true }; },
    async status(h: Handle) { return { state: (states[h.threadId] ?? "working") as any, link: null }; },
    async events(ids, cursor) { const out = pending.filter((e) => ids.includes(e.threadId)); pending = []; return { events: out, cursor }; },
    async stop(h) { states[h.threadId] = "stopped"; },
    async archive(h) { archived.push(h.threadId); },
  };
  const settle = (threadId: string, outcome = "completed"): void => { states[threadId] = "settled"; pending.push({ name: "settled", threadId, outcome, at: "" }); };
  return { rt, sent, started, archived, states, settle };
}

async function setup(memMb = 8000) {
  const repo = scratchRepo({ "tasks/0001-quiz.md": TASK, "src/quiz/a.ts": "", "src/other/b.ts": "" });
  const f = fakeRuntime();
  const ctx: Ctx = { main: repo, cfg: loadConfig(repo), runtime: f.rt, memMb: () => memMb, procs: () => [] };
  const ws = await openWorkspace(repo, "tasks/0001", "quiz", f.rt);
  const lead = await spawn(ctx, { template: "lead", handoff: "do the task", taskRef: "tasks/0001", workspace: ws.key, startedBy: { kind: "cli", name: "test" } });
  return { repo, f, ctx, ws, lead };
}

test("globs and claim overlap", () => {
  assert.ok(globToRegExp("src/quiz/**").test("src/quiz/a/b.ts"));
  assert.ok(!globToRegExp("src/*.ts").test("src/a/b.ts"));
  assert.ok(globToRegExp("**/auth/**").test("apps/api/src/auth/x.ts"));
  assert.ok(globToRegExp("**/auth/**").test("auth/x.ts"));
  assert.ok(!globToRegExp("**/auth/**").test("apps/oauth/x.ts"));
  assert.ok(globToRegExp("src/**/*.test.ts").test("src/a.test.ts"));
  assert.ok(claimed(["src/quiz/"], "src/quiz/x.ts"));
  assert.ok(claimsOverlap("src/**", "src/quiz/**"));
  assert.ok(!claimsOverlap("src/quiz/**", "src/other/**"));
});

test("spawn starts a lead with the model, prompt and thread map; a child narrows and claims", async () => {
  const { repo, f, ctx, lead } = await setup();
  assert.equal(lead.state, "working");
  assert.equal(lead.depth, 1);
  assert.equal(f.started[0].model, "claude-opus-5-5");
  assert.match(f.started[0].prompt, /0xagent spawn <template>/);
  assert.ok(existsSync(join(repo, ".0xagent/threads/t1.json")));

  await assert.rejects(spawn(ctx, { template: "builder", handoff: "x", parentId: lead.id, startedBy: { kind: "run", name: lead.id } }), /needs at least one --claim/);
  const b = await spawn(ctx, { template: "builder", handoff: "x", parentId: lead.id, claims: ["src/quiz/**"], startedBy: { kind: "run", name: lead.id } });
  assert.equal(b.depth, 2);
  assert.equal(f.started[1].model, "claude-sonnet-5-5");
  await assert.rejects(spawn(ctx, { template: "builder", handoff: "x", parentId: lead.id, claims: ["src/**"], startedBy: { kind: "run", name: lead.id } }), /overlaps src\/quiz/);
  await assert.rejects(spawn(ctx, { template: "lead", handoff: "x", parentId: b.id, startedBy: { kind: "run", name: b.id } }), /cannot start Workers/);
});

test("depth is capped by maxDepth", async () => {
  const { ctx, lead } = await setup();
  const l2 = await spawn(ctx, { template: "lead", handoff: "x", parentId: lead.id, startedBy: { kind: "run", name: lead.id } });
  const l3 = await spawn(ctx, { template: "lead", handoff: "x", parentId: l2.id, startedBy: { kind: "run", name: l2.id } });
  await assert.rejects(spawn(ctx, { template: "researcher", handoff: "x", parentId: l3.id, startedBy: { kind: "run", name: l3.id } }), /over maxDepth 3/);
});

test("a run queues when memory is low and starts when it frees up", async () => {
  const { ctx, lead, f } = await setup();
  let mem = 100;
  ctx.memMb = () => mem;
  const r = await spawn(ctx, { template: "researcher", handoff: "x", parentId: lead.id, startedBy: { kind: "run", name: lead.id } });
  assert.equal(r.state, "queued");
  await watchOnce(ctx, { cursor: null, reconciled: true }, 1);
  assert.equal(getRun(ctx.main, r.id).state, "queued");
  mem = 9000;
  await watchOnce(ctx, { cursor: null, reconciled: true }, 1);
  assert.equal(getRun(ctx.main, r.id).state, "working");
  assert.equal(f.started.length, 2);
});

test("finish reports to the parent as a queued message; sweep archives the child's session", async () => {
  const { ctx, lead, f } = await setup();
  const r = await spawn(ctx, { template: "researcher", handoff: "x", parentId: lead.id, startedBy: { kind: "run", name: lead.id } });
  await finish(ctx, r.id, "done", "found three options");
  const msg = f.sent.find((s) => s.threadId === "t1");
  assert.ok(msg);
  assert.equal(msg.delivery, "queue");
  assert.match(msg.text, /researcher\) done/);
  assert.match(readFileSync(getRun(ctx.main, r.id).result!, "utf8"), /three options/);
  f.states.t2 = "settled";
  await sweep(ctx);
  assert.deepEqual(f.archived, ["t2"]);
  await assert.rejects(finish(ctx, r.id, "done", "again"), /already done/);
});

test("a session that settles without finish is nudged once, then failed and reported", async () => {
  const { ctx, f } = await setup();
  const lead = listRuns(ctx.main)[0];
  const r = await spawn(ctx, { template: "researcher", handoff: "x", parentId: lead.id, startedBy: { kind: "run", name: lead.id } });
  const w = { cursor: null, reconciled: true };
  f.settle("t2");
  await watchOnce(ctx, w, 1);
  assert.equal(getRun(ctx.main, r.id).state, "working");
  assert.match(f.sent.find((s) => s.threadId === "t2")!.text, /not finished/);
  f.settle("t2");
  await watchOnce(ctx, w, 1);
  assert.equal(getRun(ctx.main, r.id).state, "failed");
  assert.ok(f.sent.some((s) => s.threadId === "t1" && /failed/.test(s.text)));
});

test("a lead waiting on its Workers is not nudged; stop cascades", async () => {
  const { ctx, f, lead } = await setup();
  const r = await spawn(ctx, { template: "researcher", handoff: "x", parentId: lead.id, startedBy: { kind: "run", name: lead.id } });
  f.settle("t1");
  await watchOnce(ctx, { cursor: null, reconciled: true }, 1);
  assert.equal(f.sent.length, 0);
  const stopped = await stop(ctx, lead.id, "test");
  assert.deepEqual(stopped.map((s) => s.id).sort(), [lead.id, r.id].sort());
});

test("hook: no built-in subagents; edits follow the template and claims; stop asks for finish", async () => {
  const { repo, ctx, lead, ws } = await setup();
  const env = (threadId: string) => ({ T3CODE_THREAD_ID: threadId });
  const decision = (o: any) => o?.hookSpecificOutput?.permissionDecision;
  assert.equal(decision(handle("pre", repo, { tool_name: "Agent" }, env("t1"))), "deny");
  assert.equal(decision(handle("pre", repo, { tool_name: "Bash", tool_input: { command: "ls" } }, env("t1"))), "allow");
  assert.equal(decision(handle("pre", repo, { tool_name: "Edit", tool_input: { file_path: join(ws.worktree, "src/quiz/a.ts") } }, env("t1"))), "deny");
  assert.equal(decision(handle("pre", repo, { tool_name: "Write", tool_input: { file_path: join(repo, ".0xagent/runs", lead.id, "plan.md") } }, env("t1"))), "allow");

  await spawn(ctx, { template: "builder", handoff: "x", parentId: lead.id, claims: ["src/quiz/**"], startedBy: { kind: "run", name: lead.id } });
  assert.equal(decision(handle("pre", repo, { tool_name: "Edit", tool_input: { file_path: join(ws.worktree, "src/quiz/a.ts") } }, env("t2"))), "allow");
  assert.equal(decision(handle("pre", repo, { tool_name: "Edit", tool_input: { file_path: join(ws.worktree, "src/other/b.ts") } }, env("t2"))), "deny");
  assert.equal(decision(handle("pre", repo, { tool_name: "Edit", tool_input: { file_path: join(repo, "src/quiz/a.ts") } }, env("t2"))), "deny");

  assert.equal(handle("pre", repo, { tool_name: "Edit" }, env("nope")), null);
  assert.equal(handle("stop", repo, {}, env("t1")), null); // waiting on its builder
  assert.equal((handle("stop", repo, {}, env("t2")) as any)?.decision, "block");
  assert.equal(handle("stop", repo, { stop_hook_active: true }, env("t2")), null);
  saveAsk(repo, { id: "q1", runId: getRun(repo, listRuns(repo)[1].id).id, question: "?", options: [], reason: "", reversible: true, route: "now", routeWhy: "", status: "open", created: "" });
  assert.equal(handle("stop", repo, {}, env("t2")), null); // waiting on an answer
});

test("cli: task start opens the worktree, starts the lead and marks the task; finish from inside the worktree", async () => {
  const repo = scratchRepo({ "tasks/0001-quiz.md": TASK });
  const f = fakeRuntime();
  useRuntime(f.rt);
  try {
    assert.equal(await cli(["task", "start", "0001", "--cwd", repo]), 0);
    const [lead] = listRuns(repo);
    assert.equal(lead.role, "lead");
    assert.match(readFileSync(join(repo, "tasks/0001-quiz.md"), "utf8"), /Status: active/);
    assert.match(f.started[0].prompt, /Read the whole task first/);
    await assert.rejects(cli(["task", "start", "0001", "--cwd", repo]), /already has a lead/);
    const wt = join(repo, ".0xagent/worktrees/tasks-0001");
    assert.equal(await cli(["finish", "PR opened", "--cwd", wt, "--run", lead.id]), 0);
    assert.equal(getRun(repo, lead.id).state, "done");
  } finally {
    useRuntime(null);
  }
});

test("delivery: asks go to the last door Olaf used; his answer reaches the asking run", async () => {
  const { repo, f, lead } = await setup();
  const { noteDoor, inbox } = await import("./delivery.ts");
  useRuntime(f.rt);
  try {
    // No door yet: the ask waits in the inbox.
    await cli(["ask", "Which copy?", "--option", "a=short", "--option", "b=long", "--recommend", "a", "--needs-authority", "--run", lead.id, "--cwd", repo]);
    assert.equal(inbox(repo, { undelivered: true }).length, 1);
    noteDoor(repo, { kind: "t3", threadId: "olaf-thread" });
    await cli(["ask", "Ship it?", "--option", "y=yes", "--option", "n=no", "--needs-authority", "--run", lead.id, "--cwd", repo]);
    const pushed = f.sent.find((s) => s.threadId === "olaf-thread");
    assert.ok(pushed);
    assert.match(pushed.text, /Decision needed \(q[^)]+\)\.\n\nDecisions:\n1\. Ship it\?\n   1a\) yes\n   1b\) no/);
    const id = /\((q[^)]+)\)/.exec(pushed.text)![1];
    assert.equal(await cli(["answer", id, "y", "--cwd", repo]), 0);
    assert.ok(f.sent.some((s) => s.threadId === "t1" && /Olaf answered .*: y$/.test(s.text)));
    // a page answers several decisions at once: "1b, 2a"
    await cli(["ask", "Which name?", "--option", "a=quiz", "--option", "b=test", "--recommend", "a", "--needs-authority", "--run", lead.id, "--task", "tasks/0001", "--cwd", repo]);
    await cli(["ask", "Keep the flag?", "--option", "k=keep", "--option", "d=drop", "--needs-authority", "--run", lead.id, "--task", "tasks/0001", "--cwd", repo]);
    assert.equal(await cli(["tell", "PR ready for your merge", "--task", "tasks/0001", "--before-after", "quiz page|none|renders", "--proof", "AC-T1 pass", "--link", "https://gh/pr/7", "--cwd", repo]), 0);
    const page = f.sent.filter((s) => s.threadId === "olaf-thread").at(-1)!.text;
    assert.match(page, /tasks\/0001: PR ready for your merge\n\nDecisions:\n1\. Which name\?\n   1a\) quiz \(recommended\)\n   1b\) test\n2\. Keep the flag\?/);
    assert.match(page, /- quiz page: none → renders/);
    assert.match(page, /Proof: AC-T1 pass/);
    const pageId = /answer (p\S+) "1a, 2a"/.exec(page)![1];
    assert.equal(await cli(["answer", pageId, "1b, 2a is fine", "--cwd", repo]), 0);
    const { listAsks } = await import("./store.ts");
    const answered = listAsks(repo, { status: "answered" }).filter((q) => q.taskRef === "tasks/0001").map((q) => q.answer);
    assert.ok(answered.some((x) => /^b\) test/.test(x ?? "")) && answered.some((x) => /^k\) keep/.test(x ?? "")));
    await assert.rejects(cli(["answer", pageId, "1a", "--cwd", repo]), /already answered/);
  } finally {
    useRuntime(null);
  }
});

test("an interrupted turn that restarts is not a failure; a run failed by the watcher can still finish", async () => {
  const { ctx, f, lead } = await setup();
  const r = await spawn(ctx, { template: "researcher", handoff: "x", parentId: lead.id, startedBy: { kind: "run", name: lead.id } });
  f.settle("t2", "interrupted");
  f.states.t2 = "working"; // restarted right away
  await watchOnce(ctx, { cursor: null, reconciled: true }, 1);
  assert.equal(getRun(ctx.main, r.id).state, "working");
  f.settle("t2", "interrupted"); // stays down this time
  await watchOnce(ctx, { cursor: null, reconciled: true }, 1);
  assert.equal(getRun(ctx.main, r.id).state, "failed");
  await finish(ctx, r.id, "done", "carried on after all");
  assert.equal(getRun(ctx.main, r.id).state, "done");
  await assert.rejects(finish(ctx, r.id, "done", "twice"), /already done/);
});

// Captures what a CLI call prints, for commands whose output is the contract.
async function captured(argv: string[]): Promise<{ code: number; out: string }> {
  const log = console.log;
  let out = "";
  console.log = (...xs: unknown[]) => { out += `${xs.join(" ")}\n`; };
  try { return { code: await cli(argv), out }; } finally { console.log = log; }
}

test("cli: steer sends Olaf's words to a live run now or queued, records it, and refuses an ended run", async () => {
  const { repo, f, ctx, lead } = await setup();
  useRuntime(f.rt);
  try {
    assert.equal(await cli(["steer", lead.id, "use", "the", "short", "copy", "--cwd", repo]), 0);
    assert.deepEqual(f.sent.at(-1), { threadId: "t1", text: "[0xagent] From Olaf: use the short copy", delivery: "steer" });
    assert.equal(await cli(["steer", lead.id, "--queue", "--cwd", repo, "--", "--also: check mobile"]), 0);
    assert.deepEqual(f.sent.at(-1), { threadId: "t1", text: "[0xagent] From Olaf: --also: check mobile", delivery: "queue" });
    const steered = readEvents(repo).filter((e) => e.type === "run.steered");
    assert.equal(steered.length, 2);
    assert.equal(steered[0].runId, lead.id);
    assert.equal(steered[0].taskRef, "tasks/0001");
    await assert.rejects(cli(["steer", lead.id, "--cwd", repo]), /steer needs a run id and the text/);
    await stop(ctx, lead.id, "test");
    await assert.rejects(cli(["steer", lead.id, "anything", "--cwd", repo]), /has ended \(stopped\)/);
  } finally {
    useRuntime(null);
  }
});

test("cli: capabilities --json reports runtime, models, memory, runs and policy without the Jev key", async () => {
  const { repo, f } = await setup();
  const keyFile = join(userConfigDir(), "jev.key");
  mkdirSync(userConfigDir(), { recursive: true });
  writeFileSync(keyFile, "sk-secret-123\n");
  useRuntime(f.rt);
  try {
    const r = await captured(["capabilities", "--json", "--cwd", repo]);
    assert.equal(r.code, 0);
    assert.doesNotMatch(r.out, /sk-secret-123/);
    const caps = JSON.parse(r.out);
    assert.deepEqual(caps.runtime, { name: "t3", reachable: true, why: "" });
    assert.equal(caps.models.find((m: any) => m.template === "lead").model, "claude/claude-opus-5-5");
    assert.equal(caps.models.find((m: any) => m.template === "builder").model, "claude/claude-sonnet-5-5");
    assert.equal(typeof caps.memory.freeMb, "number");
    assert.equal(caps.memory.minFreeMb, 1500);
    assert.deepEqual(caps.runs, { live: 1, queued: 0 });
    assert.equal(caps.maxDepth, 3);
    assert.deepEqual(caps.tools, []);
    assert.equal(caps.tasks.source, "files");
    assert.equal(caps.forge, "github");
    assert.deepEqual(caps.merge, { composes: "auto", extends: "human", oneWayDoor: "human" });
    assert.equal(caps.jev.keyConfigured, true);
    const human = await captured(["capabilities", "--cwd", repo]);
    assert.match(human.out, /runtime {3}t3: reachable/);
    assert.match(human.out, /jev {7}key configured, shadow mode/);
  } finally {
    useRuntime(null);
    rmSync(keyFile);
  }
});
