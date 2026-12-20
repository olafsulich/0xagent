import "./testkit.ts";
import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { scratchRepo, TASK } from "./testkit.ts";
import { auditTasks, findingsOf, renderAudit, repeated, reviewFindings } from "./audit.ts";
import { emit, getAsk, listAsks, saveRun } from "./store.ts";
import type { Run } from "./store.ts";
import { main as cli } from "./cli.ts";

const WEEK = 7 * 24 * 3600 * 1000;

function run(repo: string, id: string, taskRef: string, role: string, o: Partial<Run> = {}): Run {
  const r = { id, template: role, role, modelClass: "strong", taskRef, depth: role === "lead" ? 1 : 2, state: "done", claims: [], workspace: taskRef, created: new Date(Date.now() - 3600000).toISOString(), updated: new Date().toISOString(), stamp: { layers: [], runtime: "t3", provider: "claude", model: `m-${role}`, modelSource: "x", tool: "t", startedBy: { kind: "cli", name: "t" } }, ...o } as Run;
  saveRun(repo, r);
  return r;
}

function review(repo: string, id: string, taskRef: string, text: string): void {
  const file = join(repo, ".0xagent/runs", id, "result.md");
  mkdirSync(join(repo, ".0xagent/runs", id), { recursive: true });
  writeFileSync(file, text);
  run(repo, id, taskRef, "reviewer", { verdict: "fail", result: file });
}

test("audit: rounds per task, merges, and asks; findings are bullets, nits are not blocking", () => {
  const repo = scratchRepo();
  run(repo, "l1", "tasks/0001", "lead");
  run(repo, "v1", "tasks/0001", "verifier");
  run(repo, "v2", "tasks/0001", "verifier");
  run(repo, "b1", "tasks/0001", "builder", { state: "failed", created: new Date(Date.now() - 7200000).toISOString() });
  emit(repo, { type: "pr.opened", taskRef: "tasks/0001" });
  emit(repo, { type: "pr.ci", taskRef: "tasks/0001" });
  emit(repo, { type: "merge.auto", taskRef: "tasks/0001" });
  emit(repo, { type: "task.done", taskRef: "tasks/0001" });
  const [a] = auditTasks(repo, WEEK);
  assert.equal(a.taskRef, "tasks/0001");
  assert.equal(a.closed, "done");
  assert.equal(a.verifierRounds, 2);
  assert.equal(a.ciRed, 1);
  assert.equal(a.failedRuns, 1);
  assert.equal(a.merge, "auto");
  assert.match(renderAudit(repo, WEEK), /1 tasks: 1 done[\s\S]*\| tasks\/0001 \|/);
  run(repo, "b2", "tasks/0001", "builder", { created: new Date(Date.now() - 1800000).toISOString(), resumes: 2 });
  const [b] = auditTasks(repo, WEEK);
  assert.equal(b.respawned, 1, "a builder started after the first verifier is a fresh fix round");
  assert.equal(b.resumed, 2);
  assert.match(renderAudit(repo, WEEK), /Builders: 2 sessions for 1 tasks \(2\.0 per task\); fix rounds in a fresh builder: 1, resumed in the same session: 2\./);
  assert.deepEqual(findingsOf("FAIL abc1234\n- blocking: the quiz route returns the answer key to the client (apps/api/quiz.ts:12)\n- nit: rename the helper for clarity please"), [
    { text: "blocking: the quiz route returns the answer key to the client (apps/api/quiz.ts:12)", blocking: true },
    { text: "nit: rename the helper for clarity please", blocking: false },
  ]);
});

test("audit --propose: a finding repeated across tasks becomes one page; Olaf's answer files the task", async () => {
  const repo = scratchRepo({ "tasks/0001-a.md": TASK });
  review(repo, "rv1", "tasks/0001", "FAIL\n- blocking: error responses leak the internal stack trace to the client in apps/api/a.ts:3\n");
  review(repo, "rv2", "tasks/0002", "FAIL\n- blocking: the error response leaks an internal stack trace to the client (apps/api/b.ts:9)\n");
  review(repo, "rv3", "tasks/0003", "FAIL\n- blocking: the migration drops a column without a backfill plan\n");
  const groups = repeated(reviewFindings(repo, WEEK));
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].map((f) => f.taskRef).sort(), ["tasks/0001", "tasks/0002"]);
  assert.equal(await cli(["audit", "--propose", "--cwd", repo]), 0);
  assert.ok(existsSync(join(repo, ".0xagent/audits", `${new Date().toISOString().slice(0, 10)}.md`)));
  const [q] = listAsks(repo, { status: "open" });
  assert.match(q.question, /stack trace/);
  assert.match(readFileSync(join(repo, ".0xagent/inbox.jsonl"), "utf8"), /Weekly audit[\s\S]*1a\) a house rule[\s\S]*1b\) a deterministic check .*\(recommended\)/);
  assert.equal(await cli(["audit", "--propose", "--cwd", repo]), 0);
  assert.equal(listAsks(repo, {}).length, 1, "proposed once");
  const page = /answer (p\d\w+)/.exec(readFileSync(join(repo, ".0xagent/inbox.jsonl"), "utf8"))![1];
  assert.equal(await cli(["answer", page, "1b", "--cwd", repo]), 0);
  assert.match(getAsk(repo, q.id).answer ?? "", /^c\)/);
  const created = readFileSync(join(repo, ".0xagent/events.jsonl"), "utf8").split("\n").filter((l) => l.includes('"task.created"')).map((l) => JSON.parse(l));
  assert.equal(created.length, 1);
  assert.match(created[0].data.title, /^Check: blocking: error responses leak/);
  assert.ok(readdirSync(join(repo, "tasks")).some((f) => f.startsWith(`${created[0].taskRef.split("/")[1]}-check-`)));
});
