import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { scratchRepo, TASK } from "./testkit.ts";
import { loadConfig, userConfigDir } from "./config.ts";
import { handle } from "./hook.ts";
import { WAIT_STALL_MS, claimed, claimsOverlap, finish, globToRegExp, MAX_RESUME_ITEMS, MAX_RESUMES, resume, spawn, stop, sweep, watchOnce } from "./runs.ts";
import { inbox, noteDoor } from "./delivery.ts";
import type { Ctx } from "./runs.ts";
import { createT3Runtime } from "./runtime.ts";
import type { Handle, Runtime, SessionEvent } from "./runtime.ts";
import { getRun, listAsks, listRuns, patchRun, readEvents, saveAsk, saveRun } from "./store.ts";
import { openWorkspace } from "./workspace.ts";
import { main as cli, parseArgs, SWITCHES, useRuntime } from "./cli.ts";

function fakeRuntime() {
  const sent: { threadId: string; text: string; delivery: string }[] = [];
  const started: { title: string; provider: string; model: string; prompt: string }[] = [];
  const archived: string[] = [];
  const states: Record<string, string> = {};
  const awaited: Record<string, number> = {}; // background commands T3 says the thread awaits
  const stops: string[] = [];
  let pending: SessionEvent[] = [];
  let n = 0;
  const rt: Runtime = {
    name: "t3",
    async reachable() { return { ok: true, why: "" }; },
    async openWorkspace() { return { projectId: "p1" }; },
    async start(o) { started.push(o); const threadId = `t${++n}`; states[threadId] = "working"; return { runtime: "t3", threadId, projectId: o.projectId, link: `t3://${threadId}` }; },
    async send(h, text, delivery) { sent.push({ threadId: h.threadId, text, delivery }); return { delivered: true }; },
    async status(h: Handle) { return { state: (states[h.threadId] ?? "working") as any, link: null, backgroundAwaited: awaited[h.threadId] ?? 0 }; },
    async events(ids, cursor) { const out = pending.filter((e) => ids.includes(e.threadId)); pending = []; return { events: out, cursor }; },
    async stop(h) { stops.push(h.threadId); states[h.threadId] = "stopped"; },
    async archive(h) { archived.push(h.threadId); },
  };
  const settle = (threadId: string, outcome = "completed"): void => { states[threadId] = "settled"; pending.push({ name: "settled", threadId, outcome, at: "" }); };
  const emit = (name: SessionEvent["name"], threadId: string): void => { states[threadId] = name === "needs-input" ? "needs-input" : "working"; pending.push({ name, threadId, at: "" }); };
  return { rt, sent, started, archived, states, awaited, stops, settle, emit };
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

test("a lead cannot start the light template as a Worker: it points to resume", async () => {
  const { ctx, lead } = await setup();
  await assert.rejects(spawn(ctx, { template: "light", handoff: "fix CI", parentId: lead.id, claims: ["src/quiz/a.ts"], startedBy: { kind: "run", name: lead.id } }), /never a Worker[\s\S]*resume <run-id>/);
});

test("depth is capped by maxDepth", async () => {
  const { ctx, lead } = await setup();
  await assert.rejects(spawn(ctx, { template: "lead", handoff: "x", parentId: lead.id, startedBy: { kind: "run", name: lead.id } }), /sub-lead: give it --budget/);
  const l2 = await spawn(ctx, { template: "lead", handoff: "x", parentId: lead.id, budget: 2, startedBy: { kind: "run", name: lead.id } });
  const l3 = await spawn(ctx, { template: "lead", handoff: "x", parentId: l2.id, budget: 1, startedBy: { kind: "run", name: l2.id } });
  await assert.rejects(spawn(ctx, { template: "researcher", handoff: "x", parentId: l3.id, startedBy: { kind: "run", name: l3.id } }), /over maxDepth 3/);
});

test("a sub-lead's budget caps its Workers; its lead hears when it runs out; only the top lead opens the PR", async () => {
  const { ctx, lead, f } = await setup();
  const sub = await spawn(ctx, { template: "lead", handoff: "own the api", parentId: lead.id, budget: 1, startedBy: { kind: "run", name: lead.id } });
  await spawn(ctx, { template: "researcher", handoff: "x", parentId: sub.id, startedBy: { kind: "run", name: sub.id } });
  await assert.rejects(spawn(ctx, { template: "researcher", handoff: "y", parentId: sub.id, startedBy: { kind: "run", name: sub.id } }), /budget of 1 Workers is used up/);
  assert.ok(f.sent.some((s) => s.threadId === lead.handle!.threadId && /used its budget of 1/.test(s.text)));
  const { openPr } = await import("./pipeline.ts");
  await assert.rejects(openPr(ctx, { name: "x" } as any, sub.id, { title: "t", body: "b", tier: "composes", why: "w" }), /only the task's lead opens its PR/);
});

test("team: peers in a task message each other and the holder of a path; others go through the lead", async () => {
  const { ctx, lead, f } = await setup();
  const { message } = await import("./runs.ts");
  const by = { kind: "run" as const, name: lead.id };
  const a = await spawn(ctx, { template: "builder", handoff: "api", parentId: lead.id, claims: ["src/api/**"], team: true, startedBy: by });
  const b = await spawn(ctx, { template: "builder", handoff: "web", parentId: lead.id, claims: ["src/web/**"], team: true, startedBy: by });
  const c = await spawn(ctx, { template: "builder", handoff: "docs", parentId: lead.id, claims: ["docs/**"], startedBy: by });
  assert.match(readFileSync(join(ctx.main, ".0xagent/runs", a.id, "prompt.md"), "utf8"), /You are in a Team/);
  await message(ctx, b.id, { path: "src/api/quiz.ts" }, "what does GET /quiz return?");
  assert.ok(f.sent.some((s) => s.threadId === a.handle!.threadId && /From builder .*: what does GET \/quiz return\?/.test(s.text)));
  await message(ctx, a.id, { runId: lead.id }, "done with the contract"); // child to parent is always allowed
  await assert.rejects(message(ctx, c.id, { runId: a.id }, "hi"), /not your parent, your child or a Team peer/);
});

test("team: a member may rest while a peer works, and the peer's end wakes it; two resting members are nudged", async () => {
  const { ctx, lead, f } = await setup();
  const { message } = await import("./runs.ts");
  const by = { kind: "run" as const, name: lead.id };
  const a = await spawn(ctx, { template: "builder", handoff: "api", parentId: lead.id, claims: ["src/api/**"], team: true, startedBy: by });
  const b = await spawn(ctx, { template: "builder", handoff: "web", parentId: lead.id, claims: ["src/web/**"], team: true, startedBy: by });
  const w = { cursor: null, reconciled: true };
  const settle = async (r: typeof a): Promise<void> => { f.settle(r.handle!.threadId); await watchOnce(ctx, w, 1); };
  const sentTo = (r: typeof a): string[] => f.sent.filter((s) => s.threadId === r.handle!.threadId).map((s) => s.text);
  await settle(b);
  assert.ok(getRun(ctx.main, b.id).resting);
  assert.equal(sentTo(b).length, 0, "b waits for a: no nudge");
  await settle(a); // both rest: the last one is nudged, not failed
  assert.match(sentTo(a).at(-1)!, /not finished/);
  await message(ctx, a.id, { runId: b.id }, "the contract is ready");
  assert.equal(getRun(ctx.main, b.id).resting, undefined);
  await settle(b);
  assert.equal(getRun(ctx.main, b.id).state, "working");
  await finish(ctx, a.id, "done", "api built");
  assert.match(sentTo(b).at(-1)!, /Your Team peer .* is done/);
  assert.equal(getRun(ctx.main, b.id).resting, undefined);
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

test("resume: a fix goes back to the builder's own session, unarchived; fresh only when it is gone, too long or busy", async () => {
  const { ctx, lead, f } = await setup();
  const unarchived: string[] = [];
  f.rt.unarchive = async (h) => { unarchived.push(h.threadId); };
  const b = await spawn(ctx, { template: "builder", handoff: "x", parentId: lead.id, claims: ["src/quiz/**"], startedBy: { kind: "run", name: lead.id } });
  await assert.rejects(resume(ctx, lead.id, b.id, "fix"), /still working: send it the fix with `0xagent message/);
  await finish(ctx, b.id, "done", "quiz built");
  f.states.t2 = "settled";
  await sweep(ctx);
  assert.deepEqual(f.archived, ["t2"]);
  const back = await resume(ctx, lead.id, b.id, "CI says src/quiz/a.ts fails lint");
  assert.equal(back.state, "working");
  assert.equal(back.resumes, 1);
  assert.equal(back.swept, undefined);
  assert.deepEqual(unarchived, ["t2"]);
  const msg = f.sent.filter((s) => s.threadId === "t2").at(-1)!;
  assert.equal(msg.delivery, "queue");
  assert.match(msg.text, /round 1[\s\S]*src\/quiz\/\*\*[\s\S]*fails lint[\s\S]*finish/);
  assert.equal(f.started.length, 2, "no new session");
  assert.ok(readEvents(ctx.main).some((e) => e.type === "run.resumed" && e.runId === b.id));
  await finish(ctx, b.id, "done", "lint fixed");
  assert.equal(getRun(ctx.main, b.id).state, "done");

  const other = await spawn(ctx, { template: "builder", handoff: "x", parentId: lead.id, claims: ["src/quiz/a.ts"], startedBy: { kind: "run", name: lead.id } });
  await assert.rejects(resume(ctx, lead.id, b.id, "fix"), /overlap src\/quiz\/a\.ts/);
  await stop(ctx, other.id, "test");

  f.rt.status = async () => { throw new Error("no such thread"); };
  await assert.rejects(resume(ctx, lead.id, b.id, "fix"), /may be gone; start a fresh one with `0xagent spawn builder/);
  f.rt.status = async () => ({ state: "settled", link: null, items: MAX_RESUME_ITEMS + 1 });
  await assert.rejects(resume(ctx, lead.id, b.id, "fix"), /past the context limit/);
  f.rt.status = async () => ({ state: "settled", link: null });
  f.rt.send = async () => ({ delivered: false, error: "thread deleted" });
  await assert.rejects(resume(ctx, lead.id, b.id, "fix"), /did not take the fix/);
  assert.equal(getRun(ctx.main, b.id).state, "done", "a fix that was not delivered leaves the run as it was");
  assert.equal(getRun(ctx.main, b.id).resumes, 1);

  const r = await spawn(ctx, { template: "researcher", handoff: "x", parentId: lead.id, startedBy: { kind: "run", name: lead.id } });
  await finish(ctx, r.id, "done", "read it");
  await assert.rejects(resume(ctx, lead.id, r.id, "fix"), /does not change files/);
  saveRun(ctx.main, { ...getRun(ctx.main, b.id), resumes: MAX_RESUMES });
  await assert.rejects(resume(ctx, lead.id, b.id, "fix"), /3 fix rounds/);
  await assert.rejects(resume(ctx, r.id, b.id, "fix"), /not your Worker/);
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
    // the run's task is the ask's task, so the earlier open ask is on the page too
    assert.match(page, /tasks\/0001: PR ready for your merge\n\nDecisions:\n1\. Which copy\?[\s\S]*2\. Which name\?\n   2a\) quiz \(recommended\)\n   2b\) test\n3\. Keep the flag\?/);
    assert.match(page, /- quiz page: none → renders/);
    assert.match(page, /Proof: AC-T1 pass/);
    const pageId = /answer (p\S+) "1a, 2a, 3a"/.exec(page)![1];
    assert.equal(await cli(["answer", pageId, "2b, 3a is fine", "--cwd", repo]), 0);
    const { listAsks } = await import("./store.ts");
    const answered = listAsks(repo, { status: "answered" }).filter((q) => q.taskRef === "tasks/0001").map((q) => q.answer);
    assert.ok(answered.some((x) => /^b\) test/.test(x ?? "")) && answered.some((x) => /^k\) keep/.test(x ?? "")));
    await assert.rejects(cli(["answer", pageId, "2a", "--cwd", repo]), /already answered/);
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

test("awareness: a lead hears of the other running tasks and their claims; overlapping claims across tasks warn both leads", async () => {
  const { awareness } = await import("./runs.ts");
  const { readEvents } = await import("./store.ts");
  const repo = scratchRepo({ "tasks/0001-a.md": TASK, "tasks/0002-b.md": TASK });
  const f = fakeRuntime();
  const ctx: Ctx = { main: repo, cfg: loadConfig(repo), runtime: f.rt, memMb: () => 9000, procs: () => [] };
  const ws1 = await openWorkspace(repo, "tasks/0001", "a", f.rt);
  const lead1 = await spawn(ctx, { template: "lead", handoff: "x", taskRef: "tasks/0001", workspace: ws1.key, startedBy: { kind: "cli", name: "t" } });
  assert.match(readFileSync(join(repo, ".0xagent/runs", lead1.id, "prompt.md"), "utf8"), /Other tasks running in this repo: none\./);
  await spawn(ctx, { template: "builder", handoff: "x", parentId: lead1.id, claims: ["src/quiz/**"], startedBy: { kind: "run", name: lead1.id } });
  const ws2 = await openWorkspace(repo, "tasks/0002", "b", f.rt);
  const lead2 = await spawn(ctx, { template: "lead", handoff: "x", taskRef: "tasks/0002", workspace: ws2.key, startedBy: { kind: "cli", name: "t" } });
  assert.match(readFileSync(join(repo, ".0xagent/runs", lead2.id, "prompt.md"), "utf8"), /tasks\/0001 \(2 runs; claims src\/quiz\/\*\*\)/);
  const b2 = await spawn(ctx, { template: "builder", handoff: "x", parentId: lead2.id, claims: ["src/quiz/view.ts"], startedBy: { kind: "run", name: lead2.id } });
  assert.match(readFileSync(join(repo, ".0xagent/runs", b2.id, "prompt.md"), "utf8"), /Peers in this task: none yet/);
  const warned = f.sent.filter((s) => /Claims collide across tasks/.test(s.text)).map((s) => s.threadId);
  assert.deepEqual(warned.sort(), [lead1.handle!.threadId, lead2.handle!.threadId].sort());
  assert.ok(readEvents(repo).some((e) => e.type === "claims.overlap"));
  assert.match(awareness(repo, ws2.key, 2), /builder .* claims src\/quiz\/view\.ts/);
});

test("cli: a Worker's tell goes to its lead, not to Olaf", async () => {
  const { repo, f, ctx, lead } = await setup();
  const { noteDoor } = await import("./delivery.ts");
  useRuntime(f.rt);
  try {
    noteDoor(repo, { kind: "t3", threadId: "olaf-thread" });
    const b = await spawn(ctx, { template: "builder", handoff: "x", parentId: lead.id, claims: ["src/quiz/**"], startedBy: { kind: "run", name: lead.id } });
    assert.equal(await cli(["tell", "Correction: commit f035181", "--run", b.id, "--cwd", repo]), 0);
    assert.equal(f.sent.filter((s) => s.threadId === "olaf-thread").length, 0);
    assert.match(f.sent.find((s) => s.threadId === "t1")!.text, /From builder .*Correction: commit f035181/);
  } finally { useRuntime(null); }
});

test("cli: read-only lookups from a T3 thread do not move Olaf's door", async () => {
  const repo = scratchRepo({ "tasks/0001-quiz.md": TASK });
  const prev = process.env.T3CODE_THREAD_ID;
  process.env.T3CODE_THREAD_ID = "some-other-thread";
  try {
    for (const args of [["task", "get", "tasks/0001"], ["task", "list"], ["events"], ["decider"]]) assert.equal(await cli([...args, "--cwd", repo]), 0, args.join(" "));
    assert.equal(existsSync(join(repo, ".0xagent/doors.json")) ? JSON.parse(readFileSync(join(repo, ".0xagent/doors.json"), "utf8")).last : undefined, undefined);
    await cli(["asks", "--cwd", repo]); // Olaf looking at his asks is a door
    assert.equal(JSON.parse(readFileSync(join(repo, ".0xagent/doors.json"), "utf8")).last.threadId, "some-other-thread");
  } finally { if (prev === undefined) delete process.env.T3CODE_THREAD_ID; else process.env.T3CODE_THREAD_ID = prev; }
});

test("cli: in live mode the decision model settles an open question with the recommendation; Olaf gets a digest line", async () => {
  const { repo, f, lead } = await setup();
  const { setDecider } = await import("./decider.ts");
  const { noteDoor, inbox } = await import("./delivery.ts");
  mkdirSync(userConfigDir(), { recursive: true });
  writeFileSync(join(userConfigDir(), "jev.key"), "sk-test\n");
  const cfg = loadConfig(repo);
  setDecider(cfg, { mode: "live" });
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => ({ ok: true, status: 200, json: async () => ({ answers: { q: { type: "choice", choice: "lead", confidence: 0.9, probabilities: {} } } }), text: async () => "" })) as any;
  useRuntime(f.rt);
  try {
    noteDoor(repo, { kind: "t3", threadId: "olaf-thread" });
    assert.equal(await cli(["ask", "Which marker?", "--option", "a=ellipsis", "--option", "b=three dots", "--recommend", "a", "--run", lead.id, "--cwd", repo]), 0);
    assert.equal(f.sent.filter((s) => s.threadId === "olaf-thread").length, 0, "not sent to Olaf now");
    const d = inbox(repo, { kind: "digest" }).at(-1)!;
    assert.match(d.text, /jev decided q\w+ for you \("Which marker\?"\): a\) ellipsis, already decided by the project or cheap to undo/);
    assert.ok(readEvents(repo).some((e) => e.type === "decided.for.you"));
    // a question a rule sends to Olaf is never settled for him
    assert.equal(await cli(["ask", "Drop the users table?", "--option", "a=yes", "--option", "b=no", "--recommend", "b", "--irreversible", "--one-way-door", "--run", lead.id, "--cwd", repo]), 0);
    assert.equal(f.sent.filter((s) => s.threadId === "olaf-thread").length, 1);
  } finally {
    globalThis.fetch = realFetch;
    useRuntime(null);
    setDecider(cfg, { mode: undefined });
    writeFileSync(join(userConfigDir(), "jev.key"), "");
  }
});

