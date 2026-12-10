// The t3 watcher and wakes (docs/backends.md "t3 watch and wakes"): lead and worker states from T3 events only,
// the needs-input webhook with options and link, finish wakes into the lead thread by queue/now. A fake adapter
// (test/fixtures/t3-watch-adapter.mjs, through OXAGENT_T3_ADAPTER) stands in for T3; the webhook receiver is a local
// HTTPS server. Nothing reaches 127.0.0.1:3773.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { t3EventState, t3JobThreads, watchJobT3 } from "../lib/watch.mjs";

const root = join(import.meta.dirname, "..");
const OXAGENT = join(root, "bin", "0xagent.mjs");
const ADAPTER = join(import.meta.dirname, "fixtures", "t3-watch-adapter.mjs");

// ---- pure and in-memory -------------------------------------------------------------------------------------

test("t3EventState maps events per D2", () => {
  const ev = (name, outcome = null) => ({ name, outcome });
  assert.equal(t3EventState(ev("thread.needs_input")), "needs-input");
  assert.equal(t3EventState(ev("thread.input_resolved")), "working");
  assert.equal(t3EventState(ev("thread.run_settled", "completed")), "settled");
  assert.equal(t3EventState(ev("thread.run_settled", "failed")), "error");
  assert.equal(t3EventState(ev("thread.run_settled", "interrupted")), "stopped");
  assert.equal(t3EventState(ev("thread.run_settled", "cancelled")), "stopped");
  assert.equal(t3EventState(ev("thread.something_else")), null);
});

test("t3JobThreads lists the lead, workers and the verifier", () => {
  const got = t3JobThreads({ lead: { threadId: "L" }, workers: [{ threadId: "A" }, { threadId: "V", role: "verifier" }, { name: "no-thread" }, { threadId: "A" }] });
  assert.deepEqual(got, { lead: "L", ids: ["L", "A", "V"] });
});

const running = { id: "j1", title: "T", status: "running", backend: "t3", lead: { threadId: "L" }, workers: [{ name: "w1", threadId: "W" }] };

// A watcher over scripted batches; the job turns done once they are used up.
function harness(batches, { question, status } = {}) {
  const posts = [];
  const states = new Map();
  const seen = [];
  const queue = [...batches];
  const job = { ...running };
  const bk = {
    async events({ threadIds }) {
      const events = (queue.shift() || []).filter((e) => threadIds.includes(e.threadId));
      if (!queue.length) job.status = "done";
      return { events, cursor: "c", source: "poll" };
    },
    async question() {
      return question || { question: null, shown: false, popup: null, kind: null, requestId: null, options: [], link: null };
    },
    async status() {
      return status || { state: "working", link: null };
    },
  };
  const deps = { loadJob: async () => job, post: async (p) => posts.push(p), log: () => {}, sleep: async () => {}, now: () => 0, onState: (t, s) => seen.push([t, s]) };
  const run = () => watchJobT3({ jobId: "j1", bk, deps, states, graceMs: 1 });
  return { run, posts, states, seen, deps, job };
}
const ev = (name, threadId, outcome = null) => ({ name, threadId, outcome, runId: null, at: "t" });
const ASK = { question: "Which color?", shown: true, popup: null, kind: "question", requestId: "r1", options: [{ label: "red", description: "Choose red" }, { label: "blue", description: "Choose blue" }], link: "https://t3.example/thread/L" };

test("a lead needs_input posts one needs-input webhook with options and the thread link", async () => {
  const h = harness([[ev("thread.needs_input", "L")], [ev("thread.needs_input", "L")], []], { question: ASK });
  const r = await h.run();
  assert.equal(r.exit, "terminal");
  assert.equal(h.posts.length, 1, "the same episode is posted once");
  const p = h.posts[0];
  assert.equal(p.kind, "needs-input");
  assert.equal(p.status, "blocked");
  assert.equal(p.question, "Which color?");
  assert.deepEqual(p.options, ASK.options);
  assert.equal(p.link, "https://t3.example/thread/L");
  assert.equal(p.job, "j1");
  assert.equal(JSON.stringify(p).includes('"pane"'), false);
});

