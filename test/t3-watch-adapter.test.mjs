import assert from "node:assert/strict";
import test from "node:test";
import { createT3Backend, eventState } from "../lib/backend/t3.mjs";
import { startFakeT3, thread } from "./fixtures/t3-mcp-fake.mjs";

const cred = { kind: "mcp-client", ceiling: "approval-required", getToken: async () => "tok-test" };

async function setup(handlers) {
  const fake = await startFakeT3(handlers);
  const bk = createT3Backend({
    env: {},
    config: { url: fake.url, baseDir: null, provider: "claudeAgent" },
    cli: { pickCredential: async () => cred, projectAdd: async () => ({ id: "p1" }), reachable: async () => ({ ok: true }) },
  });
  return { fake, bk };
}

const ev = (name, threadId, extra = {}) => ({
  eventId: `e-${name}-${threadId}`,
  name,
  timestamp: "2026-12-06T00:00:00.000Z",
  data: { type: name, threadId, runId: `run-${threadId}`, outcome: null, occurredAt: "2026-12-06T00:00:01.000Z", ...extra },
});

test("events: poll source, only the job's thread ids, shape and cursor", async () => {
  const feed = {
    "thread.run_settled": [ev("thread.run_settled", "mcp:t1", { outcome: "completed" }), ev("thread.run_settled", "mcp:other", { outcome: "completed" })],
    "thread.needs_input": [ev("thread.needs_input", "mcp:t2")],
    "thread.input_resolved": [],
  };
  const { fake, bk } = await setup({ "events/poll": (p) => ({ events: feed[p.name], cursor: `c-${p.name}` }) });
  try {
    const r = await bk.events({ threadIds: ["mcp:t1", "mcp:t2"], timeoutMs: 0 });
    assert.equal(r.source, "poll");
    assert.deepEqual(r.events.map((e) => [e.name, e.threadId, e.runId, e.outcome]), [
      ["thread.run_settled", "mcp:t1", "run-mcp:t1", "completed"],
      ["thread.needs_input", "mcp:t2", "run-mcp:t2", null],
    ]);
    assert.equal(r.events[0].at, "2026-12-06T00:00:01.000Z");
    assert.equal(r.events.some((e) => e.threadId === "mcp:other"), false);
    const again = await bk.events({ threadIds: ["mcp:t1"], cursor: r.cursor, timeoutMs: 0 });
    const last = fake.called("events/poll").at(-1);
    assert.equal(last.args.cursor, "c-thread.input_resolved");
    assert.equal(again.source, "poll");
  } finally { fake.close(); }
});

test("events: events/poll errors fall back to t3_thread_wait plus status (source wait)", async () => {
  let status = "running";
  const { fake, bk } = await setup({
    t3_thread_read: () => ({ thread: thread({ status }), items: [] }),
    t3_thread_wait: (a) => { status = "completed"; return { threadId: a.threadId, status, timedOut: false }; },
  });
  try {
    const r = await bk.events({ threadIds: ["mcp:t1"], timeoutMs: 5000 });
    assert.equal(r.source, "wait");
    assert.equal(fake.called("t3_thread_wait").length, 1);
    assert.ok(fake.called("t3_thread_wait")[0].args.timeoutMs <= 5000);
    assert.equal(r.events.length, 1);
    assert.deepEqual([r.events[0].name, r.events[0].threadId, r.events[0].outcome], ["thread.run_settled", "mcp:t1", "completed"]);
    // the same state again is not re-emitted
    const next = await bk.events({ threadIds: ["mcp:t1"], cursor: r.cursor, timeoutMs: 0 });
    assert.deepEqual(next.events, []);
  } finally { fake.close(); }
});

test("events: wait fallback synthesizes needs_input and input_resolved", async () => {
  let t = thread({ status: "waiting", pendingRequestCount: 1 });
  const { fake, bk } = await setup({ t3_thread_read: () => ({ thread: t, items: [] }) });
  try {
    const a = await bk.events({ threadIds: ["mcp:t1"], timeoutMs: 0 });
    assert.deepEqual(a.events.map((e) => e.name), ["thread.needs_input"]);
    t = thread({ status: "running" });
    const b = await bk.events({ threadIds: ["mcp:t1"], cursor: a.cursor, timeoutMs: 0 });
    assert.deepEqual(b.events.map((e) => e.name), ["thread.input_resolved"]);
  } finally { fake.close(); }
});

