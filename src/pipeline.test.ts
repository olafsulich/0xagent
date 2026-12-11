import { strict as assert } from "node:assert";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { git, scratchRepo, TASK } from "./testkit.ts";
import { loadConfig } from "./config.ts";
import { ciOf } from "./forge.ts";
import type { Forge, PrState } from "./forge.ts";
import { checkPrs, getPr, openPr, pathFloor } from "./pipeline.ts";
import { finish, spawn } from "./runs.ts";
import type { Ctx } from "./runs.ts";
import type { Runtime } from "./runtime.ts";
import { getRun, readEvents } from "./store.ts";
import { getWorkspace, openWorkspace } from "./workspace.ts";

function fakeForge() {
  const calls: string[] = [];
  let state: PrState = { number: 7, url: "https://gh/pr/7", state: "OPEN", mergedAt: null, ci: "green", failing: [], mergeable: true, files: ["src/quiz/a.ts"] };
  const forge: Forge = {
    name: "fake",
    push(_w, b) { calls.push(`push ${b}`); },
    openPr(o) { calls.push(`open ${o.title}`); state.files = o.body ? state.files : state.files; return { number: 7, url: "https://gh/pr/7" }; },
    updatePr() { calls.push("update"); },
    pr() { return state; },
    merge() { calls.push("merge"); state = { ...state, state: "MERGED", mergedAt: "now" }; },
  };
  return { forge, calls, set: (s: Partial<PrState>) => { state = { ...state, ...s }; } };
}

function fakeRuntime() {
  const sent: { threadId: string; text: string }[] = [];
  const archived: string[] = [];
  let n = 0;
  const rt: Runtime = {
    name: "t3",
    async reachable() { return { ok: true, why: "" }; },
    async openWorkspace() { return { projectId: "p1" }; },
    async start() { return { runtime: "t3", threadId: `t${++n}`, projectId: "p1" }; },
    async send(h, text) { sent.push({ threadId: h.threadId, text }); return { delivered: true }; },
    async status() { return { state: "settled", link: null }; },
    async events(_ids, cursor) { return { events: [], cursor }; },
    async stop() {},
    async archive(h) { archived.push(h.threadId); },
  };
  return { rt, sent, archived };
}

async function setup(project: Record<string, unknown> = {}) {
  const repo = scratchRepo({ "tasks/0001-quiz.md": TASK, "src/quiz/a.ts": "a\n", "db/migrations/1.sql": "", "0xagent.json": JSON.stringify(project) });
  const f = fakeRuntime();
  const fg = fakeForge();
  const ctx: Ctx = { main: repo, cfg: loadConfig(repo), runtime: f.rt, memMb: () => 9000, procs: () => [], forge: fg.forge };
  const ws = await openWorkspace(repo, "tasks/0001", "quiz", f.rt);
  const lead = await spawn(ctx, { template: "lead", handoff: "x", taskRef: "tasks/0001", workspace: ws.key, startedBy: { kind: "cli", name: "t" } });
  const by = { kind: "run" as const, name: lead.id };
  const b = await spawn(ctx, { template: "builder", handoff: "x", parentId: lead.id, claims: ["src/quiz/**"], startedBy: by });
  writeFileSync(join(ws.worktree, "src/quiz/a.ts"), "b\n");
  git(ws.worktree, "commit", "-qam", "change");
  await finish(ctx, b.id, "done", "built");
  return { repo, f, fg, ctx, ws, lead, by };
}

test("ciOf reads check runs and commit statuses", () => {
  assert.equal(ciOf([]).ci, "none");
  assert.equal(ciOf([{ name: "a", status: "COMPLETED", conclusion: "SUCCESS" }, { context: "b", state: "SUCCESS" }]).ci, "green");
  assert.equal(ciOf([{ name: "a", status: "IN_PROGRESS", conclusion: "" }]).ci, "pending");
  assert.deepEqual(ciOf([{ name: "a", status: "COMPLETED", conclusion: "FAILURE" }]), { ci: "red", failing: ["a"] });
});

test("path floor raises the tier from the diff", () => {
  assert.equal(pathFloor(["db/migrations/**"], ["src/a.ts"]).tier, "composes");
  assert.equal(pathFloor(["db/migrations/**"], ["db/migrations/2.sql"]).tier, "oneWayDoor");
});

test("verifier must finish with a verdict", async () => {
  const { ctx, lead, by } = await setup();
  const v = await spawn(ctx, { template: "verifier", handoff: "x", parentId: lead.id, startedBy: by });
  await assert.rejects(finish(ctx, v.id, "done", "looks fine"), /--verdict/);
});

