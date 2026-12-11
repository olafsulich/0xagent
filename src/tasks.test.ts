import "./testkit.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { appendToSection, LocalTasks, setHeader } from "./tasks.ts";
import { git, scratchRepo, TASK } from "./testkit.ts";
import { saveRun } from "./store.ts";
import { parseOrigin } from "./cli.ts";

const CLI = fileURLToPath(new URL("./cli.ts", import.meta.url));
const cli = (cwd: string, ...args: string[]): string => execFileSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: process.env });

test("text edits: set and add header keys, append to a section or create it", () => {
  assert.match(setHeader(TASK, "Status", "active"), /^Status: active$/m);
  assert.match(setHeader(TASK, "Owner", "0xagent:r1"), /Updated: 2026-12-01\nOwner: 0xagent:r1/);
  const a = appendToSection(TASK, "Notes", "Q1: x");
  assert.match(a, /## Notes\n\nQ1: x\n$/);
  assert.match(appendToSection(a, "Notes", "A1: y"), /Q1: x\nA1: y\n$/);
  assert.match(appendToSection(TASK, "What", "More."), /Show the quiz\.\nMore\.\n\n## Done when/);
});

test("local tasks: get, list, start, comment and finish are committed straight to main, one file per commit", () => {
  const repo = scratchRepo({ "tasks/0001-quiz.md": TASK, "other.txt": "x" });
  writeFileSync(join(repo, "other.txt"), "staged change");
  git(repo, "add", "other.txt");
  const src = new LocalTasks(repo, "tasks");
  assert.equal(src.get("tasks/0001").title, "A learner sees a quiz");
  assert.equal(src.get("0001").ref, "tasks/0001");
  assert.deepEqual(src.list({ status: "ready" }).map((t) => t.ref), ["tasks/0001"]);
  src.start("tasks/0001", "r9");
  src.comment("tasks/0001", "Q1: which quiz?");
  src.finish("tasks/0001", { status: "done", summary: "Quiz renders.", pr: "https://x/pr/1" });
  const text = readFileSync(join(repo, "tasks/0001-quiz.md"), "utf8");
  assert.match(text, /^Status: done$/m);
  assert.match(text, /^Owner: 0xagent:r9$/m);
  assert.match(text, /## Notes\n\nQ1: which quiz\?/);
  assert.match(text, /## Result\n\nQuiz renders\.\n\nPR: https:\/\/x\/pr\/1/);
  assert.equal(git(repo, "log", "--format=%s").split("\n").length, 4);
  assert.equal(git(repo, "show", "--name-only", "--format=", "HEAD"), "tasks/0001-quiz.md");
  assert.equal(git(repo, "diff", "--cached", "--name-only"), "other.txt", "the other staged change stays staged");
});

test("local tasks: an unsafe main queues the update in the outbox; flush applies it in order once safe", () => {
  const repo = scratchRepo({ "tasks/0001-quiz.md": TASK });
  const file = join(repo, "tasks/0001-quiz.md");
  writeFileSync(file, `${readFileSync(file, "utf8")}\nhand edit\n`);
  const src = new LocalTasks(repo, "tasks");
  src.start("tasks/0001", "r1");
  src.comment("tasks/0001", "Q1: later");
  assert.equal(src.pending().length, 2);
  assert.match(src.pending()[0].why, /uncommitted edits/);
  assert.deepEqual(src.flush(), { applied: 0, waiting: 2, why: "tasks/0001-quiz.md has uncommitted edits" });
  git(repo, "commit", "--quiet", "-am", "hand edit");
  assert.deepEqual(src.flush(), { applied: 2, waiting: 0 });
  assert.match(readFileSync(file, "utf8"), /Status: active[\s\S]*hand edit[\s\S]*Q1: later/);
});

test("local tasks: main not checked out queues too; create takes max+1 and commits a draft", () => {
  const repo = scratchRepo({ "tasks/0007-a.md": TASK });
  const src = new LocalTasks(repo, "tasks");
  assert.equal(src.create({ title: "Learner retakes a quiz!", body: "## What\n\nRetake." }), "tasks/0008");
  assert.match(readFileSync(join(repo, "tasks/0008-learner-retakes-a-quiz.md"), "utf8"), /^Status: draft$/m);
  git(repo, "checkout", "--quiet", "-b", "feature");
  src.start("tasks/0007", "r1");
  assert.match(src.pending()[0].why, /on feature, not main/);
});

test("local tasks from a task worktree still write to the main checkout", () => {
  const repo = scratchRepo({ "tasks/0001-quiz.md": TASK });
  const wt = join(repo, "..", `${repo.split("/").pop()}-wt`);
  git(repo, "worktree", "add", "--quiet", "-b", "0xagent/t1", wt);
  new LocalTasks(wt, "tasks").start("tasks/0001", "r1");
  assert.match(readFileSync(join(repo, "tasks/0001-quiz.md"), "utf8"), /Status: active/);
  assert.match(readFileSync(join(wt, "tasks/0001-quiz.md"), "utf8"), /Status: ready/, "the task branch never touches its task file");
});

test("cli: ask copies the question to the task, answer resolves it once and copies the answer", () => {
  const repo = scratchRepo({ "tasks/0001-quiz.md": TASK });
  const id = cli(repo, "ask", "Count", "answers", "without", "diacritics?", "--option", "a=yes", "--option", "b=no", "--recommend", "a", "--reason", "Polish keyboards", "--task", "tasks/0001").split(" ")[0];
  assert.match(id, /^q\d+/);
  assert.match(cli(repo, "asks"), /Count answers without diacritics\?/);
  cli(repo, "answer", id, "a", "--door", "t3");
  assert.match(cli(repo, "asks", "--all", "--json"), /"answeredBy": "t3"/);
  const text = readFileSync(join(repo, "tasks/0001-quiz.md"), "utf8");
  assert.match(text, new RegExp(`Q \\(${id}\\): Count answers without diacritics\\? Options: a\\) yes \\(recommended\\); b\\) no\\. Why: Polish keyboards`));
  assert.match(text, new RegExp(`A \\(${id}, t3\\): a`));
  assert.throws(() => execFileSync(process.execPath, [CLI, "answer", id, "b"], { cwd: repo, stdio: "pipe" }), /already answered by t3/);
  assert.match(readFileSync(join(repo, ".0xagent/inbox.jsonl"), "utf8"), /"kind":"ask"/);
});

test("cli: tell is one outcome message; a quiet scheduled result is only logged", () => {
  const repo = scratchRepo();
  assert.match(cli(repo, "tell", "PR merged", "--task", "tasks/0001"), /^now/);
  // --quiet is honoured only for a task a schedule or an event started; a task Olaf started always reports
  const lead = (ref: string, kind: "schedule" | "cli") => saveRun(repo, { id: `r-${ref.slice(-4)}`, template: "lead", role: "lead", modelClass: "strong", taskRef: ref, depth: 1, state: "working", claims: [], created: "x", updated: "x", stamp: { layers: [], runtime: "t3", provider: "p", model: "m", modelSource: "s", tool: "t", startedBy: { kind, name: "nightly" } } } as any);
  lead("tasks/0002", "schedule");
  lead("tasks/0003", "cli");
  assert.match(cli(repo, "tell", "nightly: nothing new", "--quiet", "--task", "tasks/0002"), /^log/);
  assert.match(cli(repo, "tell", "done, nothing new", "--quiet", "--task", "tasks/0003"), /^now/);
  const inbox = readFileSync(join(repo, ".0xagent/inbox.jsonl"), "utf8").trim().split("\n");
  assert.equal(inbox.length, 2);
  assert.deepEqual(parseOrigin("schedule:nightly"), { kind: "schedule", name: "nightly" });
  assert.throws(() => parseOrigin("cron"), /schedule:<name>/);
});

test("branch mode: a filed task waits as a draft outside main and moves onto its branch at start", async () => {
  const repo = scratchRepo({ "tasks/0001-quiz.md": TASK });
  const remote = scratchRepo({ "tasks/0001-quiz.md": TASK, "tasks/0007-on-origin.md": TASK });
  git(repo, "remote", "add", "origin", remote);
  git(repo, "fetch", "--quiet", "origin");
  const { getWorkspace, openWorkspace, workspaceKey } = await import("./workspace.ts");
  const t = new LocalTasks(repo, "tasks", { writes: "branch", worktreeOf: (ref) => getWorkspace(repo, workspaceKey(ref))?.worktree ?? null });
  const ref = t.create({ title: "Bot idea", body: "## What\n\nx\n" });
  assert.equal(ref, "tasks/0008", "numbers on origin's main are taken too");
  assert.equal(git(repo, "log", "--format=%s", "-1"), "init", "main gets no commit");
  assert.equal(git(repo, "status", "--porcelain"), "", "nor an untracked file");
  assert.ok(t.list().some((x) => x.ref === "tasks/0008"));
  const rt = { name: "t3", async openWorkspace() { return { projectId: "p" }; } } as any;
  const ws = await openWorkspace(repo, ref, "Bot idea", rt);
  t.start(ref, "r1");
  assert.match(readFileSync(join(ws.worktree, "tasks/0008-bot-idea.md"), "utf8"), /Status: active/);
  t.finish(ref, { status: "done", summary: "merged" });
  assert.throws(() => t.get(ref), /no task/, "the draft goes once the merge made it main's");
});

test("main mode: create makes the tasks folder when the repo has none", () => {
  const repo = scratchRepo({ "README.md": "x\n" });
  const t = new LocalTasks(repo, "tasks");
  assert.equal(t.create({ title: "First", body: "b" }), "tasks/0001");
  assert.match(git(repo, "log", "--format=%s", "-1"), /0001 draft/);
});