test("an event for a thread outside the job is ignored", async () => {
  const h = harness([[ev("thread.needs_input", "OTHER"), ev("thread.run_settled", "OTHER", "failed")], []], { question: ASK });
  await h.run();
  assert.equal(h.posts.length, 0);
  assert.deepEqual(h.seen, []);
  assert.equal(h.states.has("OTHER"), false);
});

test("the watcher passes the adapter's opaque cursor back unchanged and logs the events source", async () => {
  // The real adapter's cursor is an object ({ poll, seen }), not a string; its source is "poll" or "wait".
  const calls = [];
  const logs = [];
  const cursors = [{ poll: { "thread.run_settled": "a" }, seen: {} }, { poll: { "thread.run_settled": "b" }, seen: { W: "working" } }, { poll: { "thread.run_settled": "c" }, seen: {} }];
  const sources = ["poll", "poll", "wait"];
  const job = { ...running };
  let n = 0;
  const bk = {
    async events(arg) {
      calls.push({ cursor: arg.cursor, timeoutMs: arg.timeoutMs, threadIds: arg.threadIds });
      const i = n++;
      if (i === 2) job.status = "done";
      return { events: [], cursor: cursors[i], source: sources[i] };
    },
    async question() { return { question: null, options: [], link: null }; },
    async status() { return { state: "working", link: null }; },
  };
  const deps = { loadJob: async () => job, post: async () => {}, log: (m) => logs.push(m), sleep: async () => {}, now: () => 0 };
  await watchJobT3({ jobId: "j1", bk, deps, waitMs: 1234 });
  assert.equal(calls[0].cursor, null);
  assert.equal(calls[1].cursor, cursors[0], "the same object, unchanged");
  assert.equal(calls[2].cursor, cursors[1]);
  assert.ok(calls.every((c) => c.timeoutMs === 1234 && c.threadIds.join() === "L,W"));
  assert.deepEqual(logs.filter((m) => m.includes("events source")), ["t3 events source: poll", "t3 events source: wait (events/poll unavailable; t3_thread_wait fallback)"]);
});

test("input_resolved returns the lead to working and a later needs_input is a new episode", async () => {
  const h = harness([[ev("thread.needs_input", "L")], [ev("thread.input_resolved", "L")], [ev("thread.needs_input", "L")], []], { question: ASK });
  await h.run();
  assert.equal(h.posts.length, 2);
  assert.deepEqual(h.seen.map(([, s]) => s), ["needs-input", "working", "needs-input"]);
});

test("failed is error and interrupted is stopped; a worker needs_input posts nothing", async () => {
  const h = harness([[ev("thread.run_settled", "W", "failed")], [ev("thread.run_settled", "W", "interrupted")], [ev("thread.needs_input", "W")], []], { question: ASK });
  await h.run();
  assert.deepEqual(h.seen, [["W", "error"], ["W", "stopped"], ["W", "needs-input"]]);
  assert.equal(h.posts.length, 0);
});

test("a settled lead with no live workers posts one stuck after the grace; with live workers it waits", async () => {
  const stuck = harness([[ev("thread.run_settled", "L", "completed")], [], []]);
  stuck.deps.now = (() => { let t = 0; return () => (t += 5); })();
  stuck.deps.workersLive = async () => false;
  await stuck.run();
  assert.equal(stuck.posts.length, 1);
  assert.equal(stuck.posts[0].kind, "stuck");
  const waiting = harness([[ev("thread.run_settled", "L", "completed")], [], []]);
  waiting.deps.now = (() => { let t = 0; return () => (t += 5); })();
  waiting.deps.workersLive = async () => true;
  await waiting.run();
  assert.equal(waiting.posts.length, 0);
});