test("plan: a planner holds its decisions for one page, files tasks, and its finish closes the plan task", async () => {
  const { repo, f, ctx, ws, lead } = await setup();
  const { noteDoor } = await import("./delivery.ts");
  useRuntime(f.rt);
  try {
    noteDoor(repo, { kind: "t3", threadId: "olaf-thread" });
    // the lead converts the unready task: it may start a planner
    const p = await spawn(ctx, { template: "planner", handoff: "plan it", parentId: lead.id, startedBy: { kind: "run", name: lead.id } });
    assert.match(readFileSync(join(repo, ".0xagent/runs", p.id, "prompt.md"), "utf8"), /task create --title/);
    await cli(["ask", "Quiz per lesson or per module?", "--option", "a=lesson", "--option", "b=module", "--recommend", "a", "--batch", "--run", p.id, "--cwd", repo]);
    await cli(["ask", "Show the score?", "--option", "y=yes", "--option", "n=no", "--recommend", "y", "--batch", "--run", p.id, "--cwd", repo]);
    assert.equal(f.sent.filter((s) => s.threadId === "olaf-thread").length, 0, "held, not sent");
    await cli(["tell", "Quizzes: one per lesson, scored.", "--link", "lab.html", "--run", p.id, "--cwd", repo]);
    const pages = f.sent.filter((s) => s.threadId === "olaf-thread");
    assert.equal(pages.length, 1);
    assert.match(pages[0].text, /1\. Quiz per lesson[\s\S]*2\. Show the score\?[\s\S]*Links: lab\.html/);
    assert.equal(await cli(["task", "create", "## What\n\nA quiz per lesson.", "--title", "Quiz per lesson", "--cwd", repo]), 0);
    assert.ok(existsSync(join(repo, "tasks/0002-quiz-per-lesson.md")));
    // the lead finishes without a PR: the task source hears it and the worktree goes
    await finish(ctx, lead.id, "done", "planned into tasks/0002");
    assert.match(readFileSync(join(repo, "tasks/0001-quiz.md"), "utf8"), /Status: done/);
    assert.equal(getRun(repo, p.id).state, "stopped");
    assert.ok(!existsSync(ws.worktree));
  } finally {
    useRuntime(null);
  }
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

test("tasks/0007: a lead that waits on Olaf (a push turn) rests instead of failing; a long wait is told once; steer wakes it", async () => {
  const { repo, f, ctx, lead } = await setup();
  const w = { cursor: null, reconciled: true };
  useRuntime(f.rt);
  try {
    process.env.OXAGENT_RUN = lead.id;
    assert.equal(await cli(["wait", "push turn from the Chief of Staff", "--cwd", repo]), 0);
  } finally { delete process.env.OXAGENT_RUN; useRuntime(null); }
  for (let i = 0; i < 3; i++) { f.settle("t1"); await watchOnce(ctx, w, 1); }
  assert.equal(getRun(repo, lead.id).state, "working", "never nudged into failure while it waits");
  assert.ok(!f.sent.some((s) => /not finished/.test(s.text)));
  assert.ok(readEvents(repo).some((e) => e.type === "run.waiting" && e.data?.on === "push turn from the Chief of Staff"));
  saveRun(repo, { ...getRun(repo, lead.id), waiting: { on: "push turn", since: new Date(Date.now() - WAIT_STALL_MS - 60000).toISOString() } });
  await watchOnce(ctx, w, 1);
  await watchOnce(ctx, w, 1);
  const told = inbox(repo, {}).filter((i) => /waiting 4 h on: push turn/.test(i.text));
  assert.equal(told.length, 1, "told once");
  useRuntime(f.rt);
  try { assert.equal(await cli(["steer", lead.id, "your turn: push", "--cwd", repo, "--no-watch"]), 0); }
  finally { useRuntime(null); }
  assert.equal(getRun(repo, lead.id).waiting, undefined, "Olaf's words end the wait");
  f.settle("t1");
  await watchOnce(ctx, w, 1);
  assert.match(f.sent.at(-1)!.text, /not finished[\s\S]*0xagent wait/, "the next idle turn is nudged, and the nudge names wait");
});

test("tasks/0007: steer brings back a lead the watcher marked failed; not one that finished itself or was replaced", async () => {
  const { repo, f, ctx, lead } = await setup();
  const w = { cursor: null, reconciled: true };
  f.settle("t1"); await watchOnce(ctx, w, 1);
  f.settle("t1"); await watchOnce(ctx, w, 1);
  assert.equal(getRun(repo, lead.id).state, "failed");
  useRuntime(f.rt);
  try {
    assert.equal(await cli(["steer", lead.id, "you were waiting for your push turn: push now", "--cwd", repo, "--no-watch"]), 0);
    const back = getRun(repo, lead.id);
    assert.equal(back.state, "working");
    assert.equal(back.nudged, false);
    assert.equal(f.sent.at(-1)!.text, "[0xagent] From Olaf: you were waiting for your push turn: push now");
    assert.ok(readEvents(repo).some((e) => e.type === "run.revived" && e.runId === lead.id));
    await finish(ctx, lead.id, "failed", "gave up");
    await assert.rejects(cli(["steer", lead.id, "again", "--cwd", repo, "--no-watch"]), /failed by its own finish/);
  } finally { useRuntime(null); }
  const second = await setup();
  saveRun(second.repo, { ...getRun(second.repo, second.lead.id), state: "failed", result: "ended without finish" });
  await spawn(second.ctx, { template: "lead", handoff: "again", taskRef: "tasks/0001", workspace: second.lead.workspace, startedBy: { kind: "cli", name: "t" } });
  useRuntime(second.f.rt);
  try { await assert.rejects(cli(["steer", second.lead.id, "go", "--cwd", second.repo, "--no-watch"]), /has taken the task over/); }
  finally { useRuntime(null); }
});

test("swarm: queued tasks start at most max at a time; the next starts when a lead ends", async () => {
  const { swarmAdd, swarmTick, getSwarm } = await import("./swarm.ts");
  const repo = scratchRepo({ "tasks/0001-a.md": TASK, "tasks/0002-b.md": TASK, "tasks/0003-c.md": TASK });
  const f = fakeRuntime();
  const ctx: Ctx = { main: repo, cfg: loadConfig(repo), runtime: f.rt, memMb: () => 9000, procs: () => [] };
  swarmAdd(repo, ["tasks/0001", "tasks/0002", "tasks/0003", "tasks/0009"], { max: 2 });
  assert.equal(await swarmTick(ctx), 2);
  const s = getSwarm(repo)!;
  assert.deepEqual(Object.keys(s.started), ["tasks/0001", "tasks/0002"]);
  assert.equal(getRun(repo, s.started["tasks/0001"]).stamp.startedBy.kind, "schedule");
  assert.match(readFileSync(join(repo, "tasks/0001-a.md"), "utf8"), /Status: active/);
  assert.equal(await swarmTick(ctx), 2, "no slot yet");
  await finish(ctx, s.started["tasks/0001"], "failed", "gave up");
  assert.equal(await swarmTick(ctx), 1); // 0003 takes the free slot; 0009 waits
  assert.ok(getSwarm(repo)!.started["tasks/0003"]);
  await finish(ctx, s.started["tasks/0002"], "failed", "gave up");
  assert.equal(await swarmTick(ctx), 0); // 0009 does not exist: recorded as failed, the queue goes on
  assert.match(getSwarm(repo)!.failed["tasks/0009"], /no task/);
});

test("cli: capabilities --json reports runtime, models, memory, runs and policy without the decision model key", async () => {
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
    assert.equal(caps.decider.keyConfigured, true);
    const human = await captured(["capabilities", "--cwd", repo]);
    assert.match(human.out, /runtime {3}t3: reachable/);
    assert.match(human.out, /decider {3}jev, shadow mode/);
  } finally {
    useRuntime(null);
    rmSync(keyFile);
  }
});

test("the watcher gets its own systemd scope, so it outlives the session that started it; without systemd it is only detached", async () => {
  const { ownScope } = await import("./runs.ts");
  assert.deepEqual(ownScope(() => true), ["systemd-run", "--user", "--scope", "--collect", "--quiet", "--"]);
  assert.deepEqual(ownScope(() => false), []);
});

// A builder with a front door to hear about it, and a clock the test moves.
async function waiting(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const s = await setup();
  const b = await spawn(s.ctx, { template: "builder", handoff: "x", parentId: s.lead.id, claims: ["src/quiz/**"], startedBy: { kind: "run", name: s.lead.id } });
  noteDoor(s.repo, { kind: "t3", threadId: "front" });
  const thread = b.handle!.threadId;
  const w = { cursor: null, reconciled: true };
  const tick = async (minutes = 0, state = w): Promise<void> => { t.mock.timers.tick(minutes * 60000); await watchOnce(s.ctx, state, 1); };
  const door = () => s.f.sent.filter((m) => m.threadId === "front");
  const toRun = () => s.f.sent.filter((m) => m.threadId === thread);
  return { ...s, b, thread, tick, door, toRun };
}

test("AC-T3: a run waiting for input over 15 minutes is one message per incident", async (t) => {
  const { repo, f, b, thread, tick, door } = await waiting(t);
  f.emit("needs-input", thread);
  await tick();
  await tick(10);
  f.emit("needs-input", thread); // a repeated event does not restart the wait
  await tick(4);
  assert.equal(door().length, 0);
  await tick(2);
  for (let i = 0; i < 5; i++) await tick(5);
  await tick(1, { cursor: null, reconciled: false }); // a restarted watcher
  assert.equal(door().length, 1);
  assert.equal(inbox(repo).filter((i) => i.kind === "tell").length, 1);
  assert.match(door()[0].text, new RegExp(`tasks/0001: the builder ${b.id} has been waiting for input for 16 minutes\\. Thread: t3://${thread}`));
  assert.equal(readEvents(repo).filter((e) => e.type === "stall").length, 1);

  f.emit("input-resolved", thread);
  await tick();
  f.emit("needs-input", thread);
  await tick();
  await tick(14);
  assert.equal(door().length, 1);
  await tick(2);
  await tick(5);
  assert.equal(door().length, 2);
});

test("AC-T3: a stale needs-input is corrected, not reported", async (t) => {
  const { repo, f, b, thread, tick, door, toRun } = await waiting(t);
  f.emit("needs-input", thread);
  await tick();
  f.states[thread] = "working"; // input-resolved was missed
  await tick(16);
  assert.equal(door().length, 0);
  assert.equal(getRun(repo, b.id).state, "working");

  f.emit("needs-input", thread);
  await tick();
  f.states[thread] = "settled"; // the turn ended and nothing said so
  await tick(16);
  assert.equal(door().length, 0);
  assert.equal(getRun(repo, b.id).state, "working");
  assert.equal(toRun().filter((m) => /not finished/.test(m.text)).length, 1);
});

test("AC-T3: a turn that settles out of needs-input is nudged once, not failed, on an event and on the first tick", async (t) => {
  for (const reconciled of [true, false]) {
    const { repo, f, b, thread, tick, door, toRun } = await waiting(t);
    f.emit("needs-input", thread);
    await tick();
    if (reconciled) f.settle(thread);
    else f.states[thread] = "settled";
    await tick(16, { cursor: null, reconciled });
    assert.equal(door().length, 0);
    assert.equal(getRun(repo, b.id).state, "working");
    assert.equal(toRun().filter((m) => /not finished/.test(m.text)).length, 1);
    t.mock.timers.reset();
  }
});

test("AC-T3: a wait found on the first tick, one without a stamp and one whose status cannot be read are all reported", async (t) => {
  const { f, b, ctx, thread, tick, door } = await waiting(t);
  f.states[thread] = "needs-input"; // no event: the watcher was not running
  await tick(0, { cursor: null, reconciled: false });
  assert.equal(getRun(ctx.main, b.id).state, "needs-input");
  await tick(16);
  assert.equal(door().length, 1);

  // a run file from before the stamp existed, its status unreadable
  f.emit("input-resolved", thread);
  await tick();
  const { inputWait: _, ...old } = getRun(ctx.main, b.id) as any;
  saveRun(ctx.main, { ...old, state: "needs-input" });
  f.states[thread] = "needs-input";
  const status = f.rt.status;
  f.rt.status = async (h) => { if (h.threadId === thread) throw new Error("T3 is down"); return status(h); };
  await tick(1);
  assert.equal(door().length, 1);
  await tick(15);
  await tick(5);
  assert.equal(door().length, 2);

  // the whole runtime is down: the tick fails at the events, and the wait is still reported
  f.rt.status = status;
  f.emit("input-resolved", thread);
  await tick();
  f.emit("needs-input", thread);
  await tick();
  f.rt.events = async () => { throw new Error("connect ECONNREFUSED"); };
  f.rt.status = async () => { throw new Error("connect ECONNREFUSED"); };
  await assert.rejects(tick(16), /ECONNREFUSED/);
  await assert.rejects(tick(5), /ECONNREFUSED/);
  assert.equal(door().length, 3);
});

test("AC-T3: a missed input-resolved after the alert does not silence the next wait", async (t) => {
  const { repo, f, b, thread, tick, door } = await waiting(t);
  f.emit("needs-input", thread);
  await tick();
  await tick(16);
  assert.equal(door().length, 1);

  // an unreadable status neither resends nor ends a told wait
  const status = f.rt.status;
  f.rt.status = async () => { throw new Error("T3 is down"); };
  await tick(20);
  assert.equal(door().length, 1);
  assert.ok(getRun(repo, b.id).inputWait?.told);
  f.rt.status = status;

  f.states[thread] = "working"; // answered; input-resolved was missed
  await tick(1);
  assert.equal(getRun(repo, b.id).state, "working");
  assert.equal(getRun(repo, b.id).inputWait, undefined);
  await tick(40);
  f.emit("needs-input", thread);
  await tick();
  await tick(16);
  assert.equal(door().length, 2);
});

test("AC-T3: the first tick moves a run whose session works again out of needs-input", async (t) => {
  const { repo, f, b, thread, tick, door } = await waiting(t);
  f.emit("needs-input", thread);
  await tick();
  f.states[thread] = "working"; // answered while the watcher was down
  await tick(1, { cursor: null, reconciled: false });
  assert.equal(getRun(repo, b.id).state, "working");
  await tick(40);
  f.emit("needs-input", thread);
  await tick();
  await tick(14);
  assert.equal(door().length, 0, "the new wait is timed from its own start");
});

test("a run that finishes while its session status is read stays finished", async (t) => {
  const cases = [
    { name: "a settled turn of a waiting run", waits: true, outcome: "completed", reconciled: true },
    { name: "a failed turn", waits: false, outcome: "failed", reconciled: true },
    { name: "the first tick", waits: false, outcome: "completed", reconciled: false },
    { name: "the first tick of a session that still waits", waits: false, outcome: "completed", reconciled: false, state: "needs-input" },
  ];
  for (const c of cases) {
    const { repo, f, ctx, b, thread, tick, toRun } = await waiting(t);
    if (c.waits) { f.emit("needs-input", thread); await tick(); }
    if (c.reconciled) f.settle(thread, c.outcome);
    else f.states[thread] = c.state ?? "settled";
    const status = f.rt.status;
    let finished = false;
    f.rt.status = async (h) => {
      if (h.threadId === thread && !finished) { finished = true; await finish(ctx, b.id, "done", "ok"); }
      return status(h);
    };
    await tick(1, { cursor: null, reconciled: c.reconciled });
    assert.equal(getRun(repo, b.id).state, "done", c.name);
    assert.equal(toRun().filter((m) => /not finished/.test(m.text)).length, 0, c.name);
    t.mock.timers.reset();
  }
});

test("AC-T3: a run that finishes as its stall is about to be told is not reported", async (t) => {
  const { repo, f, ctx, b, thread, tick, door } = await waiting(t);
  f.emit("needs-input", thread);
  await tick();
  const status = f.rt.status;
  f.rt.status = async (h) => {
    if (h.threadId === thread && getRun(repo, b.id).state === "needs-input") await finish(ctx, b.id, "done", "ok");
    return status(h);
  };
  await tick(16);
  assert.equal(getRun(repo, b.id).state, "done");
  assert.equal(door().length, 0);
});

test("AC-T3: a run stopped while another run's stall is checked is not written back", async (t) => {
  const { repo, f, ctx, lead, thread, tick } = await waiting(t);
  t.mock.timers.tick(1000); // the second run lists after the first
  const other = await spawn(ctx, { template: "builder", handoff: "x", parentId: lead.id, claims: ["src/other/**"], startedBy: { kind: "run", name: lead.id } });
  f.emit("needs-input", thread);
  f.emit("needs-input", other.handle!.threadId);
  await tick();
  t.mock.timers.tick(16 * 60000);
  const { inputWait: _, ...old } = getRun(repo, other.id) as any; // a run file from before the stamp
  saveRun(repo, old);
  const status = f.rt.status;
  f.rt.status = async (h) => {
    if (h.threadId === thread && getRun(repo, other.id).state === "needs-input") await stop(ctx, other.id, "test");
    return status(h);
  };
  await tick();
  assert.equal(getRun(repo, other.id).state, "stopped");
});

// The real T3 classification over an injected MCP call: ids is what `t3_pending_request list` returns.
async function t3Waits(t: TestContext) {
  const s = await waiting(t);
  const t3 = { ids: [] as string[] | null, count: 1, lists: 0 };
  const call = async (name: string): Promise<any> => {
    if (name !== "t3_pending_request") return { thread: { status: "waiting", pendingRequestCount: t3.count } };
    t3.lists++;
    if (!t3.ids) throw new Error("t3 tool t3_pending_request failed");
    return { requestIds: t3.ids };
  };
  s.f.rt.inputKind = createT3Runtime({ call, cli: { pickCredential: async () => ({ ceiling: "approval-required", expiresAt: null, warning: null }) } }).inputKind;
  s.b.handle!.runtimeMode = "approval-required";
  saveRun(s.repo, s.b);
  const stalls = () => readEvents(s.repo).filter((e) => e.type === "stall");
  return { ...s, t3, stalls };
}

test("a permission prompt is told after 2 minutes, once per wait, with the sign-in hint", async (t) => {
  const { repo, f, b, thread, tick, door, stalls } = await t3Waits(t);
  f.emit("needs-input", thread);
  await tick();
  assert.equal(getRun(repo, b.id).inputWait?.kind, "permission");
  await tick(2);
  assert.equal(door().length, 0, "not yet over 2 minutes");
  await tick(1);
  for (let i = 0; i < 4; i++) await tick(5);
  await tick(1, { cursor: null, reconciled: false }); // a restarted watcher
  assert.equal(door().length, 1);
  assert.match(door()[0].text, new RegExp(`the builder ${b.id} has been stopped at a T3 permission prompt for 3 minutes\\..*approval-required: run \`0xagent t3 login\`.*Thread: t3://${thread}`));
  assert.deepEqual(stalls().map((e) => e.data?.kind), ["permission"]);
  assert.equal(readEvents(repo).filter((e) => e.type === "run.permission-prompt").length, 1);

  f.emit("input-resolved", thread);
  await tick();
  f.emit("needs-input", thread);
  await tick();
  await tick(3);
  assert.equal(door().length, 2, "the next wait is its own incident");
});

test("a question, and a wait that cannot be classified, keep the 15-minute limit", async (t) => {
  for (const [ids, kind] of [[["req-1"], "user_input"], [null, undefined]] as const) {
    const { repo, f, b, thread, tick, door, t3 } = await t3Waits(t);
    t3.ids = ids && [...ids];
    f.emit("needs-input", thread);
    await tick();
    assert.equal(getRun(repo, b.id).inputWait?.kind, kind);
    await tick(14);
    assert.equal(door().length, 0);
    await tick(2);
    assert.equal(door().length, 1);
    assert.match(door()[0].text, /has been waiting for input for 16 minutes/);
    assert.doesNotMatch(door()[0].text, /permission|t3 login/);
    assert.equal(readEvents(repo).filter((e) => e.type === "run.permission-prompt").length, 0);
    t.mock.timers.reset();
  }
});

test("a list call that fails once is asked again, and the prompt is told late rather than never", async (t) => {
  const { f, thread, tick, door, t3 } = await t3Waits(t);
  t3.ids = null;
  f.emit("needs-input", thread);
  await tick();
  await tick(5);
  assert.equal(door().length, 0);
  t3.ids = [];
  await tick(1);
  assert.equal(door().length, 1);
  assert.match(door()[0].text, /T3 permission prompt for 6 minutes/);
});

test("status names what a run waits on and shows the sign-in; --json carries both", async (t) => {
  const { repo, f, thread, tick } = await t3Waits(t);
  f.emit("needs-input", thread);
  await tick();
  const credential = { ceiling: "approval-required" as const, expiresAt: null, warning: "no full-access credential. Run `0xagent t3 login`." };
  f.rt.credential = async () => credential;
  useRuntime(f.rt);
  const log = console.log;
  const lines: string[] = [];
  console.log = (s: string) => { lines.push(s); };
  try {
    await cli(["status", "--cwd", repo]);
    const human = lines.splice(0).join("\n");
    assert.match(human, /t3 sign-in: approval-required\nwarning: no full-access credential\. Run `0xagent t3 login`\./);
    assert.match(human, /needs-input .*\[T3 permission prompt\]/);
    await cli(["status", "--json", "--cwd", repo]);
    const j = JSON.parse(lines.join("\n"));
    assert.deepEqual(j.credential, credential);
    assert.equal(j.runs.find((r: any) => r.state === "needs-input").inputWait.kind, "permission");
  } finally { console.log = log; useRuntime(null); }
});

test("a sign-in warning is one inbox item and one event per condition, across ticks and watcher restarts", async () => {
  const { f, ctx, repo } = await setup();
  noteDoor(repo, { kind: "t3", threadId: "front" });
  let warning: string | null = "no full-access credential";
  let expiresAt: string | null = null;
  f.rt.credential = async () => ({ ceiling: expiresAt ? "full-access" : "approval-required", expiresAt, warning });
  const tick = (reconciled = true) => watchOnce(ctx, { cursor: null, reconciled }, 1);
  const told = () => inbox(repo).filter((i) => /T3 sign-in/.test(i.text));
  await tick();
  await tick();
  await tick(false);
  assert.equal(told().length, 1);
  assert.equal(told()[0].kind, "tell");
  assert.equal(f.sent.filter((m) => m.threadId === "front").length, 1);

  [warning, expiresAt] = ["expires at 2027-01-01", "2027-01-01T00:00:00.000Z"];
  await tick();
  await tick();
  assert.equal(told().length, 2);
  warning = null; // signed in again
  await tick();
  assert.equal(told().length, 2);
  [warning, expiresAt] = ["no full-access credential", null]; // and later it is gone again
  await tick();
  await tick();
  assert.equal(told().length, 3);
  assert.equal(readEvents(repo).filter((e) => e.type === "credential.warning").length, 3);
});

test("a run whose session awaits a background command rests; once the command ends, a turn without finish is nudged, then failed", async (t) => {
  const { repo, f, b, thread, tick, toRun } = await waiting(t);
  const nudges = () => toRun().filter((m) => /not finished/.test(m.text)).length;
  const turnEnds = async (): Promise<void> => { f.settle(thread); await tick(); };
  await turnEnds(); // nothing awaited yet
  assert.equal(nudges(), 1);
  f.awaited[thread] = 1; // "waiting on the pre-push gate"
  await turnEnds();
  await turnEnds();
  assert.equal(getRun(repo, b.id).state, "working");
  assert.equal(nudges(), 1);

  f.awaited[thread] = 0; // the gate reported, the session woke and ended its turn again
  await turnEnds();
  assert.equal(getRun(repo, b.id).state, "working", "a fresh nudge after the wait");
  assert.equal(nudges(), 2);
  await turnEnds();
  assert.equal(getRun(repo, b.id).state, "failed");
});

test("a background command awaited for over 45 minutes is one stall", async (t) => {
  const { repo, f, b, thread, tick, door } = await waiting(t);
  f.awaited[thread] = 1;
  f.settle(thread);
  await tick();
  await tick(44);
  assert.equal(door().length, 0);
  await tick(2);
  await tick(10);
  await tick(1, { cursor: null, reconciled: false }); // a restarted watcher
  assert.equal(door().length, 1);
  assert.match(door()[0].text, new RegExp(`the builder ${b.id} has been waiting on a background command for 46 minutes`));
  assert.equal(getRun(repo, b.id).state, "working");
  assert.equal(readEvents(repo).filter((e) => e.type === "stall").length, 1);
});

test("a command that ends without waking its session is nudged after a minute; a session that woke is left alone", async (t) => {
  const { repo, f, b, thread, tick, toRun } = await waiting(t);
  const nudges = () => toRun().filter((m) => /not finished/.test(m.text)).length;
  f.awaited[thread] = 1;
  f.settle(thread);
  await tick();

  f.awaited[thread] = 0;
  f.states[thread] = "working"; // T3 started the next turn
  await tick(5);
  assert.equal(nudges(), 0);

  f.awaited[thread] = 1;
  f.settle(thread);
  await tick();
  f.awaited[thread] = 0; // ended, and no new turn or event follows
  await tick(0, { cursor: null, reconciled: false }); // a restarted watcher waits out the minute too
  assert.equal(nudges(), 0, "T3 may still be about to wake it");
  await tick(2);
  assert.equal(nudges(), 1);
  assert.equal(getRun(repo, b.id).state, "working");
  await tick(5);
  assert.equal(nudges(), 1);
});

test("a turn end whose session status cannot be read fails nothing", async (t) => {
  const { repo, f, b, thread, tick, door } = await waiting(t);
  f.settle(thread);
  await tick(); // nudged
  f.settle(thread);
  const status = f.rt.status;
  f.rt.status = async () => { throw new Error("T3 is down"); };
  await tick();
  assert.equal(getRun(repo, b.id).state, "working");
  await tick(46); // and one that stays unreadable is not left unheard
  await tick(5);
  assert.equal(door().length, 1);
  assert.match(door()[0].text, /ended its turn and its session has not been readable for 46 minutes/);
  f.rt.status = status;
  await tick(); // readable again: settled, nothing awaited
  await tick(2);
  assert.equal(getRun(repo, b.id).state, "failed");
});

test("a held run whose session stops at a prompt is reported like any wait for input", async (t) => {
  const { repo, f, b, thread, tick, door } = await waiting(t);
  f.awaited[thread] = 1;
  f.settle(thread);
  await tick();
  f.awaited[thread] = 0;
  f.states[thread] = "needs-input"; // woken into a question, and the event was missed
  await tick(1);
  assert.equal(getRun(repo, b.id).state, "needs-input");
  await tick(16);
  assert.equal(door().length, 1);
});

test("team: a member that awaits a background command still hears its peer end, and does not count as resting", async () => {
  const { ctx, lead, f } = await setup();
  const by = { kind: "run" as const, name: lead.id };
  const a = await spawn(ctx, { template: "builder", handoff: "api", parentId: lead.id, claims: ["src/api/**"], team: true, startedBy: by });
  const b = await spawn(ctx, { template: "builder", handoff: "web", parentId: lead.id, claims: ["src/web/**"], team: true, startedBy: by });
  const w = { cursor: null, reconciled: true };
  const sentTo = (r: typeof a): string[] => f.sent.filter((s) => s.threadId === r.handle!.threadId).map((s) => s.text);
  f.awaited[a.handle!.threadId] = 1;
  f.settle(a.handle!.threadId);
  await watchOnce(ctx, w, 1);
  f.settle(b.handle!.threadId);
  await watchOnce(ctx, w, 1);
  assert.equal(sentTo(b).length, 0, "a will wake on its own, so b may wait for it");
  await finish(ctx, b.id, "done", "web built");
  assert.match(sentTo(a).at(-1)!, /Your Team peer .* is done/);
});

test("T3: status counts the awaited background tasks; stop reaches an idle thread that still has background work", async () => {
  let tasks: unknown[] = [];
  const calls: any[] = [];
  const call = async (name: string, args: any): Promise<any> => {
    if (name === "t3_thread_read") return { thread: { status: "completed", pendingBackgroundTasks: tasks } };
    calls.push([name, args]);
    return {};
  };
  const rt = createT3Runtime({ call });
  const h = { runtime: "t3", threadId: "t1" };
  assert.equal((await rt.status(h)).backgroundAwaited, 0);
  await rt.stop(h);
  assert.equal(calls.length, 0, "idle with nothing pending");
  tasks = [{ taskId: "a", kind: "command", awaited: true }, { taskId: "b", kind: "command" }];
  assert.equal((await rt.status(h)).backgroundAwaited, 1);
  await rt.stop(h);
  assert.deepEqual(calls, [["t3_thread_interrupt", { threadId: "t1", stop: true }]]);
});

test("a run 0xagent marks failed has its session stopped", async () => {
  const { ctx, f, lead } = await setup();
  const by = { kind: "run" as const, name: lead.id };
  const silent = await spawn(ctx, { template: "researcher", handoff: "x", parentId: lead.id, startedBy: by });
  const broken = await spawn(ctx, { template: "researcher", handoff: "y", parentId: lead.id, startedBy: by });
  const w = { cursor: null, reconciled: true };
  for (let i = 0; i < 2; i++) { f.settle(silent.handle!.threadId); await watchOnce(ctx, w, 1); }
  f.settle(broken.handle!.threadId, "failed");
  f.states[broken.handle!.threadId] = "error";
  await watchOnce(ctx, w, 1);
  assert.deepEqual([silent, broken].map((r) => getRun(ctx.main, r.id).state), ["failed", "failed"]);
  assert.deepEqual(f.stops, [silent.handle!.threadId, broken.handle!.threadId]);
});

test("cli: stop reaches an ended run whose session works again, also below a stopped lead", async () => {
  const { repo, f, ctx, lead } = await setup();
  const by = { kind: "run" as const, name: lead.id };
  const a = await spawn(ctx, { template: "researcher", handoff: "x", parentId: lead.id, startedBy: by });
  const b = await spawn(ctx, { template: "researcher", handoff: "y", parentId: lead.id, startedBy: by });
  await finish(ctx, a.id, "failed", "gave up");
  await finish(ctx, b.id, "done", "found it");
  f.states[a.handle!.threadId] = "settled";
  f.states[b.handle!.threadId] = "settled";
  useRuntime(f.rt);
  try {
    assert.match((await captured(["stop", a.id, "--cwd", repo])).out, /nothing to stop/);
    f.states[a.handle!.threadId] = "working"; // T3 resumed it
    assert.match((await captured(["stop", a.id, "--cwd", repo])).out, new RegExp(`${a.id} stopped`));
    assert.deepEqual(f.stops, [a.handle!.threadId]);
    assert.equal(getRun(repo, a.id).state, "failed", "its recorded end stands");
    f.awaited[b.handle!.threadId] = 1; // idle, and a command will wake it
    await stop(ctx, lead.id, "test");
    assert.deepEqual(f.stops.slice(1).sort(), [b.handle!.threadId, lead.handle!.threadId].sort());
  } finally {
    useRuntime(null);
  }
});

test("a late finish from a failed lead leaves the newer lead, its Workers and the task alone", async () => {
  const { repo, f, ctx, ws, lead } = await setup();
  const w = { cursor: null, reconciled: true };
  for (let i = 0; i < 2; i++) { f.settle(lead.handle!.threadId); await watchOnce(ctx, w, 1); }
  assert.equal(getRun(repo, lead.id).state, "failed");
  const next = await spawn(ctx, { template: "lead", handoff: "again", taskRef: "tasks/0001", workspace: ws.key, startedBy: { kind: "cli", name: "test" } });
  const worker = await spawn(ctx, { template: "builder", handoff: "x", parentId: next.id, claims: ["src/quiz/**"], startedBy: { kind: "run", name: next.id } });
  const task = readFileSync(join(repo, "tasks/0001-quiz.md"), "utf8");

  await finish(ctx, lead.id, "failed", "the gate never reported");
  assert.equal(getRun(repo, lead.id).state, "failed");
  assert.deepEqual([next, worker].map((r) => getRun(repo, r.id).state), ["working", "working"]);
  assert.equal(readFileSync(join(repo, "tasks/0001-quiz.md"), "utf8"), task);
  assert.equal(readEvents(repo).filter((e) => e.type === "task.failed").length, 0);
  assert.ok(existsSync(ws.worktree));
});

test("a late finish from a failed lead does not overturn what a newer lead finished", async () => {
  const { repo, f, ctx, ws, lead } = await setup();
  const w = { cursor: null, reconciled: true };
  for (let i = 0; i < 2; i++) { f.settle(lead.handle!.threadId); await watchOnce(ctx, w, 1); }
  const next = await spawn(ctx, { template: "lead", handoff: "again", taskRef: "tasks/0001", workspace: ws.key, startedBy: { kind: "cli", name: "test" } });
  await finish(ctx, next.id, "done", "planned it");
  await finish(ctx, lead.id, "failed", "gave up");
  assert.match(readFileSync(join(repo, "tasks/0001-quiz.md"), "utf8"), /Status: done/);
  assert.equal(readEvents(repo).filter((e) => e.type === "task.failed").length, 0);
});

// ---- tasks/0012: run/session state sync, safe sweep, claim noise, decider opt-out ----

import { spawn as spawnChild } from "node:child_process";
import { once } from "node:events";
import { crossTaskHits, claimIgnored, effectiveClaims } from "./runs.ts";
import { parseTaskPaths } from "./tasks.ts";

test("tasks/0012: a run whose session works, awaits a command or has a live Worker is not failed by an interrupted or failed turn", async () => {
  const { ctx, f, lead } = await setup();
  const w = { cursor: null, reconciled: true };
  const by = { kind: "run" as const, name: lead.id };
  // the lead's own turn is interrupted while its Worker runs
  const r = await spawn(ctx, { template: "builder", handoff: "x", parentId: lead.id, claims: ["src/quiz/**"], startedBy: by });
  f.settle("t1", "interrupted");
  await watchOnce(ctx, w, 1);
  assert.equal(getRun(ctx.main, lead.id).state, "working", "a live Worker keeps its lead");
  const kept = readEvents(ctx.main).find((e) => e.type === "run.kept");
  assert.equal(kept?.runId, lead.id);
  assert.match(String((kept?.data as any).why), new RegExp(`builder ${r.id} is working`));
  // the Worker ended with finish, but its session took up more work: the lead is still not failed
  await finish(ctx, r.id, "done", "built");
  f.settle("t1", "failed");
  f.states.t1 = "error";
  await watchOnce(ctx, w, 1);
  assert.equal(getRun(ctx.main, lead.id).state, "working", "an ended Worker whose session still works keeps its lead");
  // the Worker's session rests: the next end of the lead's turn is judged as usual
  f.states.t2 = "settled";
  f.settle("t1", "failed");
  f.states.t1 = "error";
  await watchOnce(ctx, w, 1);
  assert.equal(getRun(ctx.main, lead.id).state, "failed");
});

test("tasks/0012: a failed turn of a run awaiting a background command is held, not failed", async () => {
  const { ctx, f, lead } = await setup();
  f.awaited.t1 = 1;
  f.settle("t1", "failed");
  f.states.t1 = "settled";
  await watchOnce(ctx, { cursor: null, reconciled: true }, 1);
  assert.equal(getRun(ctx.main, lead.id).state, "working");
  assert.ok(getRun(ctx.main, lead.id).held);
  // a session that works is never judged either, whatever outcome the event carried
  f.awaited.t1 = 0;
  f.settle("t1", "interrupted");
  f.states.t1 = "working";
  await watchOnce(ctx, { cursor: null, reconciled: true }, 1);
  assert.equal(getRun(ctx.main, lead.id).state, "working");
});

test("tasks/0012: resume is not refused for an ended run whose session works; the fix queues behind its turn", async () => {
  const { ctx, lead, f } = await setup();
  const b = await spawn(ctx, { template: "builder", handoff: "x", parentId: lead.id, claims: ["src/quiz/**"], startedBy: { kind: "run", name: lead.id } });
  await finish(ctx, b.id, "done", "quiz built");
  f.states.t2 = "working"; // it took up more work after finish
  const back = await resume(ctx, lead.id, b.id, "lint fails");
  assert.equal(back.state, "working");
  const msg = f.sent.filter((s) => s.threadId === "t2").at(-1)!;
  assert.equal(msg.delivery, "queue");
  assert.match(msg.text, /lint fails/);
  await finish(ctx, b.id, "done", "fixed");
  f.states.t2 = "needs-input";
  await assert.rejects(resume(ctx, lead.id, b.id, "again"), /waiting for input/);
});

// A real process the sweep may kill: tagged with the run like a browser a Worker started.
function tagged(runId: string) {
  const child = spawnChild(process.execPath, ["-e", "setTimeout(() => {}, 30000)", "vite"], { env: { ...process.env, OXAGENT_RUN: runId }, stdio: "ignore" });
  const proc = { pid: child.pid!, cmdline: "node node_modules/.bin/vite --port 5173", env: { OXAGENT_RUN: runId } };
  const alive = (): boolean => { try { process.kill(proc.pid, 0); return child.exitCode === null && child.signalCode === null; } catch { return false; } };
  return { child, proc, alive };
}

test("tasks/0012: sweep leaves an ended run's processes while its session works, frees them once it rests, and says whose and what", async () => {
  for (const busy of ["working", "needs-input", "awaiting"] as const) {
    const { ctx, lead, f } = await setup();
    const b = await spawn(ctx, { template: "builder", handoff: "x", parentId: lead.id, claims: ["src/quiz/**"], startedBy: { kind: "run", name: lead.id } });
    const p = tagged(b.id);
    try {
      ctx.procs = () => [p.proc];
      await finish(ctx, b.id, "done", "built");
      if (busy === "awaiting") { f.states.t2 = "settled"; f.awaited.t2 = 1; } else f.states.t2 = busy;
      for (let i = 0; i < 2; i++) assert.deepEqual(await sweep(ctx), { runs: 0, killed: 0 });
      assert.ok(p.alive(), `${busy}: its processes are left alone across two sweeps`);
      assert.equal(getRun(ctx.main, b.id).swept, undefined, "not swept yet");
      assert.deepEqual(f.archived, []);
      assert.ok(!readEvents(ctx.main).some((e) => e.type === "resources.freed"));

      f.states.t2 = "settled"; f.awaited.t2 = 0; // it rests
      assert.deepEqual(await sweep(ctx), { runs: 1, killed: 1 });
      await once(p.child, "exit");
      assert.ok(getRun(ctx.main, b.id).swept);
      assert.deepEqual(f.archived, ["t2"]);
      assert.deepEqual(await sweep(ctx), { runs: 0, killed: 0 });
      const freed = readEvents(ctx.main).filter((e) => e.type === "resources.freed");
      assert.equal(freed.length, 1, "freed once");
      assert.equal(freed[0].runId, b.id);
      assert.equal(freed[0].taskRef, "tasks/0001");
      assert.deepEqual(freed[0].data, { task: "tasks/0001", pids: 1, commands: ["node node_modules/.bin/vite --port 5173"] });
    } finally { p.child.kill("SIGKILL"); }
  }
});

test("tasks/0012: sweep keeps an ended lead's processes while a Worker below it lives or its session works", async () => {
  const { ctx, lead, f } = await setup();
  const by = { kind: "run" as const, name: lead.id };
  const b = await spawn(ctx, { template: "builder", handoff: "x", parentId: lead.id, claims: ["src/quiz/**"], startedBy: by });
  const p = tagged(lead.id);
  try {
    ctx.procs = () => [p.proc];
    saveRun(ctx.main, { ...getRun(ctx.main, lead.id), state: "failed" }); // the lead ended; the session reads settled
    f.states.t1 = "settled";
    await sweep(ctx);
    assert.ok(p.alive(), "a live Worker below it");
    assert.equal(getRun(ctx.main, lead.id).swept, undefined);
    await finish(ctx, b.id, "done", "built"); // ended, session still works
    await sweep(ctx);
    assert.ok(p.alive(), "an ended Worker whose session works");
    f.states.t2 = "settled";
    await sweep(ctx);
    await once(p.child, "exit");
    assert.ok(getRun(ctx.main, lead.id).swept);
  } finally { p.child.kill("SIGKILL"); }
});

test("tasks/0012: sweep does not touch another run's processes, and a session that cannot be read waits ten minutes", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { ctx, lead, f } = await setup();
  const by = { kind: "run" as const, name: lead.id };
  const a = await spawn(ctx, { template: "builder", handoff: "a", parentId: lead.id, claims: ["src/quiz/**"], startedBy: by });
  const other = await spawn(ctx, { template: "builder", handoff: "b", parentId: lead.id, claims: ["src/other/**"], startedBy: by });
  const mine = tagged(a.id), theirs = tagged(other.id);
  try {
    ctx.procs = () => [mine.proc, theirs.proc];
    await finish(ctx, a.id, "done", "built");
    f.rt.status = async (h) => { if (h.threadId === "t2") throw new Error("T3 is down"); return { state: "working", link: null }; };
    assert.deepEqual(await sweep(ctx), { runs: 0, killed: 0 });
    assert.ok(mine.alive(), "unreadable: not now");
    t.mock.timers.tick(11 * 60 * 1000);
    assert.deepEqual(await sweep(ctx), { runs: 1, killed: 1 });
    await once(mine.child, "exit");
    assert.ok(theirs.alive(), "the other run still works and keeps its browser");
  } finally { mine.child.kill("SIGKILL"); theirs.child.kill("SIGKILL"); }
});

