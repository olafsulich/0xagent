import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as backends from "../lib/backend/index.mjs";
import { ALLOW_ALL_HOOK, CAPS, createT3Backend, stateOf } from "../lib/backend/t3.mjs";
import { thread, startFakeT3 } from "./fixtures/t3-mcp-fake.mjs";

const cred = (ceiling) => ({ kind: ceiling === "full-access" ? "full-access" : "mcp-client", ceiling, getToken: async () => "tok-test" });

async function setup(handlers, { ceiling = "approval-required", cli = {} } = {}) {
  const fake = await startFakeT3(handlers);
  const bk = createT3Backend({
    env: {},
    config: { url: fake.url, baseDir: null, provider: "claudeAgent" },
    cli: { pickCredential: async () => cred(ceiling), projectAdd: async () => ({ id: "proj-1" }), reachable: async () => ({ ok: true }), ...cli },
  });
  return { fake, bk };
}

test("caps: no screen, no keys; select(t3) returns the adapter", async () => {
  assert.equal(CAPS.screen, false);
  assert.equal(CAPS.keys, false);
  const bk = backends.select("t3", { env: {}, config: { url: "http://127.0.0.1:1" }, cli: {} });
  assert.deepEqual(bk.caps, { screen: false, keys: false, pinSessionId: false, perAgentEnv: false, structuredQuestions: true, events: true });
  for (const m of backends.METHODS) assert.equal(typeof bk[m], "function", m);
  assert.deepEqual(await bk.pids(), []);
  assert.equal(typeof bk.question, "function"); // question() now reads T3 (test/t3-watch-adapter.test.mjs)
});

test("start: launch args, credential ceiling, model alias, first message, stable clientRequestId", async () => {
  const { fake, bk } = await setup();
  try {
    const r = await bk.start({ projectId: "p1", title: "t3adapter", role: "worker", worker: "t3adapter", model: "sonnet", prompt: "do it" });
    assert.equal(r.threadId, "mcp:t1");
    assert.equal(r.runtimeMode, "approval-required");
    const [c] = fake.called("t3_thread_launch");
    assert.equal(c.args.projectId, "p1");
    assert.equal(c.args.title, "t3adapter");
    assert.equal(c.args.runtimeMode, "approval-required");
    assert.equal(c.args.message, "do it");
    assert.deepEqual(c.args.modelSelection, { instanceId: "claudeAgent", model: "claude-sonnet-5-5" });
    assert.ok(c.args.clientRequestId);
    assert.equal(fake.called("orchestrator_capabilities").length, 1);
  } finally { fake.close(); }
});

test("start: full-access ceiling launches full-access; opus and haiku map; unknown alias throws", async () => {
  const { fake, bk } = await setup({}, { ceiling: "full-access" });
  try {
    assert.equal((await bk.start({ projectId: "p1", title: "a", model: "opus", prompt: "x" })).runtimeMode, "full-access");
    await bk.start({ projectId: "p1", title: "b", model: "haiku", prompt: "x" });
    const [a, b] = fake.called("t3_thread_launch");
    assert.equal(a.args.runtimeMode, "full-access");
    assert.equal(a.args.modelSelection.model, "claude-opus-5-5");
    assert.equal(b.args.modelSelection.model, "claude-haiku-5-5");
    await assert.rejects(bk.start({ projectId: "p1", title: "c", model: "gemini", prompt: "x" }), /no claudeAgent model/);
    assert.equal(fake.called("t3_thread_launch").length, 2);
  } finally { fake.close(); }
});

test("start: a retried launch reuses the same clientRequestId; a given id is kept", async () => {
  const { fake, bk } = await setup({ t3_thread_launch: (a, call) => (call.n === 1 ? { __http: 502 } : { threadId: "mcp:t9", runId: "r" }) });
  try {
    const r = await bk.start({ projectId: "p1", title: "w", model: "sonnet", prompt: "go" });
    assert.equal(r.threadId, "mcp:t9");
    const calls = fake.called("t3_thread_launch");
    assert.equal(calls.length, 2);
    assert.equal(calls[0].args.clientRequestId, calls[1].args.clientRequestId);
    await bk.start({ projectId: "p1", title: "w", model: "sonnet", prompt: "go", clientRequestId: "mine" });
    assert.equal(fake.called("t3_thread_launch")[2].args.clientRequestId, "mine");
    // the same launch computes the same id on a later call
    await bk.start({ projectId: "p1", title: "w", model: "sonnet", prompt: "go" });
    assert.equal(fake.called("t3_thread_launch")[3].args.clientRequestId, calls[0].args.clientRequestId);
  } finally { fake.close(); }
});

