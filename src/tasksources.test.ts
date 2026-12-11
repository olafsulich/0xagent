import "./testkit.ts";
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULTS, loadConfig, userConfigDir } from "./config.ts";
import type { ProjectConfig } from "./config.ts";
import { LocalTasks, taskSource } from "./tasks.ts";
import { ghStatus, GitHubIssues, LINEAR_URL, LinearIssues, linearKeyFile } from "./tasksources.ts";
import type { Runner } from "./tasksources.ts";
import { scratchRepo, TASK } from "./testkit.ts";

type Call = { cmd: string; args: string[]; input?: string };

// A fake runner: records each call and answers from `reply` (a function of the call).
function fake(reply: (c: Call) => string | Error = () => ""): { run: Runner; calls: Call[] } {
  const calls: Call[] = [];
  const run: Runner = (cmd, args, input) => {
    const c = { cmd, args, input };
    calls.push(c);
    const r = reply(c);
    if (r instanceof Error) throw r;
    return r;
  };
  return { run, calls };
}

const issue = (o: Partial<{ number: number; title: string; body: string; state: string; labels: string[] }> = {}): object => ({
  number: o.number ?? 7, title: o.title ?? "Quiz", body: o.body ?? "Show it.", url: `https://github.com/o/r/issues/${o.number ?? 7}`,
  state: o.state ?? "OPEN", labels: (o.labels ?? []).map((name) => ({ name })),
});

test("github: status comes from state and labels", () => {
  assert.equal(ghStatus({ state: "CLOSED", labels: [{ name: "ready" }] }), "done");
  assert.equal(ghStatus({ state: "MERGED", labels: [] }), "done");
  assert.equal(ghStatus({ state: "OPEN", labels: [{ name: "ready" }, { name: "blocked" }] }), "blocked");
  assert.equal(ghStatus({ state: "OPEN", labels: [{ name: "ready" }, { name: "0xagent:active" }] }), "active");
  assert.equal(ghStatus({ state: "OPEN", labels: [{ name: "ready" }] }), "ready");
  assert.equal(ghStatus({ state: "OPEN", labels: [{ name: "bug" }] }), "open");
});