test("tasks/0012: stop still frees at once, even while the session works, and names the run", async () => {
  const { ctx, lead, f } = await setup();
  const b = await spawn(ctx, { template: "builder", handoff: "x", parentId: lead.id, claims: ["src/quiz/**"], startedBy: { kind: "run", name: lead.id } });
  const p = tagged(b.id);
  try {
    ctx.procs = () => [p.proc];
    await finish(ctx, b.id, "done", "built");
    f.states.t2 = "working";
    await stop(ctx, b.id, "test");
    await once(p.child, "exit");
    const freed = readEvents(ctx.main).filter((e) => e.type === "resources.freed");
    assert.equal(freed.length, 1);
    assert.equal(freed[0].runId, b.id);
  } finally { p.child.kill("SIGKILL"); }
});

test("tasks/0012: claimIgnorePaths and declared Paths: globs, narrowing and the pure collision rule", () => {
  assert.deepEqual(parseTaskPaths("# T\n\nPaths: src/a/**, docs/x.md ,tasks/NNNN-*\n"), ["src/a/**", "docs/x.md", "tasks/NNNN-*"]);
  assert.deepEqual(parseTaskPaths("Paths: -\n"), []);
  assert.deepEqual(parseTaskPaths("no header"), []);
  assert.ok(claimIgnored(["docs/LOG.md", "**/*.gen"], "docs/LOG.md"));
  assert.ok(claimIgnored(["docs/LOG.md", "**/*.gen"], "apps/web/x.gen"));
  assert.ok(!claimIgnored(["docs/LOG.md"], "docs/**"), "a claim wider than the ignored path is not ignored");
  assert.ok(!claimIgnored([], "docs/LOG.md"));
  assert.deepEqual(effectiveClaims("src/**", ["src/quiz/**", "docs/**"]), ["src/quiz/**"]);
  assert.deepEqual(effectiveClaims("src/quiz/a.ts", ["src/quiz/**"]), ["src/quiz/a.ts"]);
  assert.deepEqual(effectiveClaims("lib/x.ts", ["src/quiz/**"]), ["lib/x.ts"], "outside its declaration, stays as claimed");
  assert.deepEqual(effectiveClaims("src/**", []), ["src/**"]);
  const none = { declared: [] as string[] };
  // defaults: every overlap is told
  assert.deepEqual(crossTaskHits({ claims: ["src/**"], ...none }, { claims: ["src/a.ts"], ...none }), ["src/** ~ src/a.ts"]);
  // only the ignored overlap goes
  assert.deepEqual(crossTaskHits({ claims: ["docs/LOG.md", "src/a/**"], ...none }, { claims: ["docs/LOG.md", "src/a/x.ts"], ...none }, ["docs/LOG.md"]), ["src/a/** ~ src/a/x.ts"]);
  assert.deepEqual(crossTaskHits({ claims: ["docs/LOG.md"], ...none }, { claims: ["docs/LOG.md"], ...none }, ["docs/LOG.md"]), []);
  // declared Paths: a broad claim collides only where it meets the task's own Paths
  assert.deepEqual(crossTaskHits({ claims: ["src/**"], declared: ["src/quiz/**"] }, { claims: ["src/other/x.ts"], declared: ["src/other/**"] }), []);
  assert.deepEqual(crossTaskHits({ claims: ["src/**"], declared: ["src/quiz/**"] }, { claims: ["src/quiz/x.ts"], declared: ["src/quiz/**"] }), ["src/** ~ src/quiz/x.ts"]);
  // a task that declares nothing keeps today's rule
  assert.deepEqual(crossTaskHits({ claims: ["src/**"], declared: ["src/quiz/**"] }, { claims: ["src/other/x.ts"], ...none }), []);
});

