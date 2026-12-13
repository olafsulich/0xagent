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
import { getRun, listRuns, readEvents } from "./store.ts";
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
    comment(_w, _n, body) { calls.push(`comment ${body}`); },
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
    async closeWorkspace(id) { archived.push(`project:${id}`); },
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
  fg.set({ ci: "none" }); // just pushed: no checks registered yet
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

const inboxText = (repo: string): string => { try { return readFileSync(join(repo, ".0xagent/inbox.jsonl"), "utf8"); } catch { return ""; } };
const reviewers = (repo: string) => listRuns(repo).filter((r) => r.role === "reviewer");

test("a one-way-door path raises the tier; it is reviewed, never auto-merges, and Olaf is told once the review passed", async () => {
  const { repo, fg, ctx, lead } = await setup({ risk: { oneWayDoor: ["src/quiz/**"] } });
  const pr = await openPr(ctx, fg.forge, lead.id, { title: "Quiz", body: "b", tier: "composes", why: "small" });
  assert.equal(pr.tier, "oneWayDoor");
  assert.match(pr.why, /raised/);
  assert.doesNotMatch(inboxText(repo), /ready for your merge/); // not before the review
  const [rv] = reviewers(repo);
  assert.equal(rv.parentId, lead.id);
  await finish(ctx, rv.id, "done", "PASS abc", "pass");
  fg.set({ head: pr.head });
  await checkPrs(ctx, fg.forge);
  await checkPrs(ctx, fg.forge);
  assert.ok(!fg.calls.includes("merge"));
  assert.equal(inboxText(repo).match(/passed review and is ready for your merge/g)?.length, 1);
  assert.match(inboxText(repo), /Proof: verifier: no verifier has finished; review at [0-9a-f]{7}: pass/); // a decision page with its proof
  assert.match(inboxText(repo), /Links: https:\/\/gh\/pr\/7/);
  assert.equal(fg.calls.filter((c) => c.startsWith("comment") && /PASS/.test(c)).length, 1);
});

test("composes gets no reviewer", async () => {
  const { repo, fg, ctx, lead } = await setup();
  await openPr(ctx, fg.forge, lead.id, { title: "Quiz", body: "b", tier: "composes", why: "small" });
  assert.equal(reviewers(repo).length, 0);
});

test("auto-after-review: merges only after a review passed at the PR's head; a push makes it stale", async () => {
  const { repo, ws, fg, ctx, lead, by } = await setup({ merge: { composes: "auto", extends: "auto-after-review", oneWayDoor: "human" } });
  const pr = await openPr(ctx, fg.forge, lead.id, { title: "Quiz", body: "b", tier: "extends", why: "changes behaviour" });
  fg.set({ head: pr.head });
  const v = await spawn(ctx, { template: "verifier", handoff: "x", parentId: lead.id, startedBy: by });
  await finish(ctx, v.id, "done", "ok", "pass");
  await checkPrs(ctx, fg.forge);
  assert.ok(!fg.calls.includes("merge")); // the reviewer has not finished
  const [r1] = reviewers(repo);
  // a repair push before the review ends stops the stale reviewer and starts one on the new head
  writeFileSync(join(ws.worktree, "src/quiz/a.ts"), "c\n");
  git(ws.worktree, "commit", "-qam", "repair");
  const pr2 = await openPr(ctx, fg.forge, lead.id, { title: "Quiz", body: "b", tier: "extends", why: "changes behaviour" });
  assert.equal(getRun(repo, r1.id).state, "stopped");
  const r2 = reviewers(repo).find((r) => r.id !== r1.id)!;
  await finish(ctx, r2.id, "done", "PASS", "pass");
  fg.set({ head: pr.head }); // GitHub still shows the old head: the pass is for another commit
  await checkPrs(ctx, fg.forge);
  assert.ok(!fg.calls.includes("merge"));
  fg.set({ head: pr2.head });
  await checkPrs(ctx, fg.forge);
  assert.ok(fg.calls.includes("merge"));
  assert.match(getPr(repo, ws.key)!.notes.auto, /review passed/);
});