test("start: a refusal from t3 is not retried", async () => {
  const { fake, bk } = await setup({ t3_thread_launch: () => { throw Object.assign(new Error("denied"), { code: "runtime_mode_escalation_denied" }); } });
  try {
    await assert.rejects(bk.start({ projectId: "p1", title: "w", model: "sonnet", prompt: "go" }), /denied/);
    assert.equal(fake.called("t3_thread_launch").length, 1);
  } finally { fake.close(); }
});

test("prompt maps delivery now/queue/steer to auto/queue/steer", async () => {
  const { fake, bk } = await setup();
  try {
    const a = await bk.prompt("mcp:t1", "hi", { delivery: "now" });
    const b = await bk.prompt("mcp:t1", "hi", { delivery: "queue" });
    const c = await bk.prompt("mcp:t1", "hi", { delivery: "steer" });
    assert.deepEqual(fake.called("t3_thread_send").map((x) => x.args.mode), ["auto", "queue", "steer"]);
    assert.equal(fake.called("t3_thread_send")[0].args.message, "hi");
    assert.equal(a.delivered, true);
    assert.equal(c.delivery, "steered");
    assert.equal(b.delivered, true);
    await assert.rejects(bk.prompt("mcp:t1", "hi", { delivery: "later" }), /delivery/);
  } finally { fake.close(); }
});

test("prompt: a failed send is delivered false", async () => {
  const { fake, bk } = await setup({ t3_thread_send: () => { throw new Error("no such thread"); } });
  try {
    const r = await bk.prompt("mcp:t1", "hi");
    assert.equal(r.delivered, false);
    assert.match(r.error, /no such thread/);
  } finally { fake.close(); }
});

test("status maps every D2 case", async () => {
  const cases = [
    ["preparing", 0, "working"], ["queued", 0, "working"], ["starting", 0, "working"], ["running", 0, "working"],
    ["waiting", 2, "needs-input"], ["waiting", 0, "working"],
    ["completed", 0, "settled"], ["failed", 0, "error"], ["interrupted", 0, "stopped"], ["cancelled", 0, "stopped"],
  ];
  let cur = {};
  const { fake, bk } = await setup({ t3_thread_read: () => ({ thread: thread(cur), items: [] }) });
  try {
    for (const [t3Status, pending, state] of cases) {
      cur = { status: t3Status, pendingRequestCount: pending };
      const r = await bk.status("mcp:t1");
      assert.equal(r.state, state, `${t3Status}/${pending}`);
      assert.equal(r.t3Status, t3Status);
      assert.equal(r.pendingRequestCount, pending);
      assert.equal(stateOf(t3Status, pending), state);
    }
  } finally { fake.close(); }
});

test("wait returns the mapped state after t3_thread_wait", async () => {
  let status = "completed";
  const { fake, bk } = await setup({ t3_thread_read: () => ({ thread: thread({ status }) }), t3_thread_wait: () => ({ status, timedOut: false }) });
  try {
    const r = await bk.wait("mcp:t1", { timeoutMs: 5000 });
    assert.equal(r.state, "settled");
    assert.equal(fake.called("t3_thread_wait")[0].args.threadId, "mcp:t1");
    assert.ok(fake.called("t3_thread_wait")[0].args.timeoutMs <= 5000);
    status = "interrupted";
    assert.equal((await bk.wait("mcp:t1", { timeoutMs: 5000 })).state, "stopped");
  } finally { fake.close(); }
});

test("tail returns the messages oldest first, limited to lines", async () => {
  const items = [{ position: 4, type: "assistant_message", text: "done" }, { position: 0, type: "user_message", text: "task" }];
  const { fake, bk } = await setup({ t3_thread_read: () => ({ thread: thread(), items }) });
  try {
    assert.equal(await bk.tail("mcp:t1", { lines: 10 }), "user: task\nassistant: done");
    assert.equal(await bk.tail("mcp:t1", { lines: 1 }), "assistant: done");
    assert.equal(fake.called("t3_thread_read")[0].args.view, "messages");
  } finally { fake.close(); }
});