test("composes: PR opens with the report, auto-merges after a verifier pass and green CI, and closes the task", async () => {
  const { repo, f, fg, ctx, ws, lead, by } = await setup();
  const pr = await openPr(ctx, fg.forge, lead.id, { title: "Quiz", body: "## What changed\nquiz", tier: "composes", why: "uses what exists" });
  assert.equal(pr.tier, "composes");
  assert.match(readFileSync(join(repo, "tasks/0001-quiz.md"), "utf8"), /PR https:\/\/gh\/pr\/7/);

  assert.equal(await checkPrs(ctx, fg.forge), 1);
  assert.ok(!fg.calls.includes("merge"));
  assert.ok(f.sent.some((s) => /no verifier has finished/.test(s.text)));

  const v = await spawn(ctx, { template: "verifier", handoff: "x", parentId: lead.id, startedBy: by });
  await finish(ctx, v.id, "done", "AC pass", "pass");
  fg.set({ ci: "pending" });
  await checkPrs(ctx, fg.forge);
  assert.ok(!fg.calls.includes("merge"));
  fg.set({ ci: "green" });
  await checkPrs(ctx, fg.forge); // merges
  assert.ok(fg.calls.includes("merge"));
  assert.equal(await checkPrs(ctx, fg.forge), 0); // sees MERGED, closes
  assert.equal(getRun(repo, lead.id).state, "done");
  assert.match(readFileSync(join(repo, "tasks/0001-quiz.md"), "utf8"), /Status: done/);
  assert.ok(getPr(repo, ws.key)?.closed);
  assert.ok((getWorkspace(repo, ws.key) as any).removed);
  assert.ok(readEvents(repo).some((e) => e.type === "merge.auto"));
  assert.ok(f.archived.includes("t1"));
});

test("a one-way-door path raises the tier; it never auto-merges and Olaf is told", async () => {
  const { repo, fg, ctx, ws, lead } = await setup({ risk: { oneWayDoor: ["src/quiz/**"] } });
  const pr = await openPr(ctx, fg.forge, lead.id, { title: "Quiz", body: "b", tier: "composes", why: "small" });
  assert.equal(pr.tier, "oneWayDoor");
  assert.match(pr.why, /raised/);
  await checkPrs(ctx, fg.forge);
  assert.ok(!fg.calls.includes("merge"));
  assert.match(readFileSync(join(repo, ".0xagent/inbox.jsonl"), "utf8"), /ready for your merge/);
  void ws;
});

test("red CI is sent to the lead once; files outside claims block auto-merge; closed PR fails the task", async () => {
  const { repo, f, fg, ctx, lead, by } = await setup();
  await openPr(ctx, fg.forge, lead.id, { title: "Quiz", body: "b", tier: "composes", why: "small" });
  const v = await spawn(ctx, { template: "verifier", handoff: "x", parentId: lead.id, startedBy: by });
  await finish(ctx, v.id, "done", "ok", "pass");
  fg.set({ ci: "red", failing: ["test"] });
  await checkPrs(ctx, fg.forge);
  await checkPrs(ctx, fg.forge);
  assert.equal(f.sent.filter((s) => /CI failed/.test(s.text)).length, 1);
  fg.set({ ci: "green", failing: [], files: ["src/quiz/a.ts", "README.md"] });
  await checkPrs(ctx, fg.forge);
  assert.ok(!fg.calls.includes("merge"));
  assert.ok(f.sent.some((s) => /outside the builders' claims/.test(s.text)));
  fg.set({ state: "CLOSED" });
  await checkPrs(ctx, fg.forge);
  assert.equal(getRun(repo, lead.id).state, "failed");
  assert.match(readFileSync(join(repo, "tasks/0001-quiz.md"), "utf8"), /Status: blocked/);
});

test("pr refuses a dirty worktree and a template without pr", async () => {
  const { fg, ctx, ws, lead, by } = await setup();
  writeFileSync(join(ws.worktree, "src/quiz/a.ts"), "dirty\n");
  await assert.rejects(openPr(ctx, fg.forge, lead.id, { title: "t", body: "b", tier: "composes", why: "w" }), /uncommitted/);
  const r = await spawn(ctx, { template: "researcher", handoff: "x", parentId: lead.id, startedBy: by });
  await assert.rejects(openPr(ctx, fg.forge, r.id, { title: "t", body: "b", tier: "composes", why: "w" }), /cannot open PRs/);
});
