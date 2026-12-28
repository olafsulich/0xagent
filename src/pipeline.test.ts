import { strict as assert } from "node:assert";
import { execFileSync, spawn as spawnProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { git, scratchRepo, TASK } from "./testkit.ts";
import { loadConfig, userConfigDir } from "./config.ts";
import { setDecider } from "./decider.ts";
import { deliver, inbox, noteDoor } from "./delivery.ts";
import { ciOf, github } from "./forge.ts";
import type { Forge, PrState } from "./forge.ts";
import { checkPrs, fullSha, getPr, heldPrs, holdPr, isFullSha, MAX_REVIEWS, MAX_TOTAL_REVIEWS, mergeManually, openPr, pathFloor, reviewAt, ruleOf, unholdPr } from "./pipeline.ts";
import { main as cli, useRuntime } from "./cli.ts";
import { finish, spawn } from "./runs.ts";
import type { Ctx } from "./runs.ts";
import type { Runtime } from "./runtime.ts";
import { getRun, listRuns, readEvents } from "./store.ts";
import { getWorkspace, openWorkspace } from "./workspace.ts";

function fakeForge() {
  const calls: string[] = [];
  const merged: string[] = []; // the sha each merge was pinned to
  let state: PrState = { number: 7, url: "https://gh/pr/7", state: "OPEN", mergedAt: null, ci: "green", failing: [], mergeable: true, files: ["src/quiz/a.ts"] };
  const forge: Forge = {
    name: "fake",
    push(_w, b) { calls.push(`push ${b}`); },
    openPr(o) { calls.push(`open ${o.title}`); state.files = o.body ? state.files : state.files; return { number: 7, url: "https://gh/pr/7" }; },
    updatePr() { calls.push("update"); },
    pr() { return state; },
    merge(_w, _n, sha) { calls.push("merge"); merged.push(sha); state = { ...state, state: "MERGED", mergedAt: "now" }; },
    comment(_w, _n, body) { calls.push(`comment ${body}`); },
  };
  return { forge, calls, merged, set: (s: Partial<PrState>) => { state = { ...state, ...s }; } };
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

test("verify ci-and-review: a composes PR merges after green CI and a review at its head, with no verifier", async () => {
  const { repo, ws, fg, ctx, lead } = await setup({ verify: "ci-and-review", merge: { composes: "auto-after-review", extends: "auto-after-review", oneWayDoor: "human" } });
  const pr = await openPr(ctx, fg.forge, lead.id, { title: "Quiz", body: "b", tier: "composes", why: "uses what exists" });
  fg.set({ head: pr.head });
  await checkPrs(ctx, fg.forge);
  assert.ok(!fg.calls.includes("merge"));
  const [r] = listRuns(repo).filter((x) => x.role === "reviewer");
  await finish(ctx, r.id, "done", "PASS", "pass");
  await checkPrs(ctx, fg.forge);
  assert.ok(fg.calls.includes("merge"));
  assert.match(getPr(repo, ws.key)!.notes.auto, /no verifier needed.*review passed/);
});

test("verify ci-and-review: a verifier that failed on the current build still holds the merge; a later build releases it", async () => {
  const { repo, ws, fg, ctx, lead, by } = await setup({ verify: "ci-and-review", merge: { composes: "auto-after-review", extends: "auto-after-review", oneWayDoor: "human" } });
  const v = await spawn(ctx, { template: "verifier", handoff: "x", parentId: lead.id, startedBy: by });
  await finish(ctx, v.id, "done", "parity off by 40px", "fail");
  const pr = await openPr(ctx, fg.forge, lead.id, { title: "Quiz", body: "b", tier: "composes", why: "uses what exists" });
  fg.set({ head: pr.head });
  const [r] = listRuns(repo).filter((x) => x.role === "reviewer");
  await finish(ctx, r.id, "done", "PASS", "pass");
  await checkPrs(ctx, fg.forge);
  assert.ok(!fg.calls.includes("merge"));
  const b = await spawn(ctx, { template: "builder", handoff: "fix", parentId: lead.id, claims: ["src/quiz/**"], startedBy: by });
  await new Promise((res) => setTimeout(res, 5));
  await finish(ctx, b.id, "done", "fixed");
  await checkPrs(ctx, fg.forge);
  assert.ok(fg.calls.includes("merge"));
  assert.ok(getPr(repo, ws.key));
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
  // a repair push while the review runs does not stop it: it finishes, and the next check reviews the new head
  writeFileSync(join(ws.worktree, "src/quiz/a.ts"), "c\n");
  git(ws.worktree, "commit", "-qam", "repair");
  const pr2 = await openPr(ctx, fg.forge, lead.id, { title: "Quiz", body: "b", tier: "extends", why: "changes behaviour" });
  assert.notEqual(getRun(repo, r1.id).state, "stopped");
  assert.equal(reviewers(repo).length, 1);
  await finish(ctx, r1.id, "done", "PASS", "pass");
  fg.set({ head: pr2.head });
  await checkPrs(ctx, fg.forge);
  const r2 = reviewers(repo).find((r) => r.id !== r1.id)!;
  await checkPrs(ctx, fg.forge);
  assert.ok(!fg.calls.includes("merge")); // r1's pass is for the old head; the new head's review is still running
  await finish(ctx, r2.id, "done", "PASS", "pass");
  await checkPrs(ctx, fg.forge);
  assert.ok(fg.calls.includes("merge"));
  assert.deepEqual(fg.merged, [pr2.head]);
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
  assert.match(readFileSync(join(repo, ".0xagent/runs", r2.id, "prompt.md"), "utf8"), /Round 2: FAIL 1 of 2 allowed so far, review 2 of at most 5/);
  await finish(ctx, r2.id, "done", "FAIL again", "fail");
  fg.set({ head: pr2.head });
  await checkPrs(ctx, fg.forge);
  await checkPrs(ctx, fg.forge);
  assert.equal(inboxText(repo).match(/failed review 2 times/g)?.length, 1);
  writeFileSync(join(ws.worktree, "src/quiz/a.ts"), "e\n");
  git(ws.worktree, "commit", "-qam", "third try");
  await openPr(ctx, fg.forge, lead.id, { title: "Quiz", body: "b", tier: "extends", why: "w" });
  assert.equal(reviewers(repo).length, 2);
  assert.match(inboxText(repo), /changed after its 2 failed reviews/);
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

// A `gh` on PATH that answers like GitHub and logs where it was run from, so the real adapter's cwd counts.
async function withGh<T>(pr: Record<string, unknown>, fn: (calls: () => string[]) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "0xa-gh-"));
  const log = join(dir, "calls");
  writeFileSync(join(dir, "pr.json"), JSON.stringify({ number: 7, url: "https://gh/pr/7", mergeable: "MERGEABLE", statusCheckRollup: [{ name: "t", status: "COMPLETED", conclusion: "SUCCESS" }], files: [{ path: "src/quiz/a.ts" }], ...pr }));
  writeFileSync(join(dir, "gh"), `#!/bin/sh\necho "$2 $(pwd -P)" >> '${log}'\nif [ "$2" = view ]; then cat '${join(dir, "pr.json")}'; fi\n`);
  chmodSync(join(dir, "gh"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${dir}:${path}`;
  try { return await fn(() => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [])); }
  finally { process.env.PATH = path; }
}

test("AC-T1: a merged PR whose worktree is gone closes normally, with gh run from the main checkout", async () => {
  const { repo, f, fg, ctx, ws, lead } = await setup();
  await openPr(ctx, fg.forge, lead.id, { title: "t", body: "b", tier: "composes", why: "w" });
  rmSync(ws.worktree, { recursive: true, force: true });
  await withGh({ state: "MERGED", mergedAt: "2026-12-13T00:00:00Z" }, async (calls) => {
    assert.equal(await checkPrs(ctx, github()), 0);
    assert.deepEqual(calls(), [`view ${realpathSync(repo)}`]);
  });
  assert.equal(readEvents(repo).filter((e) => e.type === "forge.error").length, 0);
  assert.equal(getRun(repo, lead.id).state, "done");
  assert.match(readFileSync(join(repo, "tasks/0001-quiz.md"), "utf8"), /Status: done/);
  assert.ok(getPr(repo, ws.key)?.closed);
  assert.ok((getWorkspace(repo, ws.key) as any).removed);
  assert.ok(f.archived.includes("t1"));
});

test("AC-T1: with the worktree gone, the review comment and the auto-merge run from the main checkout too", async () => {
  const { repo, fg, ctx, ws, lead, by } = await setup({ merge: { composes: "auto", extends: "auto-after-review", oneWayDoor: "human" } });
  const pr = await openPr(ctx, fg.forge, lead.id, { title: "t", body: "b", tier: "extends", why: "w" });
  const v = await spawn(ctx, { template: "verifier", handoff: "x", parentId: lead.id, startedBy: by });
  await finish(ctx, v.id, "done", "ok", "pass");
  await finish(ctx, reviewers(repo)[0].id, "done", "PASS", "pass");
  rmSync(ws.worktree, { recursive: true, force: true });
  await withGh({ state: "OPEN", headRefOid: pr.head }, async (calls) => {
    await checkPrs(ctx, github());
    const main = realpathSync(repo);
    assert.deepEqual(calls(), [`view ${main}`, `comment ${main}`, `merge ${main}`]);
  });
});

test("gh errors name the real cause: a missing directory, or a missing gh", () => {
  const gone = join(tmpdir(), "0xa-no-such-worktree");
  assert.throws(() => github().pr(gone, 7), new RegExp(`directory ${gone} does not exist`));
  const path = process.env.PATH;
  process.env.PATH = mkdtempSync(join(tmpdir(), "0xa-empty-"));
  try { assert.throws(() => github().pr(tmpdir(), 7), /spawnSync gh ENOENT/); }
  finally { process.env.PATH = path; }
});

// The decision model in live mode, sure that everything can wait for the digest.
async function withDigestModel<T>(fn: () => Promise<T>): Promise<T> {
  mkdirSync(userConfigDir(), { recursive: true });
  writeFileSync(join(userConfigDir(), "jev.key"), "sk-test\n");
  const real = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ answers: { q: { type: "choice", choice: "digest", confidence: 0.99, probabilities: { digest: 0.99 } } } }))) as typeof fetch;
  const cfg = loadConfig(scratchRepo());
  setDecider(cfg, { mode: "live" });
  try { return await fn(); }
  finally {
    globalThis.fetch = real;
    setDecider(cfg, { mode: undefined });
    writeFileSync(join(userConfigDir(), "jev.key"), "");
  }
}

test("AC-T2: five forge failures in a row for one PR are one alert per incident, past the decision model and a failed push", () => withDigestModel(async () => {
  const { repo, f, fg, ctx, ws, lead } = await setup();
  await openPr(ctx, fg.forge, lead.id, { title: "t", body: "b", tier: "composes", why: "w" });
  noteDoor(repo, { kind: "t3", threadId: "front" });
  // the model does turn an ordinary message into a digest line, which is never pushed
  assert.equal((await deliver(repo, f.rt, { kind: "tell", text: "an ordinary message" })).kind, "digest");

  let down = true;
  const forge: Forge = { ...fg.forge, pr: (w, n) => { if (down) throw new Error("Command failed: gh pr view 7\nHTTP 401: Bad credentials"); return fg.forge.pr(w, n); } };
  const ticks = async (n: number): Promise<void> => { for (let i = 0; i < n; i++) await checkPrs(ctx, forge); };
  const door = () => f.sent.filter((s) => s.threadId === "front");
  const told = () => inbox(repo).filter((i) => i.kind === "tell");

  await ticks(4);
  assert.equal(door().length + told().length, 0);
  await ticks(1);
  assert.equal(door().length, 1);
  assert.equal(told().length, 1);
  assert.match(door()[0].text, /tasks\/0001.*https:\/\/gh\/pr\/7.*5 times/s);
  assert.match(door()[0].text, /HTTP 401: Bad credentials/);
  await openPr(ctx, fg.forge, lead.id, { title: "t", body: "b", tier: "composes", why: "w" }); // a new `pr` call keeps the incident
  await ticks(20);
  assert.equal(door().length, 1);
  assert.equal(readEvents(repo).filter((e) => e.type === "stall").length, 1);
  assert.equal(readEvents(repo).filter((e) => e.type === "forge.error").length, 25);

  down = false;
  await ticks(1); // a successful read ends the incident
  down = true;
  await ticks(4);
  assert.equal(door().length, 1);
  // the push fails: the alert waits in the inbox, and is not sent again
  const send = f.rt.send;
  f.rt.send = async (h, text, d) => (h.threadId === "front" ? { delivered: false, error: "door closed" } : send(h, text, d));
  await ticks(10);
  assert.equal(told().length, 2);
  assert.equal(inbox(repo, { undelivered: true }).length, 1);
  assert.ok(!(getPr(repo, ws.key)!.notes && Object.keys(getPr(repo, ws.key)!.notes).some((k) => /^(ready|review-failed):/.test(k))));
}));

test("a PR that reads again does not overwrite a `pr` run while gh was running", async () => {
  const { repo, fg, ctx, ws, lead } = await setup();
  await openPr(ctx, fg.forge, lead.id, { title: "t", body: "b", tier: "composes", why: "w" });
  await checkPrs(ctx, { ...fg.forge, pr: () => { throw new Error("HTTP 502"); } });
  const file = join(repo, ".0xagent/prs", `${ws.key}.json`);
  await checkPrs(ctx, {
    ...fg.forge,
    pr: (w, n) => {
      writeFileSync(file, JSON.stringify({ ...getPr(repo, ws.key), head: "pushed-meanwhile" })); // what a `pr` call saves
      return { ...fg.forge.pr(w, n), mergeable: null };
    },
  });
  assert.equal(getPr(repo, ws.key)!.head, "pushed-meanwhile");
  assert.equal(getPr(repo, ws.key)!.forgeFails, undefined);
});

test("the path floor reads the PR's own diff: files that came in by merging main do not raise the tier", async () => {
  for (const remote of [false, true]) {
    const { repo, fg, ctx, ws, lead } = await setup({ risk: { oneWayDoor: ["db/migrations/**"] } });
    if (remote) {
      git(repo, "remote", "add", "origin", repo);
      git(repo, "fetch", "--quiet", "origin");
    }
    writeFileSync(join(repo, "db/migrations/2.sql"), "-- from another task\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "another task's migration");
    if (remote) git(repo, "fetch", "--quiet", "origin");
    git(ws.worktree, "merge", "--quiet", "--no-edit", remote ? "origin/main" : "main");
    const pr = await openPr(ctx, fg.forge, lead.id, { title: "t", body: "b", tier: "composes", why: "w" });
    assert.equal(pr.tier, "composes", remote ? "with origin/main" : "with local main");
    assert.equal(pr.floor, "composes");
  }
});

test("a file outside the claims asks for Olaf's merge once per head, not on every check", async () => {
  const { repo, ws, fg, ctx, lead, by } = await setup();
  await openPr(ctx, fg.forge, lead.id, { title: "t", body: "b", tier: "composes", why: "w" });
  const { holdLeadSummary } = await import("./pipeline.ts");
  assert.equal(holdLeadSummary(repo, ws.key, "Quiz renders."), "held");
  const v = await spawn(ctx, { template: "verifier", handoff: "x", parentId: lead.id, startedBy: by });
  await finish(ctx, v.id, "done", "ok", "pass");
  const asked = (): number => inboxText(repo).split("\n").filter((l) => l.includes("needs your merge")).length;
  fg.set({ files: ["src/quiz/a.ts", "README.md"], head: "aaa" });
  for (let i = 0; i < 3; i++) await checkPrs(ctx, fg.forge);
  assert.equal(asked(), 1);
  assert.match(inboxText(repo), /Quiz renders\./);
  assert.equal(holdLeadSummary(repo, ws.key, "late note"), "late", "the page about the PR went out");
  fg.set({ head: "bbb" });
  for (let i = 0; i < 2; i++) await checkPrs(ctx, fg.forge);
  assert.equal(asked(), 2);
});

const branchProject = { tasks: { source: "files", dir: "tasks", writes: "branch" } };
const PR = { title: "t", body: "b", tier: "composes" as const, why: "w", result: "AC-T1 · pass · x" };

test("branch mode: an answer arriving while `pr` pushes is committed only after the push, even a failed one", async () => {
  for (const fails of [false, true]) {
    const { repo, fg, ctx, ws, lead } = await setup(branchProject);
    const { taskSource } = await import("./tasks.ts");
    const src = taskSource(repo, ctx.cfg.project);
    let pushed = "";
    const forge: Forge = {
      ...fg.forge,
      push(w) {
        pushed = git(w, "rev-parse", "HEAD");
        src.comment("tasks/0001", "A (q1, t3): yes");
        assert.equal(git(w, "rev-parse", "HEAD"), pushed, "HEAD moved under the gate");
        if (fails) throw new Error("pre-push gate failed");
      },
    };
    if (fails) await assert.rejects(openPr(ctx, forge, lead.id, PR), /pre-push gate failed/);
    else assert.equal((await openPr(ctx, forge, lead.id, PR)).head, pushed, "the PR's head is what was pushed");
    assert.match(readFileSync(join(ws.worktree, "tasks/0001-quiz.md"), "utf8"), /A \(q1, t3\): yes/);
    assert.equal(git(ws.worktree, "status", "--porcelain"), "");
    assert.equal(src.local!.pending().length, 0);
  }
});

test("branch mode: `pr` does not start while another push of the task runs", async () => {
  const { repo, fg, ctx, ws, lead } = await setup(branchProject);
  // Held at the receiving end, with no hook: the `git push` process is the only sign of the push.
  const dir = mkdtempSync(join(tmpdir(), "0xa-gate-"));
  const receive = join(dir, "slow-receive");
  writeFileSync(receive, `#!/bin/sh\ntouch '${dir}/started'\nn=0\nwhile [ ! -f '${dir}/release' ] && [ $n -lt 1200 ]; do sleep 0.05; n=$((n+1)); done\nexec git-receive-pack "$@"\n`);
  chmodSync(receive, 0o755);
  git(dir, "init", "--quiet", "--bare", "remote.git");
  const push = spawnProcess("git", ["push", "--quiet", `--receive-pack=${receive}`, join(dir, "remote.git"), "HEAD:refs/heads/x"], { cwd: ws.worktree, stdio: "ignore" });
  const done = new Promise((resolve) => push.on("close", resolve));
  try {
    for (let i = 0; !existsSync(join(dir, "started")); i++) { assert.ok(i < 1200); await new Promise((r) => setTimeout(r, 25)); }
    const head = git(ws.worktree, "rev-parse", "HEAD");
    await assert.rejects(openPr(ctx, fg.forge, lead.id, PR), /a push is already running/);
    assert.equal(git(ws.worktree, "rev-parse", "HEAD"), head);
  } finally { writeFileSync(join(dir, "release"), ""); }
  await done;
  await openPr(ctx, fg.forge, lead.id, PR);
});

// ---- declarative policy, pinned merges, coverage, manual merge, hold ----

test("forge: merge runs gh pr merge with --match-head-commit <sha>, and pr reads the base branch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "0xa-gh-"));
  const log = join(dir, "args");
  writeFileSync(join(dir, "gh"), `#!/bin/sh\necho "$*" >> '${log}'\nif [ "$2" = view ]; then echo '{"number":7,"url":"u","state":"OPEN","mergeable":"MERGEABLE","files":[],"changedFiles":150,"headRefOid":"abc123","baseRefName":"trunk"}'; fi\n`);
  chmodSync(join(dir, "gh"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${dir}:${path}`;
  try {
    const s = github().pr(tmpdir(), 7);
    assert.equal(s.base, "trunk");
    assert.equal(s.head, "abc123");
    assert.equal(s.changedFiles, 150);
    github().merge(tmpdir(), 7, "abc123");
  } finally { process.env.PATH = path; }
  const calls = readFileSync(log, "utf8").trim().split("\n");
  assert.match(calls[0], /^pr view 7 --json .*baseRefName/);
  assert.equal(calls[1], "pr merge 7 --merge --match-head-commit abc123");
});

test("auto-merge is pinned to the head that was checked, and the event records it", async () => {
  const { repo, fg, ctx, lead, by } = await setup();
  const pr = await openPr(ctx, fg.forge, lead.id, { title: "Quiz", body: "b", tier: "composes", why: "small" });
  const v = await spawn(ctx, { template: "verifier", handoff: "x", parentId: lead.id, startedBy: by });
  await finish(ctx, v.id, "done", "ok", "pass");
  fg.set({ head: pr.head });
  await checkPrs(ctx, fg.forge);
  assert.deepEqual(fg.merged, [pr.head]);
  assert.equal((readEvents(repo).find((e) => e.type === "merge.auto")!.data as any).sha, pr.head);
});

test("mergeRules decide by the PR's base branch from the forge and its files; the flat map is the default", async () => {
  const rules = { risk: { oneWayDoor: ["src/quiz/**"] }, mergeRules: [{ branch: "stage", tier: "oneWayDoor", paths: ["src/quiz/**"], rule: "auto-after-review" }, { branch: "prod", rule: "human" }] };
  // one-way-door path on `stage`: relaxed to auto-after-review, so it merges after a review pass
  const a = await setup(rules);
  const pa = await openPr(a.ctx, a.fg.forge, a.lead.id, { title: "t", body: "b", tier: "composes", why: "w" });
  assert.equal(pa.tier, "oneWayDoor");
  assert.equal(pa.rule, "human"); // opened against the default branch, where no rule relaxes it
  const v = await spawn(a.ctx, { template: "verifier", handoff: "x", parentId: a.lead.id, startedBy: a.by });
  await finish(a.ctx, v.id, "done", "ok", "pass");
  a.fg.set({ head: pa.head, base: "stage" });
  await finish(a.ctx, reviewers(a.repo)[0].id, "done", "PASS", "pass");
  await checkPrs(a.ctx, a.fg.forge);
  assert.deepEqual(a.fg.merged, [pa.head]);
  // the same PR against `main` (no rule) and against `prod` (human for everything) never merges itself
  for (const base of ["main", "prod"]) {
    const b = await setup(rules);
    const pb = await openPr(b.ctx, b.fg.forge, b.lead.id, { title: "t", body: "b", tier: "composes", why: "w" });
    const vb = await spawn(b.ctx, { template: "verifier", handoff: "x", parentId: b.lead.id, startedBy: b.by });
    await finish(b.ctx, vb.id, "done", "ok", "pass");
    b.fg.set({ head: pb.head, base });
    await finish(b.ctx, reviewers(b.repo)[0].id, "done", "PASS", "pass");
    await checkPrs(b.ctx, b.fg.forge);
    assert.deepEqual(b.fg.merged, [], base);
  }
  // a composes PR on `prod` is human too, although the flat map says auto
  const c = await setup(rules);
  const pc = await openPr(c.ctx, c.fg.forge, c.lead.id, { title: "t", body: "b", tier: "composes", why: "w" });
  assert.equal(pc.tier, "oneWayDoor");
  const d = await setup({ mergeRules: [{ branch: "prod", rule: "human" }] });
  const pd = await openPr(d.ctx, d.fg.forge, d.lead.id, { title: "t", body: "b", tier: "composes", why: "w" });
  const vd = await spawn(d.ctx, { template: "verifier", handoff: "x", parentId: d.lead.id, startedBy: d.by });
  await finish(d.ctx, vd.id, "done", "ok", "pass");
  d.fg.set({ head: pd.head, base: "prod" });
  await checkPrs(d.ctx, d.fg.forge);
  assert.deepEqual(d.fg.merged, []);
  d.fg.set({ base: "main" });
  await checkPrs(d.ctx, d.fg.forge);
  assert.deepEqual(d.fg.merged, [pd.head]);
});

// A clean merge-in of the target into the task branch. The target lives in its own "origin" repo, as on a forge:
// the main checkout's own commits (task notes) are not the target.
const origins = new Map<string, string>();
function mergeInTarget(repo: string, ws: { worktree: string }, file = "db/migrations/1.sql"): string {
  let origin = origins.get(repo);
  if (!origin) {
    origin = mkdtempSync(join(tmpdir(), "0xa-origin-"));
    execFileSync("git", ["clone", "--quiet", repo, origin], { stdio: "ignore" });
    for (const [k, v] of [["user.email", "t@example.com"], ["user.name", "t"], ["commit.gpgsign", "false"]]) git(origin, "config", k, v);
    git(repo, "remote", "add", "origin", origin);
    origins.set(repo, origin);
  }
  writeFileSync(join(origin, file), `-- moved on trunk ${Date.now()}\n`);
  git(origin, "commit", "-qam", "trunk moved");
  git(ws.worktree, "fetch", "--quiet", "origin", "main");
  git(ws.worktree, "merge", "--quiet", "--no-edit", "FETCH_HEAD");
  return git(ws.worktree, "rev-parse", "HEAD");
}

test("a clean merge-in of the target keeps the review's coverage: no new reviewer, and the auto-merge goes ahead pinned to the new head", async () => {
  const { repo, fg, ctx, ws, lead, by } = await setup({ merge: { composes: "auto", extends: "auto-after-review", oneWayDoor: "human" } });
  const pr = await openPr(ctx, fg.forge, lead.id, { title: "t", body: "b", tier: "extends", why: "w" });
  const v = await spawn(ctx, { template: "verifier", handoff: "x", parentId: lead.id, startedBy: by });
  await finish(ctx, v.id, "done", "ok", "pass");
  await finish(ctx, reviewers(repo)[0].id, "done", "PASS", "pass");
  const H = mergeInTarget(repo, ws);
  assert.notEqual(H, pr.head);
  // the lead runs `pr` again after merging: no second reviewer
  const again = await openPr(ctx, fg.forge, lead.id, { title: "t", body: "b", tier: "extends", why: "w" });
  assert.equal(again.head, H);
  assert.equal(reviewers(repo).length, 1);
  fg.set({ head: H });
  await checkPrs(ctx, fg.forge);
  assert.deepEqual(fg.merged, [H]);
  assert.equal(getPr(repo, ws.key)!.covered?.by, pr.head);
  assert.ok(readEvents(repo).some((e) => e.type === "review.covered"));
  assert.match(getPr(repo, ws.key)!.notes.auto, /covers via/);
});

test("a head with extra code on top of the merge-in is not covered: it waits for its own review", async () => {
  const { repo, fg, ctx, ws, lead, by } = await setup({ merge: { composes: "auto", extends: "auto-after-review", oneWayDoor: "human" } });
  await openPr(ctx, fg.forge, lead.id, { title: "t", body: "b", tier: "extends", why: "w" });
  const v = await spawn(ctx, { template: "verifier", handoff: "x", parentId: lead.id, startedBy: by });
  await finish(ctx, v.id, "done", "ok", "pass");
  await finish(ctx, reviewers(repo)[0].id, "done", "PASS", "pass");
  mergeInTarget(repo, ws);
  writeFileSync(join(ws.worktree, "src/quiz/a.ts"), "sneaked in\n");
  git(ws.worktree, "commit", "-qam", "extra change after the merge-in");
  const H = git(ws.worktree, "rev-parse", "HEAD");
  fg.set({ head: H });
  await checkPrs(ctx, fg.forge);
  assert.deepEqual(fg.merged, []);
  assert.equal(getPr(repo, ws.key)!.covered, undefined);
  await openPr(ctx, fg.forge, lead.id, { title: "t", body: "b", tier: "extends", why: "w" });
  assert.equal(reviewers(repo).length, 2); // a fresh reviewer on the new head
});

const caller = { kind: "cli" as const, name: "cli" };

test("manual merge: pins the reviewed head, checks CI and mergeability, and writes an audit event", async () => {
  const { repo, fg, ctx, lead, ws } = await setup({ merge: { composes: "human", extends: "human", oneWayDoor: "human" } });
  const pr = await openPr(ctx, fg.forge, lead.id, { title: "t", body: "b", tier: "composes", why: "w" });
  fg.set({ head: pr.head, base: "main" });
  const bad = (reviewed: string, reason = "looked fine"): Promise<unknown> => Promise.resolve().then(() => mergeManually(ctx, fg.forge, "7", { reviewed, reason, by: caller }));
  await assert.rejects(bad(""), /needs --reviewed/);
  await assert.rejects(bad(pr.head!, "  "), /needs --reason/);
  await assert.rejects(bad("zzzzzzz"), /not a commit sha/);
  await assert.rejects(bad("0123456"), /not the head of PR #7/);
  await assert.rejects(bad(pr.head!.slice(0, 5)), /not a commit sha \(7 to 40/); // too short to be unambiguous
  await assert.rejects(Promise.resolve().then(() => mergeManually(ctx, fg.forge, "999", { reviewed: pr.head!, reason: "x", by: caller })), /no open PR for "999"/);
  for (const [state, why] of [[{ ci: "red", failing: ["lint"] }, /CI failed: lint/], [{ ci: "pending" }, /still running/], [{ mergeable: false }, /conflicts/], [{ mergeable: null }, /not computed/], [{ ci: "none" }, /no CI checks yet/]] as const) {
    fg.set({ ci: "green", mergeable: true, failing: [], ...state });
    await assert.rejects(bad(pr.head!), why);
  }
  assert.deepEqual(fg.merged, []);
  assert.ok(!readEvents(repo).some((e) => e.type === "merge.manual"));
  fg.set({ ci: "green", mergeable: true, failing: [] });
  const done = mergeManually(ctx, fg.forge, ws.taskRef, { reviewed: pr.head!.slice(0, 9).toUpperCase(), reason: "reviewed by hand", by: { kind: "door", name: "t3:thread-1" } });
  assert.equal(done.sha, pr.head);
  assert.deepEqual(fg.merged, [pr.head]); // the full sha, pinned
  const ev = readEvents(repo).find((e) => e.type === "merge.manual")!;
  assert.deepEqual({ ...(ev.data as any), ci: undefined, tier: undefined }, { pr: "https://gh/pr/7", number: 7, sha: pr.head, reason: "reviewed by hand", caller: { kind: "door", name: "t3:thread-1" }, ci: undefined, tier: undefined });
  assert.ok(ev.ts);
  assert.equal(ev.taskRef, "tasks/0001");
});

test("manual merge: no CI after the grace period counts as green, as for the watcher", async () => {
  const { fg, ctx, lead, ws, repo } = await setup();
  const pr = await openPr(ctx, fg.forge, lead.id, { title: "t", body: "b", tier: "composes", why: "w" });
  fg.set({ head: pr.head, ci: "none" });
  await assert.rejects(Promise.resolve().then(() => mergeManually(ctx, fg.forge, "7", { reviewed: pr.head!, reason: "x", by: caller })), /no CI checks yet/);
  const rec = getPr(repo, ws.key)!;
  writeFileSync(join(repo, ".0xagent/prs", `${ws.key}.json`), JSON.stringify({ ...rec, pushed: new Date(Date.now() - 20 * 60 * 1000).toISOString() }));
  mergeManually(ctx, fg.forge, "7", { reviewed: pr.head!, reason: "x", by: caller });
  assert.deepEqual(fg.merged, [pr.head]);
});

test("hold: a held PR is never auto-merged nor manually merged; unhold restores the policy; status lists it", async () => {
  const { repo, fg, ctx, lead, ws, by } = await setup();
  const pr = await openPr(ctx, fg.forge, lead.id, { title: "t", body: "b", tier: "composes", why: "w" });
  const v = await spawn(ctx, { template: "verifier", handoff: "x", parentId: lead.id, startedBy: by });
  await finish(ctx, v.id, "done", "ok", "pass");
  fg.set({ head: pr.head });
  await assert.rejects(Promise.resolve().then(() => holdPr(repo, "tasks/9999", { by: caller })), /no open PR/);
  const held = holdPr(repo, ws.taskRef, { reason: "wait for the copy review", by: caller });
  assert.equal(held.hold?.reason, "wait for the copy review");
  assert.deepEqual(heldPrs(repo).map((h) => h.taskRef), [ws.taskRef]);
  await checkPrs(ctx, fg.forge); // green CI, verifier passed, composes = auto
  assert.deepEqual(fg.merged, []);
  assert.ok(getPr(repo, ws.key)!.hold, "a watcher pass keeps the hold");
  await assert.rejects(Promise.resolve().then(() => mergeManually(ctx, fg.forge, "7", { reviewed: pr.head!, reason: "x", by: caller })), /is held \(wait for the copy review, by cli cli\); run unhold first/);
  const { was } = unholdPr(repo, "7", { by: caller });
  assert.equal(was?.reason, "wait for the copy review");
  assert.deepEqual(heldPrs(repo), []);
  await checkPrs(ctx, fg.forge);
  assert.deepEqual(fg.merged, [pr.head]);
  const types = readEvents(repo).map((e) => e.type);
  assert.ok(types.includes("pr.hold") && types.includes("pr.unhold"));
  assert.ok(types.indexOf("pr.hold") < types.indexOf("pr.unhold") && types.indexOf("pr.unhold") < types.indexOf("merge.auto"));
});

test("cli: merge, hold, unhold and status work end to end, with a non-zero exit (a thrown error) on a refusal", async () => {
  const { repo, f, fg, ctx, lead, ws } = await setup();
  const pr = await openPr(ctx, fg.forge, lead.id, { title: "t", body: "b", tier: "composes", why: "w" });
  fg.set({ head: pr.head, base: "main" });
  useRuntime(f.rt, fg.forge);
  const lines: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => { lines.push(a.join(" ")); };
  try {
    assert.equal(await cli(["hold", "7", "--reason", "wait for Olaf", "--cwd", repo]), 0);
    assert.equal(await cli(["status", "--cwd", repo]), 0);
    assert.ok(lines.some((l) => /^HELD tasks\/0001 https:\/\/gh\/pr\/7: wait for Olaf \(cli cli/.test(l)), lines.join("\n"));
    await assert.rejects(cli(["merge", "7", "--reviewed", pr.head!, "--reason", "ok", "--cwd", repo, "--no-watch"]), /is held/);
    assert.equal(await cli(["unhold", ws.taskRef, "--cwd", repo]), 0);
    await assert.rejects(cli(["merge", "7", "--reviewed", pr.head!, "--cwd", repo, "--no-watch"]), /needs --reason/);
    await assert.rejects(cli(["merge", "7", "--reviewed", "1234567", "--reason", "ok", "--cwd", repo, "--no-watch"]), /not the head/);
    assert.equal(await cli(["merge", "7", "--reviewed", pr.head!.slice(0, 8), "--reason", "ok", "--cwd", repo, "--no-watch"]), 0);
  } finally { console.log = log; useRuntime(null); }
  assert.deepEqual(fg.merged, [pr.head]);
  const ev = readEvents(repo).find((e) => e.type === "merge.manual")!;
  assert.equal((ev.data as any).caller.kind, "cli");
  assert.equal((ev.data as any).reason, "ok");
});

test("a file list the forge cut short fails closed: with path rules the PR is human, however the listed files match", async () => {
  const rules = { risk: { oneWayDoor: ["src/quiz/**"] }, mergeRules: [{ branch: "stage", tier: "oneWayDoor", paths: ["src/quiz/**"], rule: "auto-after-review" }] };
  const listed = Array.from({ length: 100 }, (_, i) => `src/quiz/f${i}.ts`);
  const project = loadConfig(scratchRepo({ "0xagent.json": JSON.stringify(rules) })).project;
  assert.equal(ruleOf(project, "oneWayDoor", "stage", { files: listed }), "auto-after-review"); // an unknown count is not a cut
  assert.equal(ruleOf(project, "oneWayDoor", "stage", { files: listed, changedFiles: 100 }), "auto-after-review");
  assert.equal(ruleOf(project, "oneWayDoor", "stage", { files: listed, changedFiles: 150 }), "human");
  // with no path-scoped rule the files cannot change the rule, so the default behaviour is kept
  const flat = loadConfig(scratchRepo({ "0xagent.json": JSON.stringify({ mergeRules: [{ branch: "stage", tier: "composes", rule: "auto-after-review" }] }) })).project;
  assert.equal(ruleOf(flat, "composes", "stage", { files: listed, changedFiles: 150 }), "auto-after-review");
  assert.equal(ruleOf(loadConfig(scratchRepo()).project, "composes", "main", { files: listed, changedFiles: 150 }), "auto");

  // end to end: the same PR merges after a review when the list is complete, never when 150 files changed and 100 are listed
  for (const [changedFiles, merges] of [[100, true], [150, false]] as const) {
    const t = await setup(rules);
    const pr = await openPr(t.ctx, t.fg.forge, t.lead.id, { title: "t", body: "b", tier: "composes", why: "w" });
    const v = await spawn(t.ctx, { template: "verifier", handoff: "x", parentId: t.lead.id, startedBy: t.by });
    await finish(t.ctx, v.id, "done", "ok", "pass");
    await finish(t.ctx, reviewers(t.repo)[0].id, "done", "PASS", "pass");
    t.fg.set({ head: pr.head, base: "stage", files: listed.map((f) => f), changedFiles });
    // the builders claim src/quiz/**, so the claims check passes for every listed file
    await checkPrs(t.ctx, t.fg.forge);
    assert.deepEqual(t.fg.merged, merges ? [pr.head] : [], `changedFiles ${changedFiles}`);
  }
});

test("cli: merge and unhold refuse a caller that is a run; the hold stays, nothing merges, nothing is logged; hold is allowed", async () => {
  const { repo, f, fg, ctx, lead, ws } = await setup();
  const pr = await openPr(ctx, fg.forge, lead.id, { title: "t", body: "b", tier: "composes", why: "w" });
  fg.set({ head: pr.head, base: "main" });
  useRuntime(f.rt, fg.forge);
  const log = console.log;
  console.log = () => {};
  try {
    assert.equal(await cli(["hold", "7", "--reason", "by a worker", "--run", lead.id, "--cwd", repo]), 0); // anyone may hold
    assert.equal(getPr(repo, ws.key)!.hold?.by.kind, "run");
    const before = readEvents(repo).length;
    await assert.rejects(cli(["unhold", "7", "--run", lead.id, "--cwd", repo]), /unhold is for Olaf.*not for a run/);
    await assert.rejects(cli(["merge", "7", "--reviewed", pr.head!, "--reason", "ok", "--run", lead.id, "--cwd", repo, "--no-watch"]), /merge is for Olaf.*not for a run/);
    assert.ok(getPr(repo, ws.key)!.hold, "the hold is still there");
    assert.deepEqual(fg.merged, []);
    assert.equal(readEvents(repo).length, before);
    assert.equal(await cli(["unhold", "7", "--cwd", repo]), 0); // Olaf, from the plain CLI
    assert.equal(getPr(repo, ws.key)!.hold, undefined);
  } finally { console.log = log; useRuntime(null); }
});

// ---- review beside CI, the failure budget and the total cap, full-sha binding ----

const push = (ws: { worktree: string }, text: string): void => {
  writeFileSync(join(ws.worktree, "src/quiz/a.ts"), `${text}\n`);
  git(ws.worktree, "commit", "-qam", text);
};
const ext = { title: "Quiz", body: "b", tier: "extends" as const, why: "w" };

test("a review starts in parallel with pending CI, and with no CI yet", async () => {
  for (const ci of ["pending", "none"] as const) {
    const { repo, fg, ctx, lead } = await setup();
    fg.set({ ci });
    await openPr(ctx, fg.forge, lead.id, ext);
    assert.equal(reviewers(repo).length, 1, `ci ${ci}`);
  }
});

test("no review starts on red CI at the head; it starts once CI is no longer red", async () => {
  const { repo, fg, ctx, ws, lead } = await setup();
  fg.set({ ci: "red", failing: ["test"] });
  const pr = await openPr(ctx, fg.forge, lead.id, ext);
  assert.equal(reviewers(repo).length, 0);
  await checkPrs(ctx, fg.forge);
  await checkPrs(ctx, fg.forge);
  assert.equal(reviewers(repo).length, 0); // still red: still deferred
  fg.set({ ci: "pending", failing: [] });
  await checkPrs(ctx, fg.forge);
  await checkPrs(ctx, fg.forge);
  const [rv] = reviewers(repo);
  assert.equal(reviewers(repo).length, 1); // started once
  assert.equal(getPr(repo, ws.key)!.reviews![0].sha, pr.head);
  assert.equal(rv.parentId, lead.id);
});

test("a forge that cannot be read when the PR opens does not defer the review", async () => {
  const { repo, fg, ctx, lead } = await setup();
  const real = fg.forge.pr;
  fg.forge.pr = () => { throw new Error("gh is down"); };
  await openPr(ctx, fg.forge, lead.id, ext);
  fg.forge.pr = real;
  assert.equal(reviewers(repo).length, 1);
});

test("red CI that turns up mid-review does not stop the review in flight", async () => {
  const { repo, f, fg, ctx, ws, lead } = await setup();
  fg.set({ ci: "pending" });
  const pr = await openPr(ctx, fg.forge, lead.id, ext);
  const [rv] = reviewers(repo);
  fg.set({ ci: "red", failing: ["test"], head: pr.head });
  await checkPrs(ctx, fg.forge);
  await checkPrs(ctx, fg.forge);
  assert.equal(getRun(repo, rv.id).state, "working");
  assert.equal(reviewers(repo).length, 1);
  assert.ok(f.sent.some((s) => /CI failed/.test(s.text))); // the lead is told, the reviewer is left alone
  await finish(ctx, rv.id, "done", "PASS", "pass");
  await checkPrs(ctx, fg.forge);
  assert.equal(reviewAt(repo, getPr(repo, ws.key)!, pr.head), "pass");
});

test("PASS verdicts do not use up MAX_REVIEWS: two passes on earlier heads still allow a third review", async () => {
  const { repo, ws, fg, ctx, lead } = await setup();
  for (const n of [1, 2]) {
    const pr = n === 1 ? await openPr(ctx, fg.forge, lead.id, ext) : (push(ws, `p${n}`), await openPr(ctx, fg.forge, lead.id, ext));
    await finish(ctx, reviewers(repo).at(-1)!.id, "done", "PASS", "pass");
    fg.set({ head: pr.head });
    await checkPrs(ctx, fg.forge);
  }
  push(ws, "p3");
  await openPr(ctx, fg.forge, lead.id, ext);
  assert.equal(reviewers(repo).length, 3);
  assert.match(readFileSync(join(repo, ".0xagent/runs", reviewers(repo)[2].id, "prompt.md"), "utf8"), /Round 3: FAIL 0 of 2 allowed so far, review 3 of at most 5/);
  assert.doesNotMatch(inboxText(repo), /changed after/);
});

test("the fail budget still stops at MAX_REVIEWS FAILs, even among passes, with a message about failed reviews", async () => {
  const { repo, ws, fg, ctx, lead } = await setup();
  const verdicts = ["pass", "fail", "fail"] as const;
  for (const [i, v] of verdicts.entries()) {
    if (i) push(ws, `v${i}`);
    await openPr(ctx, fg.forge, lead.id, ext);
    await finish(ctx, reviewers(repo).at(-1)!.id, "done", v.toUpperCase(), v);
  }
  assert.equal(MAX_REVIEWS, 2);
  push(ws, "again");
  await openPr(ctx, fg.forge, lead.id, ext);
  assert.equal(reviewers(repo).length, 3);
  assert.match(inboxText(repo), /changed after its 2 failed reviews/);
  assert.doesNotMatch(inboxText(repo), /finished reviews \(PASS and FAIL/);
});

test("MAX_TOTAL_REVIEWS stops further reviews after five verdicts and tells Olaf once per head", async () => {
  assert.equal(MAX_TOTAL_REVIEWS, 5);
  const { repo, ws, fg, ctx, lead } = await setup();
  for (let i = 0; i < MAX_TOTAL_REVIEWS; i++) {
    if (i) push(ws, `t${i}`);
    const pr = await openPr(ctx, fg.forge, lead.id, ext);
    await finish(ctx, reviewers(repo).at(-1)!.id, "done", "PASS", "pass");
    fg.set({ head: pr.head });
    await checkPrs(ctx, fg.forge);
  }
  assert.equal(reviewers(repo).length, 5);
  push(ws, "sixth");
  const six = await openPr(ctx, fg.forge, lead.id, ext);
  fg.set({ head: six.head });
  await checkPrs(ctx, fg.forge);
  await checkPrs(ctx, fg.forge);
  assert.equal(reviewers(repo).length, 5);
  assert.equal(inboxText(repo).match(/changed after 5 finished reviews/g)?.length, 1);
  assert.doesNotMatch(inboxText(repo), /failed reviews, so it needs/); // not the fail-cap text
  push(ws, "seventh");
  const seven = await openPr(ctx, fg.forge, lead.id, ext);
  fg.set({ head: seven.head });
  await checkPrs(ctx, fg.forge);
  assert.equal(reviewers(repo).length, 5);
  assert.equal(inboxText(repo).match(/changed after 5 finished reviews/g)?.length, 2); // once per head
});

test("a head that moves mid-review lets the review finish, then the next check reviews the new head", async () => {
  const { repo, ws, fg, ctx, lead } = await setup();
  const first = await openPr(ctx, fg.forge, lead.id, ext);
  const [r1] = reviewers(repo);
  push(ws, "moved");
  const moved = await openPr(ctx, fg.forge, lead.id, ext);
  assert.notEqual(moved.head, first.head);
  fg.set({ head: moved.head });
  await checkPrs(ctx, fg.forge);
  assert.equal(getRun(repo, r1.id).state, "working"); // not stopped
  assert.equal(reviewers(repo).length, 1); // and nothing started beside it
  await finish(ctx, r1.id, "done", "PASS", "pass");
  await checkPrs(ctx, fg.forge);
  await checkPrs(ctx, fg.forge);
  assert.equal(reviewers(repo).length, 2); // one follow-up, not one per pass
  const stored = getPr(repo, ws.key)!.reviews!;
  assert.deepEqual(stored.map((r) => r.sha), [first.head, moved.head]);
  assert.ok(stored.every((r) => /^[0-9a-f]{40}$/.test(r.sha)));
  assert.match(readFileSync(join(repo, ".0xagent/runs", reviewers(repo)[1].id, "prompt.md"), "utf8"), new RegExp(`at head ${moved.head}`));
});

test("a failed reviewer run without a verdict is not restarted on every pass", async () => {
  const { repo, fg, ctx, lead } = await setup();
  const pr = await openPr(ctx, fg.forge, lead.id, ext);
  await finish(ctx, reviewers(repo)[0].id, "failed", "crashed");
  fg.set({ head: pr.head });
  await checkPrs(ctx, fg.forge);
  await checkPrs(ctx, fg.forge);
  assert.equal(reviewers(repo).length, 1);
});

test("full sha: isFullSha and fullSha accept 40 hex characters only, and lowercase them", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  assert.ok(isFullSha(sha) && isFullSha(sha.toUpperCase()));
  for (const bad of ["", "0123456", sha.slice(0, 39), `${sha}0`, `${sha.slice(0, 39)}g`, undefined, null]) assert.equal(isFullSha(bad), false, String(bad));
  assert.equal(fullSha(sha.toUpperCase()), sha);
  assert.equal(fullSha("abc1234"), null);
});

test("full sha: verdicts and coverage bind to the exact 40-character head, never a prefix", async () => {
  const { repo, fg, ctx, ws, lead } = await setup();
  const pr = await openPr(ctx, fg.forge, lead.id, ext);
  await finish(ctx, reviewers(repo)[0].id, "done", "PASS", "pass");
  const rec = getPr(repo, ws.key)!;
  assert.equal(rec.reviews![0].sha, pr.head);
  assert.equal(rec.reviews![0].sha.length, 40);
  assert.equal(reviewAt(repo, rec, pr.head), "pass");
  assert.equal(reviewAt(repo, rec, pr.head!.toUpperCase()), "pass"); // the same commit, written in capitals
  assert.equal(reviewAt(repo, rec, pr.head!.slice(0, 7)), null); // a short sha is never a match
  assert.equal(reviewAt(repo, rec, pr.head!.slice(0, 39)), null);
  // a forge that reports a short head gets no review and no coverage, one event, and no throw
  push(ws, "x");
  fg.set({ head: "abc1234" });
  await checkPrs(ctx, fg.forge);
  await checkPrs(ctx, fg.forge);
  assert.equal(reviewers(repo).length, 1);
  assert.equal(readEvents(repo).filter((e) => e.type === "review.error" && /not a full 40-character/.test(String((e.data as any).error))).length, 1);
  assert.equal(getPr(repo, ws.key)!.covered, undefined);
});

test("full sha: a covered head is recorded with full shas", async () => {
  const { repo, fg, ctx, ws, lead } = await setup({ merge: { composes: "auto", extends: "auto-after-review", oneWayDoor: "human" } });
  const pr = await openPr(ctx, fg.forge, lead.id, ext);
  await finish(ctx, reviewers(repo)[0].id, "done", "PASS", "pass");
  const H = mergeInTarget(repo, ws);
  fg.set({ head: H.toUpperCase() }); // the forge's case does not matter
  await checkPrs(ctx, fg.forge);
  const c = getPr(repo, ws.key)!.covered!;
  assert.equal(c.head, H);
  assert.equal(c.by, pr.head);
  assert.ok(isFullSha(c.head) && isFullSha(c.by));
  assert.equal(reviewers(repo).length, 1);
});

test("review.failed.twice is emitted once per head across repeated checkPrs passes", async () => {
  const { repo, ws, fg, ctx, lead } = await setup();
  let pr = await openPr(ctx, fg.forge, lead.id, ext);
  await finish(ctx, reviewers(repo)[0].id, "done", "FAIL", "fail");
  push(ws, "repair");
  pr = await openPr(ctx, fg.forge, lead.id, ext);
  await finish(ctx, reviewers(repo)[1].id, "done", "FAIL again", "fail");
  fg.set({ head: pr.head });
  for (let i = 0; i < 4; i++) await checkPrs(ctx, fg.forge);
  const twice = () => readEvents(repo).filter((e) => e.type === "review.failed.twice");
  assert.equal(twice().length, 1);
  assert.equal(inboxText(repo).match(/failed review 2 times/g)?.length, 1);
});