test("a FAIL goes to the lead; a second FAIL goes to Olaf; no third reviewer", async () => {
  const { repo, ws, f, fg, ctx, lead } = await setup();
  const pr = await openPr(ctx, fg.forge, lead.id, { title: "Quiz", body: "b", tier: "extends", why: "w" });
  const [r1] = reviewers(repo);
  await finish(ctx, r1.id, "done", "FAIL: AC-T1 not met (blocking)", "fail");
  assert.ok(f.sent.some((s) => s.threadId === "t1" && /reviewer\) done/.test(s.text) && /AC-T1 not met/.test(s.text)));
  fg.set({ head: pr.head });
  await checkPrs(ctx, fg.forge);
  assert.doesNotMatch(inboxText(repo), /failed review/); // one FAIL is the lead's to repair
  writeFileSync(join(ws.worktree, "src/quiz/a.ts"), "d\n");
  git(ws.worktree, "commit", "-qam", "repair");
  const pr2 = await openPr(ctx, fg.forge, lead.id, { title: "Quiz", body: "b", tier: "extends", why: "w" });
  const r2 = reviewers(repo).find((r) => r.id !== r1.id)!;
  assert.match(readFileSync(join(repo, ".0xagent/runs", r2.id, "prompt.md"), "utf8"), /Round 2 of 2/);
  await finish(ctx, r2.id, "done", "FAIL again", "fail");
  fg.set({ head: pr2.head });
  await checkPrs(ctx, fg.forge);
  await checkPrs(ctx, fg.forge);
  assert.equal(inboxText(repo).match(/failed review 2 times/g)?.length, 1);
  writeFileSync(join(ws.worktree, "src/quiz/a.ts"), "e\n");
  git(ws.worktree, "commit", "-qam", "third try");
  await openPr(ctx, fg.forge, lead.id, { title: "Quiz", body: "b", tier: "extends", why: "w" });
  assert.equal(reviewers(repo).length, 2);
  assert.match(inboxText(repo), /changed after its 2 reviews/);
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

test("branch-mode tasks: start and the done state are commits on the task branch, with the index regenerated", async () => {
  const project = { tasks: { source: "files", dir: "tasks", writes: "branch", index: "ls tasks > tasks/INDEX.md", check: "grep -q 'AC-T1 · pass' tasks/0001-quiz.md || { echo 'no Result row for AC-T1'; exit 1; }" } };
  const { repo, fg, ctx, ws, lead } = await setup(project);
  const { taskSource } = await import("./tasks.ts");
  taskSource(repo, ctx.cfg.project).start("tasks/0001", lead.id);
  assert.match(readFileSync(join(repo, "tasks/0001-quiz.md"), "utf8"), /Status: ready/); // main untouched
  assert.match(readFileSync(join(ws.worktree, "tasks/0001-quiz.md"), "utf8"), /Status: active/);
  await assert.rejects(openPr(ctx, fg.forge, lead.id, { title: "t", body: "b", tier: "composes", why: "w" }), /--result-file/);
  await assert.rejects(openPr(ctx, fg.forge, lead.id, { title: "t", body: "b", tier: "composes", why: "w", result: "| AC-T1 | table |" }), /no Result row for AC-T1/);
  assert.ok(!fg.calls.some((c) => c.startsWith("push")));
    await openPr(ctx, fg.forge, lead.id, { title: "t", body: "b", tier: "composes", why: "w", result: "AC-T1 · pass · quiz.test.ts" });
  const onBranch = readFileSync(join(ws.worktree, "tasks/0001-quiz.md"), "utf8");
  assert.match(onBranch, /Status: done/);
  assert.match(onBranch, /## Result\n\nAC-T1 · pass/);
  await openPr(ctx, fg.forge, lead.id, { title: "t", body: "b", tier: "composes", why: "w", result: "AC-T1 · pass · quiz.test.ts (rerun)" });
  const again = readFileSync(join(ws.worktree, "tasks/0001-quiz.md"), "utf8");
  assert.equal(again.match(/AC-T1 · pass/g)?.length, 1);
  assert.match(again, /\(rerun\)/);
  assert.match(git(ws.worktree, "log", "--format=%s", "-3"), /0001: done\n0001: active|0001: done/);
  assert.match(git(ws.worktree, "log", "--stat", "--format=%s", "-4"), /INDEX\.md/);
  assert.equal(git(ws.worktree, "status", "--porcelain"), "");
  // the task folder never blocks auto-merge
  fg.set({ files: ["src/quiz/a.ts", "tasks/0001-quiz.md", "tasks/INDEX.md"] });
  const { finish: fin, spawn: sp } = await import("./runs.ts");
  const v = await sp(ctx, { template: "verifier", handoff: "x", parentId: lead.id, startedBy: { kind: "run", name: lead.id } });
  await fin(ctx, v.id, "done", "ok", "pass");
  await checkPrs(ctx, fg.forge);
  assert.ok(fg.calls.includes("merge"));
});

test("branch mode: pr merges the base in and regenerates a conflicting index instead of hand-merging it", async () => {
  const project = { tasks: { source: "files", dir: "tasks", writes: "branch", index: "ls tasks | sort > tasks/INDEX.md" } };
  const { repo, fg, ctx, ws, lead } = await setup(project);
  const { taskSource } = await import("./tasks.ts");
  taskSource(repo, ctx.cfg.project).start("tasks/0001", lead.id); // branch writes INDEX.md
  // main moves on: another task lands and regenerates the index differently
  writeFileSync(join(repo, "tasks/0002-other.md"), "# Other\n\nStatus: done\n");
  writeFileSync(join(repo, "tasks/INDEX.md"), "something else\n");
  git(repo, "add", "-A"); git(repo, "commit", "-qm", "other task");
  git(ws.worktree, "remote", "add", "origin", repo);
  await openPr(ctx, fg.forge, lead.id, { title: "t", body: "b", tier: "composes", why: "w", result: "AC-T1 · pass · x" });
  assert.equal(readFileSync(join(ws.worktree, "tasks/INDEX.md"), "utf8"), "0001-quiz.md\n0002-other.md\nINDEX.md\n");
  assert.equal(git(ws.worktree, "status", "--porcelain"), "");
  assert.match(git(ws.worktree, "log", "--format=%s", "-5"), /Merge/);
});

test("a lead cannot finish done while its PR is open; a PR note wakes a lead that finished anyway", async () => {
  const { repo, f, fg, ctx, lead } = await setup();
  await openPr(ctx, fg.forge, lead.id, { title: "t", body: "b", tier: "composes", why: "w" });
  await assert.rejects(finish(ctx, lead.id, "done", "PR opened"), /PR is open/);
  const { setRunState } = await import("./store.ts");
  setRunState(repo, lead.id, "done", { result: "PR opened" }); // as before the guard
  fg.set({ ci: "red", failing: ["verify"] });
  await checkPrs(ctx, fg.forge);
  assert.equal(getRun(repo, lead.id).state, "working");
  assert.ok(f.sent.some((s) => s.threadId === "t1" && /CI failed/.test(s.text)));
});

test("a second conflict after one was resolved is reported again", async () => {
  const { f, fg, ctx, lead } = await setup();
  await openPr(ctx, fg.forge, lead.id, { title: "t", body: "b", tier: "extends", why: "w" });
  fg.set({ mergeable: false });
  await checkPrs(ctx, fg.forge);
  fg.set({ mergeable: true });
  await checkPrs(ctx, fg.forge);
  fg.set({ mergeable: false });
  await checkPrs(ctx, fg.forge);
  assert.equal(f.sent.filter((s) => /conflicts with its base/.test(s.text)).length, 2);
});

test("a merged task archives its T3 project too, keeping the threads", async () => {
  const { f, fg, ctx, lead } = await setup();
  await openPr(ctx, fg.forge, lead.id, { title: "t", body: "b", tier: "extends", why: "w" });
  fg.set({ state: "MERGED", mergedAt: "now" });
  await checkPrs(ctx, fg.forge);
  assert.ok(f.archived.includes("project:p1"));
});

test("one message per task: a lead's outcome while its PR is open opens the pipeline's page, or rides on the auto-merge", async () => {
  const { holdLeadSummary } = await import("./pipeline.ts");
  // human merge after review: the summary opens the "ready for your merge" page
  {
    const { repo, fg, ctx, lead, ws } = await setup({ risk: { oneWayDoor: ["src/quiz/**"] } });
    const pr = await openPr(ctx, fg.forge, lead.id, { title: "Quiz", body: "b", tier: "extends", why: "w" });
    assert.equal(holdLeadSummary(repo, ws.key, "Quiz renders; 2 follow-ups listed in the PR."), "held");
    const [rv] = reviewers(repo);
    await finish(ctx, rv.id, "done", "PASS", "pass");
    fg.set({ head: pr.head });
    await checkPrs(ctx, fg.forge);
    const lines = inboxText(repo).trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(lines.filter((l) => l.kind === "tell").length, 1);
    assert.match(lines[0].text, /^tasks\/0001: Quiz renders; 2 follow-ups listed in the PR\.\nPR for tasks\/0001 passed review/);
    assert.equal(holdLeadSummary(repo, ws.key, "late note"), "late");
  }
  // auto-merge: no page; the summary is one digest line when the PR merges
  {
    const { repo, fg, ctx, lead, ws, by } = await setup();
    await openPr(ctx, fg.forge, lead.id, { title: "Quiz", body: "b", tier: "composes", why: "w" });
    holdLeadSummary(repo, ws.key, "Quiz renders.");
    const v = await spawn(ctx, { template: "verifier", handoff: "x", parentId: lead.id, startedBy: by });
    await finish(ctx, v.id, "done", "ok", "pass");
    await checkPrs(ctx, fg.forge);
    await checkPrs(ctx, fg.forge);
    const tells = inboxText(repo).trim().split("\n").map((l) => JSON.parse(l)).filter((l) => l.kind === "digest" && /done/.test(l.text));
    assert.equal(tells.length, 1);
    assert.match(tells[0].text, /tasks\/0001 done: PR #7 merged https:\/\/gh\/pr\/7\nSince the lead's note below, another verifier ran\. verifier: pass\.\nThe lead's earlier note: Quiz renders\./);
  }
});