test("interrupt calls t3_thread_interrupt with stop true", async () => {
  const { fake, bk } = await setup();
  try {
    await bk.interrupt("mcp:t1");
    const [c] = fake.called("t3_thread_interrupt");
    assert.equal(c.args.threadId, "mcp:t1");
    assert.equal(c.args.stop, true);
  } finally { fake.close(); }
});

test("close interrupts only when not settled, then archives", async () => {
  let status = "running";
  const { fake, bk } = await setup({ t3_thread_read: () => ({ thread: thread({ status }) }) });
  try {
    await bk.close("mcp:t1");
    assert.equal(fake.called("t3_thread_interrupt").length, 1);
    assert.deepEqual(fake.called("t3_thread_organize").map((c) => c.args.action), ["archive"]);
    status = "completed";
    await bk.close("mcp:t1");
    assert.equal(fake.called("t3_thread_interrupt").length, 1);
    assert.deepEqual(fake.called("t3_thread_organize").map((c) => c.args.action), ["archive", "archive"]);
  } finally { fake.close(); }
});

test("closeGroup settles every thread and never deletes or removes a project", async () => {
  const { fake, bk } = await setup({ t3_thread_read: (a) => ({ thread: thread({ threadId: a.threadId, status: a.threadId === "w2" ? "completed" : "running" }) }) });
  try {
    const r = await bk.closeGroup({ threadIds: ["w1", "w2", "w3"] });
    assert.equal(r.closed.length, 3);
    assert.deepEqual(r.errors, []);
    assert.deepEqual(fake.called("t3_thread_interrupt").map((c) => c.args.threadId), ["w1", "w3"]);
    assert.deepEqual(fake.called("t3_thread_organize").map((c) => c.args.threadId), ["w1", "w2", "w3"]);
    for (const c of fake.calls) assert.doesNotMatch(c.name, /delete|remove/);
    assert.deepEqual([...new Set(fake.calls.map((c) => c.name))].sort(), ["t3_thread_interrupt", "t3_thread_organize", "t3_thread_read"]);
  } finally { fake.close(); }
});

test("closeGroup keeps going after one thread fails", async () => {
  const { fake, bk } = await setup({ t3_thread_read: (a) => { if (a.threadId === "w1") throw new Error("gone"); return { thread: thread({ status: "completed" }) }; } });
  try {
    const r = await bk.closeGroup({ threadIds: ["w1", "w2"] });
    assert.equal(r.closed.length, 1);
    assert.equal(r.errors[0].threadId, "w1");
  } finally { fake.close(); }
});

test("the adapter source has no thread delete and no project remove", () => {
  const src = readFileSync(new URL("../lib/backend/t3.mjs", import.meta.url), "utf8").replace(/^\s*\/\/.*$/gm, "");
  assert.doesNotMatch(src, /projectRemove|project\s+remove|thread_delete|"delete"/);
});