test("the t3 watcher never reads thread text", () => {
  const src = readFileSync(join(root, "lib", "watch.mjs"), "utf8");
  const t3Part = src.slice(src.indexOf("export function t3EventState"));
  assert.equal(/tail\(/.test(t3Part), false);
  assert.equal(/tail\(/.test(src), false);
});

// ---- the CLI with a fake adapter ---------------------------------------------------------------------------

const bases = [];
process.on("exit", () => {
  for (const b of bases) rmSync(b, { recursive: true, force: true });
});

function scratch(extraEnv = {}, runEnv = {}) {
  const base = mkdtempSync(join(tmpdir(), "0xagent-t3-watch-"));
  bases.push(base);
  const bin = join(base, "bin");
  const repo = join(base, "repo");
  const t3 = join(base, "t3");
  for (const d of [bin, repo, t3, join(base, "home")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(bin, "claude"), `#!/bin/sh\necho "Options:"\necho "  --model <model>   Model alias (e.g. 'sonnet', 'haiku' or 'opus') or full name."\n`);
  writeFileSync(join(bin, "agent-browser"), "#!/bin/sh\necho '{}'\n");
  for (const n of ["hc", "herdr"]) writeFileSync(join(bin, n), `#!/bin/sh\necho "${n} $*" >> "${base}/terminal.log"\nexit 1\n`);
  for (const n of ["hc", "claude", "agent-browser", "herdr"]) chmodSync(join(bin, n), 0o755);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: join(base, "home"), XDG_RUNTIME_DIR: join(base, "run"), XDG_CONFIG_HOME: join(base, "config"), OXAGENT_T3_ADAPTER: ADAPTER, T3W_DIR: t3, OXAGENT_NO_WATCH: "1", OXAGENT_MEMORY_GUARD: "off", AGENT_BROWSER_SOCKET_DIR: "", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", ...extraEnv };
  for (const k of ["OXAGENT_JOB", "OXAGENT_BACKEND", "T3CODE_THREAD_ID", "OXAGENT_WORKER"]) delete env[k];
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, env });
  execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "init"], { cwd: repo, env });
  const oxagent = (args, more = {}) => spawnSync(process.execPath, [OXAGENT, ...args, "--cwd", repo], { encoding: "utf8", env: { ...env, ...more } });
  assert.equal(oxagent(["init"]).status, 0);
  const made = oxagent(["new", "--title", "t3 watch", "--goal", "g", "--no-gate", "--backend", "t3"]);
  assert.equal(made.status, 0, made.stderr);
  const id = made.stdout.trim();
  const run = oxagent(["run", id], runEnv);
  assert.equal(run.status, 0, run.stderr);
  const file = join(repo, ".0xagent", "jobs", `${id}.json`);
  const jobOf = () => JSON.parse(readFileSync(file, "utf8"));
  const edit = (fn) => {
    const job = jobOf();
    fn(job);
    writeFileSync(file, JSON.stringify(job, null, 2));
  };
  const resultFile = join(repo, ".0xagent", "jobs", id, "results", "w1.json");
  mkdirSync(join(repo, ".0xagent", "jobs", id, "results"), { recursive: true });
  // The lead is th-1 (the fake's first start); one worker thread, with its result path.
  edit((j) => {
    j.workers = [{ name: "w1", threadId: "th-w1", kind: "claude", role: "builder", task: "t", startedAt: "2026-12-06T00:00:00.000Z", result: resultFile, note: join(repo, ".0xagent", "jobs", id, "notes", "w1.txt") }];
  });
  const calls = () => {
    try {
      return readFileSync(join(t3, "calls.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  };
  const callsOf = (m) => calls().filter((c) => c.method === m).map((c) => c.args);
  const put = (name, data) => writeFileSync(join(t3, name), JSON.stringify(data));
  const push = (event) => appendFileSync(join(t3, "events.jsonl"), `${JSON.stringify({ at: "t", runId: null, outcome: null, ...event })}\n`);
  return { base, repo, env, id, oxagent, jobOf, edit, resultFile, calls, callsOf, put, push, lead: "th-1" };
}

const waitFor = async (fn, what, ms = 15000) => {
  const end = Date.now() + ms;
  for (;;) {
    const got = await fn();
    if (got) return got;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
};

function receiver() {
  const dir = mkdtempSync(join(tmpdir(), "0xagent-t3-cert-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"), "-days", "1", "-nodes", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "ignore" });
  const hits = [];
  const server = createServer({ cert: readFileSync(join(dir, "cert.pem")), key: readFileSync(join(dir, "key.pem")) }, (req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      hits.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      res.writeHead(204).end();
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ hits, port: server.address().port, ca: join(dir, "cert.pem"), close: () => { server.close(); rmSync(dir, { recursive: true, force: true }); } })));
}

function startWatcher(t, extra = {}) {
  const child = spawn(process.execPath, [OXAGENT, "watch", t.id, "--cwd", t.repo], { env: { ...t.env, OXAGENT_WATCH_POLL_MS: "200", ...extra }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (c) => (out += c));
  child.stderr.on("data", (c) => (out += c));
  const exited = new Promise((r) => child.on("close", () => r(out)));
  return { child, log: () => out, exited };
}

test("0xagent watch on a t3 job posts one needs-input webhook with options and link, ignores foreign threads", async () => {
  const rx = await receiver();
  const t = scratch();
  try {
    mkdirSync(join(t.repo, ".0xagent", "secrets"), { recursive: true });
    const envFile = join(t.repo, ".0xagent", "secrets", "finish-webhook.env");
    writeFileSync(envFile, `WEBHOOK_URL=https://127.0.0.1:${rx.port}/hook\nWEBHOOK_KEY=k-test\n`, { mode: 0o600 });
    chmodSync(envFile, 0o600);
    const lead = t.lead;
    t.put("question.json", { [lead]: { question: "Which color?", shown: true, popup: null, kind: "question", requestId: "r1", options: [{ label: "red", description: "Choose red" }, { label: "blue", description: "Choose blue" }], link: "https://t3.example/thread/th-1" } });
    t.put("status.json", { [lead]: { state: "working" }, "th-w1": { state: "working" } });
    const w = startWatcher(t, { NODE_EXTRA_CA_CERTS: rx.ca });
    t.push({ name: "thread.needs_input", threadId: "th-foreign" });
    t.push({ name: "thread.needs_input", threadId: lead });
    await waitFor(() => rx.hits.length >= 1, "the webhook");
    t.push({ name: "thread.needs_input", threadId: lead });
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(rx.hits.length, 1, "one post per episode");
    const hit = rx.hits[0];
    assert.equal(hit.kind, "needs-input");
    assert.equal(hit.job, t.id);
    assert.equal(hit.question, "Which color?");
    assert.deepEqual(hit.options.map((o) => o.label), ["red", "blue"]);
    assert.equal(hit.link, "https://t3.example/thread/th-1");
    // input_resolved, then a new question, is a new episode.
    t.push({ name: "thread.input_resolved", threadId: lead });
    await new Promise((r) => setTimeout(r, 500));
    t.push({ name: "thread.needs_input", threadId: lead });
    await waitFor(() => rx.hits.length >= 2, "the second episode's webhook");
    t.edit((j) => (j.status = "done"));
    const log = await w.exited;
    assert.match(log, /needs-input blocked/);
    assert.equal(rx.hits.length, 2);
    assert.doesNotMatch(log, /k-test|127\.0\.0\.1:\d+\/hook/, "no key or webhook url in the log");
    assert.deepEqual(t.callsOf("tail"), []);
  } finally {
    rx.close();
  }
});

const resultOk = (t) => writeFileSync(t.resultFile, JSON.stringify({ worker: "w1", ok: true, result: "did it" }));

test("0xagent watch: a settled worker with a result file wakes the lead once, queue while the lead works", async () => {
  const t = scratch();
  t.put("status.json", { [t.lead]: { state: "working" }, "th-w1": { state: "working" } });
  const w = startWatcher(t);
  await waitFor(() => t.callsOf("status").length >= 2, "the watcher's first status seed");
  resultOk(t);
  t.push({ name: "thread.run_settled", threadId: "th-w1", outcome: "completed" });
  const sent = await waitFor(() => t.callsOf("prompt")[0], "the wake");
  assert.equal(sent.threadId, t.lead);
  assert.equal(sent.delivery, "queue");
  assert.match(sent.text, /0xagent wake: worker w1 finished \(ok\)/);
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(t.callsOf("prompt").length, 1, "one wake per result");
  t.edit((j) => (j.status = "done"));
  await w.exited;
});

test("0xagent wake on t3: now when the lead is idle, queue when it works, once per result", () => {
  for (const [leadState, delivery] of [["settled", "now"], ["working", "queue"]]) {
    const t = scratch();
    t.put("status.json", { [t.lead]: { state: leadState }, "th-w1": { state: "settled" } });
    resultOk(t);
    const first = t.oxagent(["wake", t.id]);
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /wake w1: wake (sent|queued mid-turn)/);
    const prompts = t.callsOf("prompt");
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0].delivery, delivery);
    assert.equal(prompts[0].threadId, t.lead);
    const again = t.oxagent(["wake", t.id]);
    assert.match(again.stdout, /nothing to wake/);
    assert.equal(t.callsOf("prompt").length, 1);
    assert.deepEqual(t.callsOf("tail"), []);
  }
});

