import "./testkit.ts";
import { strict as assert } from "node:assert";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { git, scratchRepo } from "./testkit.ts";
import { DEFAULTS, loadConfig } from "./config.ts";
import { chooseLane, lightDiffProblem } from "./lane.ts";
import type { Forge, PrState } from "./forge.ts";
import { checkPrs, getPr, openPr } from "./pipeline.ts";
import type { Ctx } from "./runs.ts";
import type { Runtime } from "./runtime.ts";
import { getRun, listRuns, readEvents } from "./store.ts";
import { escalate, startTask } from "./start.ts";
import { getWorkspace } from "./workspace.ts";
import { main as cli, useRuntime } from "./cli.ts";

const P = DEFAULTS;
const task = (header: string, title = "Docs say what the quiz does"): string => `# ${title}\n\nStatus: ready\nKind: trivial\n${header}\nCreated: 2026-12-20\nUpdated: 2026-12-20\n\n## What\n\nFix the docs.\n\n## Done when\n\n- AC-T1 the docs say it.\n`;

test("lane: light only when the task asks for it and every declared path is a light path", () => {
  assert.equal(chooseLane(P, task("Lane: light\nPaths: docs/adr/0003-quiz.md, README.md")).lane, "light");
  assert.deepEqual(chooseLane(P, task("Lane: light\nPaths: docs/adr/0003-quiz.md, README.md")).claims, ["docs/adr/0003-quiz.md", "README.md"]);
  assert.equal(chooseLane(P, task("Paths: docs/a.md")).lane, "full", "no opt-in, no light lane");
  assert.equal(chooseLane(P, task("Paths: docs/a.md"), "light").lane, "light", "--lane light opts in");
  assert.equal(chooseLane(P, task("Lane: light\nPaths: docs/a.md"), "full").lane, "full", "--lane full wins");
  assert.match(chooseLane(P, task("Lane: light")).why, /must declare its Paths/);
  assert.match(chooseLane(P, task("Lane: light\nPaths: docs/a.md, src/quiz/a.ts")).why, /not light.*src\/quiz\/a\.ts/);
  assert.equal(chooseLane(P, task("Lane: light\nPaths: docs/**")).lane, "full", "a broad glob is not provably prose");
  assert.equal(chooseLane(P, task("Lane: light\nPaths: AGENTS.md")).lane, "full", "agent instructions are excluded");
  assert.equal(chooseLane(P, task("Lane: light\nPaths: .github/workflows/README.md")).lane, "full");
  assert.throws(() => chooseLane(P, task("Paths: a.md"), "fast"), /use light or full/);
});