test("tasks/0012: cross-task overlaps wake no lead for ignored paths, and honour each task's declared Paths", async () => {
  const task = (n: string, paths: string): string => TASK.replace("Paths: apps/web/**", `Paths: ${paths}`).replace("A learner sees a quiz", `Task ${n}`);
  const mk = async (config: object, pathsA: string, pathsB: string) => {
    const repo = scratchRepo({ "0xagent.json": JSON.stringify(config), "tasks/0001-a.md": task("a", pathsA), "tasks/0002-b.md": task("b", pathsB) });
    const f = fakeRuntime();
    const ctx: Ctx = { main: repo, cfg: loadConfig(repo), runtime: f.rt, memMb: () => 9000, procs: () => [] };
    const lead = async (ref: string, key: string) => spawn(ctx, { template: "lead", handoff: "x", taskRef: ref, workspace: (await openWorkspace(repo, ref, key, f.rt)).key, startedBy: { kind: "cli", name: "t" } });
    const l1 = await lead("tasks/0001", "a"), l2 = await lead("tasks/0002", "b");
    const build = (l: typeof l1, claims: string[]) => spawn(ctx, { template: "builder", handoff: "x", parentId: l.id, claims, startedBy: { kind: "run", name: l.id } });
    const collisions = () => readEvents(repo).filter((e) => e.type === "claims.overlap");
    const told = () => f.sent.filter((s) => /Claims collide across tasks/.test(s.text)).length;
    return { build, l1, l2, collisions, told };
  };
  // default (nothing ignored): a shared file collides
  let t = await mk({}, "src/quiz/**", "src/other/**");
  await t.build(t.l1, ["src/log.md"]);
  await t.build(t.l2, ["src/log.md"]);
  assert.equal(t.collisions().length, 1);
  assert.equal(t.told(), 2);
  // claimIgnorePaths: the same overlap is quiet, another one still warns
  t = await mk({ claimIgnorePaths: ["src/log.md"] }, "src/quiz/**", "src/other/**");
  await t.build(t.l1, ["src/log.md", "src/shared/**"]);
  await t.build(t.l2, ["src/log.md"]);
  assert.equal(t.collisions().length, 0);
  assert.equal(t.told(), 0);
  await t.build(t.l2, ["src/shared/x.ts"]);
  assert.equal(t.collisions().length, 1);
  assert.deepEqual((t.collisions()[0].data as any).hit, ["src/shared/x.ts ~ src/shared/**"]);
  // declared Paths: broad claims that meet only each task's own Paths do not collide
  t = await mk({}, "src/quiz/**", "src/other/**");
  await t.build(t.l1, ["src/**"]);
  await t.build(t.l2, ["src/other/x.ts"]);
  assert.equal(t.collisions().length, 0);
  t = await mk({}, "src/shared/**", "src/shared/**");
  await t.build(t.l1, ["src/**"]);
  await t.build(t.l2, ["src/shared/x.ts"]);
  assert.equal(t.collisions().length, 1);
});