test("github: get maps an issue to a Task; a bad ref says what a ref looks like", () => {
  const f = fake(() => JSON.stringify(issue({ labels: ["ready"] })));
  const t = new GitHubIssues(undefined, f.run).get("gh:o/r#7");
  assert.deepEqual(f.calls[0], { cmd: "gh", args: ["issue", "view", "7", "-R", "o/r", "--json", "number,title,body,url,state,labels"], input: undefined });
  assert.deepEqual(t, { ref: "gh:o/r#7", title: "Quiz", body: "Show it.", url: "https://github.com/o/r/issues/7", status: "ready" });
  assert.throws(() => new GitHubIssues(undefined, f.run).get("gh:o/r"), /gh:owner\/repo#123/);
});

test("github: start labels it active (creating the label when missing), drops ready, and comments", () => {
  let failedOnce = false;
  const f = fake((c) => {
    if (c.args[1] === "view") return JSON.stringify(issue({ labels: ["ready"] }));
    if (c.args[1] === "edit" && !failedOnce) { failedOnce = true; return new Error("'0xagent:active' not found"); }
    return "";
  });
  new GitHubIssues(undefined, f.run).start("gh:o/r#7", "r1");
  assert.deepEqual(f.calls.map((c) => c.args), [
    ["issue", "view", "7", "-R", "o/r", "--json", "labels,state"],
    ["issue", "edit", "7", "-R", "o/r", "--add-label", "0xagent:active", "--remove-label", "ready"],
    ["label", "create", "0xagent:active", "-R", "o/r"],
    ["issue", "edit", "7", "-R", "o/r", "--add-label", "0xagent:active", "--remove-label", "ready"],
    ["issue", "comment", "7", "-R", "o/r", "--body-file", "-"],
  ]);
  assert.equal(f.calls[4].input, "Taken by 0xagent run r1.");
});

test("github: finish done comments with the PR, unlabels and closes; failed labels blocked and stays open", () => {
  const view = (labels: string[]) => (c: Call) => (c.args[1] === "view" ? JSON.stringify(issue({ labels })) : "");
  const done = fake(view(["0xagent:active"]));
  new GitHubIssues(undefined, done.run).finish("gh:o/r#7", { status: "done", summary: "Quiz shows.", pr: "https://github.com/o/r/pull/9" });
  assert.deepEqual(done.calls.slice(1).map((c) => c.args), [
    ["issue", "comment", "7", "-R", "o/r", "--body-file", "-"],
    ["issue", "edit", "7", "-R", "o/r", "--remove-label", "0xagent:active"],
    ["issue", "close", "7", "-R", "o/r", "--reason", "completed"],
  ]);
  assert.equal(done.calls[1].input, "Done by 0xagent: Quiz shows.\n\nPR: https://github.com/o/r/pull/9");
  const failed = fake(view(["0xagent:active"]));
  new GitHubIssues(undefined, failed.run).finish("gh:o/r#7", { status: "failed", summary: "Tests fail." });
  assert.deepEqual(failed.calls.slice(1).map((c) => c.args), [
    ["issue", "comment", "7", "-R", "o/r", "--body-file", "-"],
    ["issue", "edit", "7", "-R", "o/r", "--add-label", "blocked", "--remove-label", "0xagent:active"],
  ]);
  assert.equal(failed.calls[1].input, "0xagent run failed: Tests fail.");
  assert.ok(!failed.calls.some((c) => c.args[1] === "close"));
});

test("github: list ready asks for the label; create files an issue in the configured repo", () => {
  const f = fake((c) => (c.args[1] === "list" ? JSON.stringify([issue({ labels: ["ready"] }), issue({ number: 8, labels: ["ready", "0xagent:active"] })]) : "https://github.com/o/r/issues/12\n"));
  const gh = new GitHubIssues("o/r", f.run);
  assert.deepEqual(gh.list({ status: "ready" }).map((t) => t.ref), ["gh:o/r#7"]); // #8 is taken
  assert.deepEqual(f.calls[0].args, ["issue", "list", "-R", "o/r", "--state", "open", "--label", "ready", "--limit", "100", "--json", "number,title,body,url,state,labels"]);
  gh.list();
  assert.deepEqual(f.calls[1].args.slice(4, 6), ["--state", "all"]);
  assert.equal(gh.create({ title: "A quiz", body: "## What\n\nShow it." }), "gh:o/r#12");
  assert.deepEqual(f.calls[2], { cmd: "gh", args: ["issue", "create", "-R", "o/r", "--title", "A quiz", "--body-file", "-"], input: "## What\n\nShow it." });
  assert.throws(() => new GitHubIssues(undefined, f.run).create({ title: "x", body: "" }), /no GitHub repo configured/);
});

// ---- Linear ----

const KEY = "lin_api_secret123";
type Answer = object | ((variables: Record<string, unknown>) => object);
function linear(answers: Record<string, Answer>, team?: string): { lin: LinearIssues; calls: Call[]; bodies: () => { query: string; variables: Record<string, unknown> }[] } {
  const keyFile = join(userConfigDir(), "linear-test.key");
  writeFileSync(keyFile, `${KEY}\n`);
  const f = fake((c) => {
    // The key is in a private header file, never in argv or the body.
    const h = c.args[c.args.indexOf("-H", c.args.indexOf("-H") + 1) + 1].slice(1);
    assert.equal(readFileSync(h, "utf8"), `Authorization: ${KEY}\n`);
    assert.equal(statSync(h).mode & 0o777, 0o600);
    const { query, variables } = JSON.parse(c.input!);
    const a = answers[Object.keys(answers).find((k) => query.includes(k)) ?? ""];
    return JSON.stringify(a ? { data: typeof a === "function" ? a(variables) : a } : { errors: [{ message: `unexpected ${query}` }] });
  });
  const lin = new LinearIssues(team, { run: f.run, keyFile: () => keyFile });
  return { lin, calls: f.calls, bodies: () => f.calls.map((c) => JSON.parse(c.input!)) };
}
const linIssue = (type: string, identifier = "ENG-12") => ({ id: "uuid-12", identifier, title: "Quiz", description: "Show it.", url: `https://linear.app/x/issue/${identifier}`, state: { type, name: type } });

test("linear: get posts the query on stdin with the key in a header file, and maps the state type", () => {
  const { lin, calls, bodies } = linear({ "issue(id: $id) { id identifier": { issue: linIssue("unstarted") } });
  const t = lin.get("lin:ENG-12");
  assert.deepEqual(t, { ref: "lin:ENG-12", title: "Quiz", body: "Show it.", url: "https://linear.app/x/issue/ENG-12", status: "ready" });
  assert.equal(calls[0].cmd, "curl");
  assert.deepEqual(calls[0].args.map((a) => a.replace(/^@\/.*\/h$/, "@<header file>")), ["-sS", "-X", "POST", LINEAR_URL, "-H", "Content-Type: application/json", "-H", "@<header file>", "--data-binary", "@-"]);
  assert.ok(!calls[0].args.join(" ").includes(KEY) && !calls[0].input!.includes(KEY));
  assert.ok(!existsSync(calls[0].args[7].slice(1)), "the header file is removed after the call");
  assert.deepEqual(bodies()[0].variables, { id: "ENG-12" });
  assert.throws(() => lin.get("lin:eng"), /lin:ENG-12/);
});

test("linear: start moves to the team's first started state and comments; finish done completes, failed only comments", () => {
  const states = (v: Record<string, unknown>) => ({ issue: { id: "uuid-12", team: { states: { nodes: v.type === "started" ? [{ id: "s-review", name: "In Review", position: 3 }, { id: "s-prog", name: "In Progress", position: 2 }] : [{ id: "s-done", name: "Done", position: 1 }] } } } });
  const { lin, bodies } = linear({ "team { states": states, issueUpdate: { issueUpdate: { success: true } }, commentCreate: { commentCreate: { success: true } }, "issue(id: $id) { id }": { issue: { id: "uuid-12" } } });
  lin.start("lin:ENG-12", "r1");
  let b = bodies();
  assert.deepEqual(b.map((x) => x.variables), [{ id: "ENG-12", type: "started" }, { id: "uuid-12", stateId: "s-prog" }, { id: "ENG-12" }, { issueId: "uuid-12", body: "Taken by 0xagent run r1." }]);
  lin.finish("lin:ENG-12", { status: "done", summary: "Quiz shows.", pr: "https://github.com/o/r/pull/9" });
  b = bodies().slice(4);
  assert.deepEqual(b.map((x) => x.variables), [{ id: "ENG-12", type: "completed" }, { id: "uuid-12", stateId: "s-done" }, { id: "ENG-12" }, { issueId: "uuid-12", body: "Done by 0xagent: Quiz shows.\n\nPR: https://github.com/o/r/pull/9" }]);
  lin.finish("lin:ENG-12", { status: "failed", summary: "Tests fail." });
  b = bodies().slice(8);
  assert.ok(b.every((x) => !x.query.includes("issueUpdate")));
  assert.equal(b.at(-1)!.variables.body, "0xagent run failed: Tests fail.");
});

test("linear: list ready filters on unstarted in the configured team; create files in that team", () => {
  const { lin, bodies } = linear({ "issues(first: 100": { issues: { nodes: [linIssue("unstarted")] } }, "teams(filter": { teams: { nodes: [{ id: "team-uuid" }] } }, issueCreate: { issueCreate: { success: true, issue: { identifier: "ENG-13" } } } }, "ENG");
  assert.deepEqual(lin.list({ status: "ready" }).map((t) => t.ref), ["lin:ENG-12"]);
  assert.match(bodies()[0].query, /state: \{ type: \{ eq: \$type \} \}/);
  assert.deepEqual(bodies()[0].variables, { team: "ENG", type: "unstarted" });
  assert.deepEqual(lin.list({ status: "blocked" }), []);
  assert.equal(lin.create({ title: "A quiz", body: "Show it." }), "lin:ENG-13");
  assert.deepEqual(bodies().slice(1).map((x) => x.variables), [{ key: "ENG" }, { teamId: "team-uuid", title: "A quiz", description: "Show it." }]);
});

test("linear: a GraphQL error and a missing key are errors that never show the key", () => {
  const { lin } = linear({});
  assert.throws(() => lin.get("lin:ENG-12"), (e: Error) => /Linear: unexpected/.test(e.message) && !e.message.includes(KEY));
  const none = new LinearIssues(undefined, { run: fake().run, keyFile: () => "/nonexistent/linear.key" });
  assert.throws(() => none.get("lin:ENG-12"), /no Linear API key: put a personal API key in \/nonexistent\/linear.key/);
  assert.equal(linearKeyFile(), join(userConfigDir(), "linear.key"));
  writeFileSync(join(userConfigDir(), "config.json"), JSON.stringify({ linear: { keyFile: "/secrets/lin.key" } }));
  try { assert.equal(linearKeyFile(), "/secrets/lin.key"); } finally { writeFileSync(join(userConfigDir(), "config.json"), "{}"); }
});

// ---- routing and config ----

test("routing: gh: and lin: refs go to their adapter, other refs and list/create to the project's source", () => {
  const repo = scratchRepo({ "tasks/0001-quiz.md": TASK });
  const f = fake((c) => (c.cmd === "gh" ? JSON.stringify(issue()) : JSON.stringify({ data: { issue: linIssue("started") } })));
  const src = taskSource(repo, DEFAULTS, { run: f.run });
  assert.ok(src.local instanceof LocalTasks);
  assert.equal(src.get("tasks/0001").title, "A learner sees a quiz");
  assert.equal(f.calls.length, 0);
  assert.equal(src.get("gh:o/r#7").status, "open");
  assert.equal(f.calls[0].cmd, "gh");
  assert.ok(src.pick("gh:o/r#7") instanceof GitHubIssues && src.pick("lin:ENG-1") instanceof LinearIssues && src.pick("tasks/0001") === src.local);
  assert.equal(src.pick("gh:o/r#7").needsResult, undefined); // a branch-mode project's extras stay with its files
  assert.deepEqual(src.list({ status: "ready" }).map((t) => t.ref), ["tasks/0001"]);

  const ghProject: ProjectConfig = { ...DEFAULTS, tasks: { source: "github", repo: "o/r" } };
  const g = fake((c) => (c.args[1] === "create" ? "https://github.com/o/r/issues/12\n" : JSON.stringify(issue({ number: 12 }))));
  const viaGh = taskSource(repo, ghProject, { run: g.run });
  assert.equal(viaGh.local, null);
  assert.equal(viaGh.create({ title: "A quiz", body: "x" }), "gh:o/r#12"); // `task new "<text>"` then gets and starts this ref
  assert.equal(viaGh.get("gh:o/r#12").ref, "gh:o/r#12");
  assert.throws(() => viaGh.get("tasks/0001"), /not a GitHub issue ref/);
});

test("config: github and linear sources are validated", () => {
  const load = (tasks: unknown) => loadConfig(scratchRepo({ "0xagent.json": JSON.stringify({ tasks }) }));
  assert.deepEqual(load({ source: "github", repo: "olafsulich/ai-course" }).project.tasks, { source: "github", repo: "olafsulich/ai-course" });
  assert.deepEqual(load({ source: "linear", team: "ENG" }).project.tasks, { source: "linear", team: "ENG" });
  assert.throws(() => load({ source: "github" }), /tasks.repo must be owner\/repo/);
  assert.throws(() => load({ source: "github", repo: "https://github.com/o/r" }), /tasks.repo must be owner\/repo/);
  assert.throws(() => load({ source: "linear" }), /tasks.team must be a Linear team key/);
  assert.throws(() => load({ source: "jira" }), /tasks.source must be files, command, github or linear/);
  assert.throws(() => load({ source: "files" }), /tasks.dir/);
  assert.throws(() => load({ source: "command" }), /tasks.command/);
});