test("eventState maps every D2 outcome", () => {
  assert.equal(eventState({ name: "thread.needs_input" }), "needs-input");
  assert.equal(eventState({ name: "thread.input_resolved" }), "working");
  assert.equal(eventState({ name: "thread.run_settled", outcome: "completed" }), "settled");
  assert.equal(eventState({ name: "thread.run_settled", outcome: "failed" }), "error");
  assert.equal(eventState({ name: "thread.run_settled", outcome: "interrupted" }), "stopped");
  assert.equal(eventState({ name: "thread.run_settled", outcome: "cancelled" }), "stopped");
});

const Q = {
  requestId: "req-1",
  questions: [{ id: "Which color?", header: "Color", question: "Which color?", options: [{ label: "red", description: "Choose red" }, { label: "blue", description: "Choose blue" }], multiSelect: false }],
};

test("question: pending question with structured options and link", async () => {
  const { fake, bk } = await setup({
    t3_thread_read: () => ({ thread: thread({ status: "waiting", pendingRequestCount: 1 }), items: [] }),
    t3_pending_request: (a) => (a.action === "list" ? { requestIds: ["req-1"] } : Q),
  });
  try {
    const r = await bk.question("mcp:t1");
    assert.equal(r.kind, "question");
    assert.equal(r.question, "Which color?");
    assert.equal(r.shown, true);
    assert.equal(r.popup, null);
    assert.equal(r.requestId, "req-1");
    assert.deepEqual(r.options, [{ label: "red", description: "Choose red" }, { label: "blue", description: "Choose blue" }]);
    assert.equal(r.link, "https://t3.example/t1");
    assert.deepEqual(fake.called("t3_pending_request").map((c) => [c.args.action, c.args.threadId, c.args.requestId]), [["list", "mcp:t1", undefined], ["read", "mcp:t1", "req-1"]]);
  } finally { fake.close(); }
});

test("question: approval from the latest approval_request item when the pending list is empty", async () => {
  const items = [
    { position: 20, type: "approval_request", text: "old approval" },
    { position: 23, type: "approval_request", text: "https://example.com" },
    { position: 22, type: "subagent", text: "fetch" },
  ];
  const { fake, bk } = await setup({
    t3_thread_read: () => ({ thread: thread({ status: "waiting", pendingRequestCount: 1 }), items }),
    t3_pending_request: () => ({ requestIds: [] }),
  });
  try {
    const r = await bk.question("mcp:t1");
    assert.equal(r.kind, "approval");
    assert.equal(r.question, "https://example.com");
    assert.equal(r.requestId, null);
    assert.deepEqual(r.options, []);
    assert.equal(r.link, "https://t3.example/t1");
  } finally { fake.close(); }
});

test("question: nothing pending", async () => {
  const { fake, bk } = await setup({ t3_pending_request: () => ({ requestIds: [] }) });
  try {
    const r = await bk.question("mcp:t1");
    assert.equal(r.question, null);
    assert.equal(r.kind, null);
    assert.deepEqual(r.options, []);
    assert.equal(r.shown, false);
  } finally { fake.close(); }
});

test("respond: sends the requestId and the label; a T3 error is ok false, not a throw", async () => {
  const { fake, bk } = await setup({
    t3_pending_request: (a) => (a.action === "read" ? Q : { sequence: 234 }),
  });
  try {
    assert.deepEqual(await bk.respond("mcp:t1", "req-1", "blue"), { ok: true });
    const sent = fake.called("t3_pending_request").find((c) => c.args.action === "respond");
    assert.equal(sent.args.requestId, "req-1");
    assert.equal(sent.args.threadId, "mcp:t1");
    assert.deepEqual(sent.args.answers, { "Which color?": "blue" });
  } finally { fake.close(); }
  const bad = await setup({
    t3_pending_request: (a) => {
      if (a.action === "read") return Q;
      const e = new Error("runtime_mode_escalation_denied");
      e.code = "runtime_mode_escalation_denied";
      throw e;
    },
  });
  try {
    const r = await bad.bk.respond("mcp:t1", "req-1", "red");
    assert.equal(r.ok, false);
    assert.match(r.error, /runtime_mode_escalation_denied/);
  } finally { bad.fake.close(); }
});

test("status carries the thread link", async () => {
  const { fake, bk } = await setup();
  try {
    assert.equal((await bk.status("mcp:t1")).link, "https://t3.example/t1");
  } finally { fake.close(); }
});
