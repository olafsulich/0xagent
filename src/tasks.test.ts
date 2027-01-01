import "./testkit.ts";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { appendToSection, LocalTasks, setHeader } from "./tasks.ts";
import { git, scratchRepo, TASK } from "./testkit.ts";
import { saveRun } from "./store.ts";
import { parseOrigin } from "./cli.ts";
import { createT3Runtime } from "./runtime.ts";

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

test("create: a body that opens with header lines joins the header block, any other body starts after a blank line", () => {
  const repo = scratchRepo({ "other.txt": "x" });
  const src = new LocalTasks(repo, "tasks");
  src.create({ title: "With header", body: "Kind: feature\nRisk: low\n\n## What\n\nx" });
  assert.match(readFileSync(join(repo, "tasks/0001-with-header.md"), "utf8"), /^Updated: \S+\nKind: feature\nRisk: low\n\n## What$/m);
  src.create({ title: "Without header", body: "## What\n\nx" });
  assert.match(readFileSync(join(repo, "tasks/0002-without-header.md"), "utf8"), /^Updated: \S+\n\n## What$/m);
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

const tmp = (name: string): string => mkdtempSync(join(tmpdir(), `0xa-${name}-`));
const until = async (ok: () => boolean): Promise<void> => {
  for (let i = 0; !ok(); i++) { assert.ok(i < 1200, "timed out waiting"); await new Promise((r) => setTimeout(r, 25)); }
};

// A branch-mode task with its worktree, and a real `git push` held open by a pre-push gate that
// refuses, as ai-course's does, when HEAD moved while it ran.
async function branchTask() {
  const repo = scratchRepo({ "tasks/0001-quiz.md": TASK });
  const { getWorkspace, openWorkspace, workspaceKey } = await import("./workspace.ts");
  const ws = await openWorkspace(repo, "tasks/0001", "quiz", null);
  const t = new LocalTasks(repo, "tasks", { writes: "branch", worktreeOf: (ref) => getWorkspace(repo, workspaceKey(ref))?.worktree ?? null });
  return { repo, ws, t };
}

async function gatedPush(repo: string, worktree: string) {
  const dir = tmp("gate");
  const hook = join(dir, "pre-push");
  writeFileSync(hook, `#!/bin/sh\nbefore=$(git rev-parse HEAD)\ntouch '${dir}/started'\nn=0\nwhile [ ! -f '${dir}/release' ] && [ $n -lt 1200 ]; do sleep 0.05; n=$((n+1)); done\n[ "$(git rev-parse HEAD)" = "$before" ] || { echo 'HEAD moved under the gate' >&2; exit 1; }\n`);
  chmodSync(hook, 0o755);
  git(dir, "init", "--quiet", "--bare", "remote.git");
  git(repo, "remote", "add", "origin", join(dir, "remote.git"));
  git(repo, "config", "core.hooksPath", dir);
  const push = spawn("git", ["push", "--quiet", "origin", "HEAD:refs/heads/task"], { cwd: worktree, stdio: ["ignore", "ignore", "pipe"] });
  let err = "";
  push.stderr.on("data", (d) => { err += d; });
  const done = new Promise<{ code: number | null; err: string }>((resolve) => push.on("close", (code) => resolve({ code, err })));
  await until(() => existsSync(join(dir, "started")));
  return { end: () => { writeFileSync(join(dir, "release"), ""); return done; } };
}

test("branch mode: a note arriving while the task's push gate runs waits in the outbox, so HEAD does not move under it", async () => {
  const { repo, ws, t } = await branchTask();
  const head = git(ws.worktree, "rev-parse", "HEAD");
  const push = await gatedPush(repo, ws.worktree);
  t.comment("tasks/0001", "A (q1, t3): first");
  t.start("tasks/0001", "r2");
  assert.equal(git(ws.worktree, "rev-parse", "HEAD"), head);
  assert.equal(git(ws.worktree, "status", "--porcelain"), "");
  assert.equal(t.pending().length, 2);
  assert.match(t.pending()[0].why, /push is running/);
  assert.equal(t.flush().applied, 0, "still pushing");
  assert.deepEqual(await push.end(), { code: 0, err: "" });
  assert.deepEqual(t.flush(), { applied: 2, waiting: 0 });
  assert.match(readFileSync(join(ws.worktree, "tasks/0001-quiz.md"), "utf8"), /Status: active[\s\S]*A \(q1, t3\): first/);
  assert.match(readFileSync(join(repo, "tasks/0001-quiz.md"), "utf8"), /Status: ready/, "main is untouched");
  assert.equal(t.pending().length, 0);
});

test("branch mode: a later note does not overtake a queued one, and another task's push blocks nothing", async () => {
  const { repo, ws, t } = await branchTask();
  writeFileSync(join(repo, "tasks/0002-other.md"), TASK);
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "0002");
  const { openWorkspace } = await import("./workspace.ts");
  const other = await openWorkspace(repo, "tasks/0002", "other", null);
  const push = await gatedPush(repo, ws.worktree);
  t.comment("tasks/0001", "note one");
  t.comment("tasks/0002", "elsewhere");
  assert.match(readFileSync(join(other.worktree, "tasks/0002-other.md"), "utf8"), /elsewhere/);
  await push.end();
  t.comment("tasks/0001", "note two"); // nothing flushed yet
  assert.match(readFileSync(join(ws.worktree, "tasks/0001-quiz.md"), "utf8"), /note one\nnote two/);
  assert.equal(t.pending().length, 0);
});

// A `t3` on PATH keeping its projects in a file. `slow` adds the project and then fails, as a
// `t3 project add` that timed out does.
async function withT3(fn: (t3: { projects: () => string[]; slow: (on: boolean) => void }) => Promise<void>): Promise<void> {
  const dir = tmp("t3");
  const list = join(dir, "projects");
  writeFileSync(list, "");
  writeFileSync(join(dir, "t3"), `#!/bin/sh
list='${list}'
if [ "$2" = add ]; then
  if grep -qxF "$3" "$list"; then echo "ProjectAlreadyExistsError: $3" >&2; exit 1; fi
  echo "$3" >> "$list"
  if [ -f '${dir}/slow' ]; then echo timeout >&2; exit 1; fi
  echo "Added project p1 (x) at $3."
elif [ "$2" = remove ]; then
  grep -qxF "$3" "$list" || { echo 'no such project' >&2; exit 1; }
  grep -vxF "$3" "$list" > "$list.tmp"; mv "$list.tmp" "$list"
fi
`);
  chmodSync(join(dir, "t3"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${dir}:${path}`;
  try {
    await fn({
      projects: () => readFileSync(list, "utf8").split("\n").filter(Boolean),
      slow: (on) => { if (on) writeFileSync(join(dir, "slow"), ""); else rmSync(join(dir, "slow"), { force: true }); },
    });
  } finally { process.env.PATH = path; }
}

test("a `t3 project add` that fails leaves no worktree, branch or project, and the next start works", () => withT3(async (t3) => {
  const repo = scratchRepo();
  const { getWorkspace, openWorkspace } = await import("./workspace.ts");
  const rt = createT3Runtime();
  t3.slow(true);
  await assert.rejects(openWorkspace(repo, "tasks/0001", "quiz", rt), /project add failed/);
  assert.equal(existsSync(join(repo, ".0xagent/worktrees/tasks-0001")), false);
  assert.equal(git(repo, "branch", "--list", "0xagent/*"), "");
  assert.deepEqual(t3.projects(), []);
  assert.equal(getWorkspace(repo, "tasks-0001"), null);
  t3.slow(false);
  assert.equal((await openWorkspace(repo, "tasks/0001", "quiz", rt)).projectId, "p1");
  assert.equal(t3.projects().length, 1);
}));

test("a start reuses the worktree and replaces the T3 project an earlier failed start left behind", () => withT3(async (t3) => {
  const repo = scratchRepo();
  const { openWorkspace } = await import("./workspace.ts");
  const rt = createT3Runtime();
  // What a failed start used to leave: the worktree on its branch and the project, but no record.
  const worktree = join(repo, ".0xagent/worktrees/tasks-0001");
  git(repo, "worktree", "add", "--quiet", "-b", "0xagent/tasks-0001-quiz", worktree);
  await rt.openWorkspace({ worktree, title: "left over" });
  writeFileSync(join(repo, "new.txt"), "main moved on\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "newer");
  const ws = await openWorkspace(repo, "tasks/0001", "quiz", rt);
  assert.equal(ws.worktree, worktree);
  assert.equal(ws.projectId, "p1");
  assert.equal(t3.projects().length, 1);
  assert.equal(git(worktree, "rev-parse", "HEAD"), git(repo, "rev-parse", "HEAD"), "an untouched leftover moves to the fresh base");
}));

test("a failed start keeps a branch that has commits", () => withT3(async (t3) => {
  const repo = scratchRepo();
  const { openWorkspace, removeWorkspace } = await import("./workspace.ts");
  const rt = createT3Runtime();
  const first = await openWorkspace(repo, "tasks/0001", "quiz", rt);
  writeFileSync(join(first.worktree, "work.txt"), "work\n");
  git(first.worktree, "add", "-A");
  git(first.worktree, "commit", "--quiet", "-m", "work");
  const tip = git(first.worktree, "rev-parse", "HEAD");
  removeWorkspace(repo, first, () => []);
  t3.slow(true);
  await assert.rejects(openWorkspace(repo, "tasks/0001", "quiz", rt), /project add failed/);
  assert.equal(git(repo, "rev-parse", first.branch), tip);
}));

test("two drafts filed at once get two numbers, also when the lock is taken over as stale", () => {
  for (const writes of ["main", "branch"] as const) {
    const repo = scratchRepo({ "tasks/0001-quiz.md": TASK });
    const t = new LocalTasks(repo, "tasks", { writes });
    let second = "";
    const first = t.create({
      title: "Same idea",
      // Runs while the first create is half way: it looks stuck, so the second takes its lock over.
      get body() {
        const old = new Date(Date.now() - 120000);
        utimesSync(join(repo, ".0xagent/locks/main"), old, old);
        second = t.create({ title: "Same idea", body: "from the second planner" });
        return "from the first planner";
      },
    });
    assert.deepEqual([first, second], ["tasks/0002", "tasks/0003"], writes);
    assert.match(t.get(first).body, /from the first planner/);
    assert.match(t.get(second).body, /from the second planner/);
  }
});

test("create skips numbers taken by task files written in a task worktree", async () => {
  const { ws, t } = await branchTask();
  writeFileSync(join(ws.worktree, "tasks/0002-written-by-a-planner.md"), TASK);
  assert.equal(t.create({ title: "Next", body: "b" }), "tasks/0003");
});