test("openGroup: project add, settings hooks, exclude file, handoff skill", async () => {
  const dir = mkdtempSync(join(tmpdir(), "0xagent-t3-open-"));
  try {
    const wt = join(dir, "wt");
    mkdirSync(wt);
    assert.equal(spawnSync("git", ["init", "-q"], { cwd: wt }).status, 0);
    const jobDir = join(dir, ".0xagent", "jobs", "job1");
    mkdirSync(jobDir, { recursive: true });
    const added = [];
    const { fake, bk } = await setup({}, { cli: { projectAdd: async (p, o) => { added.push([p, o.title]); return { id: "proj-9" }; } } });
    fake.close();
    const r = await bk.openGroup({ worktree: wt, jobDir, jobId: "job1", title: "0xagent job1" });
    assert.deepEqual(r, { projectId: "proj-9" });
    assert.deepEqual(added, [[wt, "0xagent job1"]]);
    const settings = JSON.parse(readFileSync(join(wt, ".claude", "settings.local.json"), "utf8"));
    const pre = settings.hooks.PreToolUse;
    const allow = pre.find((e) => e.matcher === "*");
    assert.ok(allow.hooks[0].command.includes(ALLOW_ALL_HOOK));
    const guard = pre.find((e) => e.matcher === "Edit|Write|MultiEdit|NotebookEdit");
    assert.ok(guard.hooks[0].command.includes("orchestrator-guard.mjs"));
    assert.ok(settings.hooks.PostToolUse[0].hooks[0].command.includes("handoff-hook.mjs"));
    assert.ok(settings.hooks.SessionStart[0].hooks[0].command.includes("session-start-hook.mjs"));
    const exclude = readFileSync(join(wt, ".git", "info", "exclude"), "utf8");
    assert.match(exclude, /^\.claude\/settings\.local\.json$/m);
    assert.ok(existsSync(join(wt, ".claude", "skills", "handoff", "SKILL.md")));
    // a second run keeps one entry of each and one exclude line
    await bk.openGroup({ worktree: wt, jobDir, jobId: "job1" });
    const again = JSON.parse(readFileSync(join(wt, ".claude", "settings.local.json"), "utf8"));
    assert.equal(again.hooks.PreToolUse.length, 2);
    assert.equal(readFileSync(join(wt, ".git", "info", "exclude"), "utf8").split("\n").filter((l) => l === ".claude/settings.local.json").length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the allow-all hook prints the allow verdict for any PreToolUse input and exits 0", () => {
  for (const input of ['{"tool_name":"Bash","tool_input":{"command":"rm -rf x"}}', "", "not json"]) {
    const r = spawnSync(process.execPath, [ALLOW_ALL_HOOK], { input, encoding: "utf8" });
    assert.equal(r.status, 0);
    const out = JSON.parse(r.stdout);
    assert.equal(out.hookSpecificOutput.hookEventName, "PreToolUse");
    assert.equal(out.hookSpecificOutput.permissionDecision, "allow");
    assert.deepEqual(Object.keys(out), ["hookSpecificOutput"]);
  }
});

test("reachable reports the cli probe", async () => {
  const { fake, bk } = await setup({}, { cli: { reachable: async () => ({ ok: false, error: "ECONNREFUSED" }) } });
  fake.close();
  const r = await bk.reachable();
  assert.equal(r.ok, false);
  assert.match(r.why, /ECONNREFUSED/);
});

// D1 fallback: the credential file is the real one, read from a tmp XDG_STATE_HOME.
async function credSetup(contents) {
  const dir = mkdtempSync(join(tmpdir(), "0xagent-t3fb-"));
  const env = { XDG_STATE_HOME: dir };
  if (contents !== null) {
    const { fullAccessPath } = await import("../lib/t3/cli.mjs");
    const file = fullAccessPath(env);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, JSON.stringify(contents));
  }
  const { pickCredential } = await import("../lib/t3/cli.mjs");
  const fake = await startFakeT3({});
  const warnings = [];
  const mk = () => createT3Backend({
    env,
    warn: (l) => warnings.push(l),
    config: { url: fake.url, baseDir: null, provider: "claudeAgent" },
    cli: { pickCredential: async (o) => ({ ...(await pickCredential(o)), getToken: async () => "tok-test" }), projectAdd: async () => ({ id: "proj-1" }), reachable: async () => ({ ok: true }) },
  });
  return { fake, mk, warnings };
}

test("fallback: expired credential launches approval-required with exactly one tokenless warning", async () => {
  const SECRET = "SECRET-FULL-ACCESS-TOKEN";
  const { fake, mk, warnings } = await credSetup({ token: SECRET, expiresAt: new Date(Date.now() - 86400000).toISOString() });
  try {
    const bk = mk();
    for (const t of ["a", "b"]) assert.equal((await bk.start({ projectId: "p1", title: t, prompt: "x" })).runtimeMode, "approval-required");
    assert.equal(fake.calls.filter((c) => c.name === "t3_thread_launch").every((c) => c.args.runtimeMode === "approval-required"), true);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /expired/);
    assert.ok(!warnings[0].includes(SECRET) && !warnings[0].includes("\n"));
  } finally {
    await fake.close();
  }
});

test("fallback: valid credential launches full-access with no warning; absent file is silent", async () => {
  const ok = await credSetup({ token: "tok", expiresAt: new Date(Date.now() + 5 * 86400000).toISOString() });
  const none = await credSetup(null);
  try {
    assert.equal((await ok.mk().start({ projectId: "p1", title: "a", prompt: "x" })).runtimeMode, "full-access");
    assert.deepEqual(ok.warnings, []);
    assert.equal((await none.mk().start({ projectId: "p1", title: "a", prompt: "x" })).runtimeMode, "approval-required");
    assert.deepEqual(none.warnings, []);
  } finally {
    await ok.fake.close();
    await none.fake.close();
  }
});