test("a worker run that settled without a result file wakes ended-without-result after the grace; failed too", () => {
  for (const state of ["settled", "error"]) {
    const t = scratch({ OXAGENT_WAKE_GRACE_MS: "0" });
    t.put("status.json", { [t.lead]: { state: "working" }, "th-w1": { state } });
    const first = t.oxagent(["wake", t.id]);
    assert.match(first.stdout, /grace .* started/);
    assert.equal(t.callsOf("prompt").length, 0);
    const second = t.oxagent(["wake", t.id]);
    assert.match(second.stdout, /ended-without-result wake/);
    const [p] = t.callsOf("prompt");
    assert.match(p.text, /worker w1 ended its turn without a result/);
    if (state === "error") assert.match(p.text, /run failed/);
    assert.equal(p.delivery, "queue");
    assert.match(t.oxagent(["wake", t.id]).stdout, /nothing to wake/);
  }
});

test("a working worker, and an interrupted one with no result, wake nobody", () => {
  const t = scratch({ OXAGENT_WAKE_GRACE_MS: "0" });
  t.put("status.json", { [t.lead]: { state: "settled" }, "th-w1": { state: "working" } });
  resultOk(t);
  assert.match(t.oxagent(["wake", t.id]).stdout, /waiting: w1 is working/);
  rmSync(t.resultFile);
  t.put("status.json", { [t.lead]: { state: "settled" }, "th-w1": { state: "stopped" } });
  t.oxagent(["wake", t.id]);
  t.oxagent(["wake", t.id]);
  assert.equal(t.callsOf("prompt").length, 0);
});

test("0xagent run spawns a watcher for a t3 job although it has no pane; watch --dry-run describes it", async () => {
  const t = scratch({}, { OXAGENT_NO_WATCH: "0", OXAGENT_WATCH_POLL_MS: "200" });
  const job = t.jobOf();
  assert.ok(!job.pane, "a t3 job has no pane");
  assert.ok(Number.isInteger(job.watcherPid), "watcherPid recorded");
  const dry = t.oxagent(["watch", t.id, "--dry-run"]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /dry-run watch .* backend=t3 lead thread=th-1/);
  assert.match(dry.stdout, /options, link, threadId/);
  // Ends the watcher: the job is terminal at its next poll.
  t.edit((j) => (j.status = "done"));
  await waitFor(() => {
    try {
      process.kill(job.watcherPid, 0);
      return false;
    } catch {
      return true;
    }
  }, "the watcher to exit");
});