test("lane: the light diff stays in light paths, in the task's Paths and under the line limit", () => {
  const claims = ["docs/a.md", "tasks/0001-a.md"];
  assert.equal(lightDiffProblem(P, claims, ["docs/a.md"], 10), null);
  assert.match(lightDiffProblem(P, claims, ["docs/a.md", "src/a.ts"], 10)!, /not light: src\/a\.ts/);
  assert.match(lightDiffProblem(P, claims, ["docs/b.md"], 10)!, /outside the task's Paths: docs\/b\.md/);
  assert.match(lightDiffProblem(P, claims, ["docs/a.md"], P.light.maxLines + 1)!, /over the light limit/);
  assert.equal(lightDiffProblem(P, ["docs/a.md"], ["docs/a.md", "tasks/0001-a.md"], 10, ["tasks/**"]), null, "0xagent's own task-file writes do not count");
});

function fakes() {
  const started: { title: string; model: string; prompt: string }[] = [];
  const sent: { threadId: string; text: string }[] = [];
  let n = 0;
  const rt: Runtime = {
    name: "t3",
    async reachable() { return { ok: true, why: "" }; },
    async openWorkspace() { return { projectId: "p1" }; },
    async start(o) { started.push(o); return { runtime: "t3", threadId: `t${++n}`, projectId: "p1" }; },
    async send(h, text) { sent.push({ threadId: h.threadId, text }); return { delivered: true }; },
    async status() { return { state: "settled", link: null }; },
    async events(_ids, cursor) { return { events: [], cursor }; },
    async stop() {},
    async archive() {},
  };
  const calls: string[] = [];
  let state: PrState = { number: 9, url: "https://gh/pr/9", state: "OPEN", mergedAt: null, ci: "green", failing: [], mergeable: true, files: ["docs/quiz.md"] };
  const forge: Forge = {
    name: "fake",
    push(_w, b) { calls.push(`push ${b}`); },
    openPr(o) { calls.push(`open ${o.title}`); return { number: 9, url: "https://gh/pr/9" }; },
    updatePr() { calls.push("update"); },
    pr() { return state; },
    merge() { calls.push("merge"); state = { ...state, state: "MERGED", mergedAt: "now" }; },
    comment(_w, _n, body) { calls.push(`comment ${body}`); },
  };
  return { rt, started, sent, forge, calls, set: (s: Partial<PrState>) => { state = { ...state, ...s }; } };
}

async function lightTask(header: string, project: Record<string, unknown> = {}) {
  const repo = scratchRepo({ "tasks/0001-docs.md": task(header), "docs/quiz.md": "old\n", "src/quiz/a.ts": "a\n", "db/migrations/README.md": "old\n", "0xagent.json": JSON.stringify(project) });
  const f = fakes();
  const ctx: Ctx = { main: repo, cfg: loadConfig(repo), runtime: f.rt, memMb: () => 9000, procs: () => [], forge: f.forge };
  const run = await startTask(ctx, "tasks/0001");
  const ws = getWorkspace(repo, run.workspace!)!;
  return { repo, f, ctx, run, ws };
}

const edit = (ws: { worktree: string }, file: string, text: string): void => { writeFileSync(join(ws.worktree, file), text); git(ws.worktree, "add", "-A"); git(ws.worktree, "commit", "-qm", `edit ${file}`); };
const aged = (ctx: Ctx, ws: { key: string }): void => { const pr = getPr(ctx.main, ws.key)!; pr.pushed = "2020-01-01T00:00:00Z"; writeFileSync(join(ctx.main, ".0xagent/prs", `${ws.key}.json`), JSON.stringify(pr)); };

test("light lane: one fast agent claims the task's Paths, opens the PR with no verifier, and it auto-merges on green CI", async () => {
  const { repo, f, ctx, run, ws } = await lightTask("Lane: light\nPaths: docs/quiz.md");
  assert.equal(run.template, "light");
  assert.equal(run.depth, 1);
  assert.deepEqual(run.claims, ["docs/quiz.md"]);
  assert.equal(f.started[0].model, "claude-sonnet-5-5");
  assert.match(f.started[0].prompt, /Light lane: Lane: light and every path is a light path/);
  assert.ok(readEvents(repo).some((e) => e.type === "task.lane" && e.data?.lane === "light"));
  edit(ws, "docs/quiz.md", "new\n");
  const pr = await openPr(ctx, f.forge, run.id, { title: "Docs", body: "docs", tier: "extends", why: "asked for more" });
  assert.equal(pr.tier, "composes", "a light run's tier is the path floor's, not its own");
  assert.match(pr.why, /light lane/);
  assert.equal(listRuns(repo).filter((r) => r.role === "reviewer").length, 0);
  aged(ctx, ws);
  await checkPrs(ctx, f.forge);
  assert.ok(f.calls.includes("merge"), "no verifier needed: CI is the gate");
  assert.match(getPr(repo, ws.key)!.notes.auto ?? "", /light lane/);
});

test("light lane: a diff that is not light is refused at pr; escalate hands the task and branch to a full lead", async () => {
  const { repo, f, ctx, run, ws } = await lightTask("Lane: light\nPaths: docs/quiz.md");
  edit(ws, "src/quiz/a.ts", "b\n");
  await assert.rejects(openPr(ctx, f.forge, run.id, { title: "x", body: "x", tier: "composes", why: "x" }), /not light \(files that are not light: src\/quiz\/a\.ts\)[\s\S]*escalate/);
  assert.equal(f.calls.length, 0, "nothing pushed");
  const lead = await escalate(ctx, run.id, "the docs need a code change too.");
  assert.equal(lead.template, "lead");
  assert.equal(lead.workspace, ws.key);
  assert.equal(getRun(repo, run.id).state, "done");
  assert.match(f.started.at(-1)!.prompt, /light run .* handed it to you: the docs need a code change too\./);
  assert.ok(readEvents(repo).some((e) => e.type === "task.lane" && e.data?.lane === "full" && /escalated/.test(String(e.data?.why))));
  await assert.rejects(escalate(ctx, lead.id, "x"), /escalate is for a light run/);
});

test("light lane: a one-way-door path still gets a reviewer and Olaf's merge; an escalated open PR follows the new lead", async () => {
  const { repo, f, ctx, run, ws } = await lightTask("Lane: light\nPaths: db/migrations/README.md", { risk: { oneWayDoor: ["db/migrations/**"] } });
  edit(ws, "db/migrations/README.md", "new\n");
  const pr = await openPr(ctx, f.forge, run.id, { title: "Docs", body: "docs", tier: "composes", why: "docs" });
  assert.equal(pr.tier, "oneWayDoor");
  const reviewer = listRuns(repo).find((r) => r.role === "reviewer");
  assert.ok(reviewer, "the reviewer starts under the light run");
  assert.equal(reviewer.parentId, run.id);
  const lead = await escalate(ctx, run.id, "needs a schema change");
  assert.equal(getPr(repo, ws.key)!.leadId, lead.id);
  assert.equal(getRun(repo, reviewer.id).state, "stopped");
});

test("light lane: no opt-in or a heavy path starts the full lead; cli task start --lane light opts in", async () => {
  const full = await lightTask("Paths: docs/quiz.md");
  assert.equal(full.run.template, "lead");
  const heavy = await lightTask("Lane: light\nPaths: docs/quiz.md, src/quiz/a.ts");
  assert.equal(heavy.run.template, "lead");
  assert.ok(readEvents(heavy.repo).some((e) => e.type === "task.lane" && /src\/quiz\/a\.ts/.test(String(e.data?.why))));
  const repo = scratchRepo({ "tasks/0001-docs.md": task("Paths: docs/quiz.md"), "docs/quiz.md": "old\n" });
  const f = fakes();
  useRuntime(f.rt, null);
  try {
    assert.equal(await cli(["task", "start", "tasks/0001", "--lane", "light", "--no-watch", "--cwd", repo]), 0);
  } finally { useRuntime(null); }
  assert.equal(listRuns(repo)[0].template, "light");
});