test("tasks/0012: config validates claimIgnorePaths and humanCategories; defaults are empty", () => {
  const repo = scratchRepo();
  const cfg = loadConfig(repo);
  assert.deepEqual([cfg.project.claimIgnorePaths, cfg.project.humanCategories], [[], []]);
  writeFileSync(join(repo, "0xagent.json"), JSON.stringify({ claimIgnorePaths: "x" }));
  assert.throws(() => loadConfig(repo), /claimIgnorePaths must be a list/);
  writeFileSync(join(repo, "0xagent.json"), JSON.stringify({ humanCategories: ["ok", "bad name"] }));
  assert.throws(() => loadConfig(repo), /humanCategories must be a list/);
  writeFileSync(join(repo, "0xagent.json"), JSON.stringify({ claimIgnorePaths: ["a/**"], humanCategories: ["copy"] }));
  assert.deepEqual(loadConfig(repo).project.humanCategories, ["copy"]);
});

test("tasks/0012: cli ask: a human-only ask (marker, configured category, merge approval) is never settled by the decision model", async () => {
  const { repo, f, lead } = await setup();
  const { setDecider } = await import("./decider.ts");
  const { noteDoor } = await import("./delivery.ts");
  mkdirSync(userConfigDir(), { recursive: true });
  writeFileSync(join(userConfigDir(), "jev.key"), "sk-test\n");
  writeFileSync(join(repo, "0xagent.json"), JSON.stringify({ humanCategories: ["copy"] }));
  const cfg = loadConfig(repo);
  setDecider(cfg, { mode: "live" });
  const realFetch = globalThis.fetch;
  let modelCalls = 0;
  globalThis.fetch = (async () => { modelCalls++; return { ok: true, status: 200, json: async () => ({ answers: { q: { type: "choice", choice: "lead", confidence: 0.99, probabilities: {} } } }), text: async () => "" }; }) as any;
  useRuntime(f.rt);
  const base = ["--option", "a=yes", "--option", "b=no", "--recommend", "a", "--run", lead.id, "--cwd", repo];
  const asks = (): any[] => readFileSync(join(repo, ".0xagent/decisions.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  try {
    noteDoor(repo, { kind: "t3", threadId: "olaf-thread" });
    const toOlaf = (): number => f.sent.filter((s) => s.threadId === "olaf-thread").length;
    for (const [i, extra] of [["--human"], ["--category", "copy"], ["--category", "merge"], ["--category", "Merge"]].entries()) {
      assert.equal(await cli(["ask", `Question ${i}?`, ...extra, ...base]), 0);
      assert.equal(toOlaf(), i + 1, `${extra.join(" ")}: went to Olaf`);
    }
    assert.equal(await cli(["ask", "Merge the PR for this task?", ...base]), 0); // no flag: a merge approval is still recognised
    assert.equal(toOlaf(), 5);
    assert.equal(modelCalls, 0, "the model was never asked");
    const recs = asks();
    assert.equal(recs.length, 5);
    assert.ok(recs.every((r) => r.kind === "question" && r.would === "olaf" && r.applied === false && r.optOut));
    assert.match(recs[0].optOut, /--human/);
    assert.match(recs[1].optOut, /category copy/);
    assert.match(recs[2].optOut, /merge approval/);
    assert.match(recs[4].optOut, /asks for a merge/);
    const raised = readEvents(repo).filter((e) => e.type === "ask.raised");
    assert.ok(raised.every((e) => (e.data as any).optOut));
    assert.ok(!readEvents(repo).some((e) => e.type === "decided.for.you"));
    // defaults unchanged: an unmarked question, or another category, is still settled in live mode
    assert.equal(await cli(["ask", "Which marker?", "--category", "naming", ...base]), 0);
    assert.ok(modelCalls > 0, "the model is asked for it (and for the digest line)");
    assert.ok(readEvents(repo).some((e) => e.type === "decided.for.you"));
    assert.equal(toOlaf(), 5);
  } finally {
    globalThis.fetch = realFetch;
    useRuntime(null);
    rmSync(join(repo, "0xagent.json"));
    setDecider(cfg, { mode: undefined });
    writeFileSync(join(userConfigDir(), "jev.key"), "");
  }
});

test("tasks/0012: switches never take the next argument as a value; --name=value and valued flags still work", () => {
  for (const k of SWITCHES) {
    const a = parseArgs([`--${k}`, "free text", "--task", "tasks/0001"]);
    assert.deepEqual(a.flags[k], ["true"], `--${k}`);
    assert.deepEqual(a._, ["free text"], `--${k} leaves the text alone`);
    assert.deepEqual(a.flags.task, ["tasks/0001"], "a valued flag still takes its value");
  }
  assert.deepEqual(parseArgs(["--human=true", "q"]).flags.human, ["true"]);
  assert.deepEqual(parseArgs(["--human=false", "q"]).flags.human, ["false"]);
  assert.deepEqual(parseArgs(["finish", "--failed", "gave up"])._, ["finish", "gave up"]);
  assert.deepEqual(parseArgs(["--note", "--human"]).flags, { note: ["true"], human: ["true"] });
});

test("tasks/0012: cli ask: --human keeps its opt-out in every form of the command line", async () => {
  const { repo, f, lead } = await setup();
  const { setDecider } = await import("./decider.ts");
  const { noteDoor } = await import("./delivery.ts");
  mkdirSync(userConfigDir(), { recursive: true });
  writeFileSync(join(userConfigDir(), "jev.key"), "sk-test\n");
  const cfg = loadConfig(repo);
  setDecider(cfg, { mode: "live" });
  const realFetch = globalThis.fetch;
  let modelCalls = 0;
  globalThis.fetch = (async () => { modelCalls++; return { ok: true, status: 200, json: async () => ({ answers: { q: { type: "choice", choice: "lead", confidence: 0.99, probabilities: {} } } }), text: async () => "" }; }) as any;
  useRuntime(f.rt);
  const opts = ["--option", "a=yes", "--option", "b=no", "--recommend", "a"];
  const tail = ["--run", lead.id, "--cwd", repo];
  const forms: Record<string, string[]> = {
    A: ["ask", "--human", "Drop the legacy API?", ...opts, ...tail],
    B: ["ask", "Drop the legacy API?", ...opts, "--human", ...tail],
    C: ["ask", ...opts, ...tail, "--human", "Drop the legacy API?"],
    D: ["ask", "Drop the legacy API?", ...opts, "--human=true", ...tail],
    E: ["ask", "Drop the legacy API?", "--human", ...opts, ...tail],
    F: ["ask", "--human", "Should", "we", "drop", "the", "legacy", "API", ...opts, ...tail],
    G: ["ask", "Drop the legacy API?", ...opts, ...tail, "--human", "only Olaf decides"],
    H: ["ask", "--human", ...opts, ...tail, "--", "Drop the legacy API?"],
  };
  try {
    noteDoor(repo, { kind: "t3", threadId: "olaf-thread" });
    for (const [name, argv] of Object.entries(forms)) {
      assert.equal(await cli(argv), 0, name);
      const q = listAsks(repo).at(-1)!;
      assert.equal(q.human, true, `${name}: marked human`);
      assert.match(q.optOut ?? "", /--human/, name);
      assert.match(q.question, /legacy API/, name);
      assert.equal(q.status, "open", `${name}: not answered by the model`);
    }
    assert.equal(listAsks(repo).length, 8);
    assert.equal(f.sent.filter((s) => s.threadId === "olaf-thread").length, 8, "every ask reached Olaf");
    assert.equal(modelCalls, 0);
    assert.ok(!readEvents(repo).some((e) => e.type === "decided.for.you"));
  } finally {
    globalThis.fetch = realFetch;
    useRuntime(null);
    setDecider(cfg, { mode: undefined });
    writeFileSync(join(userConfigDir(), "jev.key"), "");
  }
});

test("tasks/0012: a lead whose session errored is not failed when its last Worker's report brings its session back", async () => {
  const { ctx, f, lead } = await setup();
  const w = { cursor: null, reconciled: true };
  const b = await spawn(ctx, { template: "builder", handoff: "x", parentId: lead.id, claims: ["src/quiz/**"], startedBy: { kind: "run", name: lead.id } });
  f.settle("t1", "failed");
  f.states.t1 = "error";
  await watchOnce(ctx, w, 1);
  assert.ok(getRun(ctx.main, lead.id).held);
  const send = f.rt.send;
  f.rt.send = async (h, text, d) => { if (h.threadId === "t1") f.states.t1 = "working"; return send(h, text, d); }; // T3 takes the message as a new turn
  await finish(ctx, b.id, "done", "built");
  f.states.t2 = "settled";
  for (let i = 0; i < 3; i++) await watchOnce(ctx, w, 1);
  assert.equal(getRun(ctx.main, lead.id).state, "working");
  assert.equal(getRun(ctx.main, lead.id).held, undefined);
});

test("tasks/0012: a held lead whose session errored gets its grace from the moment its last Worker rests", async () => {
  const { ctx, f, lead } = await setup();
  const w = { cursor: null, reconciled: true };
  const b = await spawn(ctx, { template: "builder", handoff: "x", parentId: lead.id, claims: ["src/quiz/**"], startedBy: { kind: "run", name: lead.id } });
  f.settle("t1", "failed");
  f.states.t1 = "error";
  await watchOnce(ctx, w, 1); // held: the Worker works
  await watchOnce(ctx, w, 1);
  assert.equal(getRun(ctx.main, lead.id).held?.idle, undefined, "no grace runs while a Worker works");
  patchRun(ctx.main, lead.id, (x) => ({ held: { ...x.held!, idle: new Date(Date.now() - 61_000).toISOString() } })); // as if the clock had run all along
  await finish(ctx, b.id, "done", "built"); // its report goes to the lead; T3 starts the lead's turn one tick later
  f.states.t2 = "settled";
  await watchOnce(ctx, w, 1);
  assert.equal(getRun(ctx.main, lead.id).state, "working", "not failed in the tick the Worker rested");
  assert.ok(getRun(ctx.main, lead.id).held?.idle, "its grace starts now");
  f.states.t1 = "working"; // the turn the report started
  await watchOnce(ctx, w, 1);
  assert.equal(getRun(ctx.main, lead.id).state, "working");
  assert.equal(getRun(ctx.main, lead.id).held, undefined);
  assert.deepEqual(f.stops, []);
});
