import "./testkit.ts";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { scratchRepo } from "./testkit.ts";
import { runtimeFor, t3State } from "./runtime.ts";
import { createHcRuntime, createHeadlessRuntime, harnessArgv, harnessFor, hcState, headlessState } from "./runtimes.ts";
import type { HeadlessSession } from "./runtimes.ts";

const settingsOf = (argv: string[]): any => JSON.parse(readFileSync(argv[argv.indexOf("--settings") + 1], "utf8"));

test("harness: Claude models run in Claude Code, every other provider in Pi", () => {
  assert.equal(harnessFor("claude-code"), "claude");
  assert.equal(harnessFor("claude"), "claude");
  assert.equal(harnessFor("pi"), "pi");
  assert.equal(harnessFor("openai-codex"), "pi");
  assert.deepEqual(harnessArgv({ harness: "pi", provider: "pi", model: "default", prompt: "go" }), ["pi", "--approve", "--", "go"]);
  assert.deepEqual(harnessArgv({ harness: "pi", provider: "openai-codex", model: "gpt-6-luna", prompt: "go", headless: true, sessionId: "s1" }),
    ["pi", "--mode", "json", "-p", "--session-id", "s1", "--provider", "openai-codex", "--model", "gpt-6-luna", "--approve", "--", "go"]);
  assert.deepEqual(harnessArgv({ harness: "claude", provider: "claude-code", model: "opus", prompt: "go", settings: "/s.json", headless: true, sessionId: "s1", resume: true }),
    ["claude", "-p", "--output-format", "stream-json", "--verbose", "--resume", "s1", "--model", "opus", "--settings", "/s.json", "--", "go"]);
});

test("hc: a pane runs the harness with the run id, the hooks and no built-in subagents; state from hc's status", async () => {
  const repo = scratchRepo();
  const calls: { method: string; params: any }[] = [];
  const terms: Record<string, any> = {};
  const call = async (method: string, params: any): Promise<any> => {
    calls.push({ method, params });
    if (method === "terminal.list") return { terminals: Object.values(terms).filter((t) => t.labels.oxagent_run === params.labels.oxagent_run) };
    if (method === "terminal.run") { const address = `t${calls.length}`; terms[address] = { address, state: "live", status: null, turn: 0, labels: params.labels }; return { address }; }
    if (method === "terminal.get") { if (!terms[params.terminal]) throw Object.assign(new Error("gone"), { kind: "not_found" }); return terms[params.terminal]; }
    if (method === "terminal.kill") { terms[params.terminal] = { ...terms[params.terminal], state: "finished", reason: "killed" }; return {}; }
    if (method === "terminal.rm") { delete terms[params.terminal]; return {}; }
    return {};
  };
  const rt = createHcRuntime({ main: repo, call, pollMs: 5 });
  const { projectId } = await rt.openWorkspace({ worktree: "/w/t1", title: "x" });
  const h = await rt.start({ projectId, title: "lead · 0001", provider: "claude-code", model: "opus", prompt: "do it", requestKey: "r-abc" });
  const run = calls.find((c) => c.method === "terminal.run")!.params;
  assert.equal(run.cwd, "/w/t1");
  assert.equal(run.env.OXAGENT_RUN, "r-abc");
  assert.equal(run.labels.oxagent_run, "r-abc");
  assert.ok(run.no_parent && run.outlive_parent && run.no_notify);
  assert.deepEqual(run.argv.slice(0, 3), ["claude", "--model", "opus"]);
  assert.equal(run.argv.at(-1), "do it");
  const s = settingsOf(run.argv);
  assert.deepEqual(s.permissions.deny, ["Agent", "Task"]);
  assert.equal(s.env.OXAGENT_RUN, "r-abc");
  assert.match(JSON.stringify(s.hooks.PreToolUse), /hook\.ts.*pre/);
  assert.match(JSON.stringify(s.hooks.Stop), /hook\.ts.*stop/);

  // A retry of the same run finds the live pane.
  const again = await rt.start({ projectId, title: "lead · 0001", provider: "claude-code", model: "opus", prompt: "do it", requestKey: "r-abc" });
  assert.equal(again.threadId, h.threadId);
  assert.equal(calls.filter((c) => c.method === "terminal.run").length, 1);

  const pi = await rt.start({ projectId, title: "verifier", provider: "pi", model: "default", prompt: "check", requestKey: "r-def" });
  const piRun = calls.filter((c) => c.method === "terminal.run")[1].params;
  assert.equal(piRun.argv[0], "pi");
  assert.equal(piRun.env.PI_PROGRAM_STATUS, "1");
  assert.ok(!piRun.argv.includes("--settings"));

  assert.equal((await rt.status(h)).state, "working");
  const { events: e0, cursor } = await rt.events([h.threadId, pi.threadId], null, 20);
  assert.deepEqual(e0, []);
  terms[h.threadId].status = { state: "blocked" };
  let r = await rt.events([h.threadId, pi.threadId], cursor, 1000);
  assert.deepEqual(r.events.map((e) => [e.name, e.threadId]), [["needs-input", h.threadId]]);
  terms[h.threadId].status = { state: "working" };
  r = await rt.events([h.threadId], r.cursor, 1000);
  assert.equal(r.events[0].name, "input-resolved");
  terms[h.threadId] = { ...terms[h.threadId], status: { state: "idle" }, turn: 1 };
  r = await rt.events([h.threadId], r.cursor, 1000);
  assert.deepEqual([r.events[0].name, r.events[0].outcome], ["settled", "completed"]);

  assert.deepEqual(await rt.send(h, "more", "queue"), { delivered: true });
  assert.deepEqual(calls.at(-1), { method: "terminal.send", params: { terminal: h.threadId, text: "more" } });
  await rt.stop(h);
  assert.equal((await rt.status(h)).state, "stopped");
  await rt.archive(h);
  assert.equal(terms[h.threadId], undefined);
});

test("hc state: idle before the first turn is still starting; an exit maps to settled, error or stopped", () => {
  assert.equal(hcState({ state: "live", status: { state: "idle" }, turn: 0 }), "working");
  assert.equal(hcState({ state: "live", status: { state: "done" }, turn: 2 }), "settled");
  assert.equal(hcState({ state: "live", status: { state: "error" }, turn: 1 }), "error");
  assert.equal(hcState({ state: "finished", reason: "exited", exit_code: 0 }), "settled");
  assert.equal(hcState({ state: "finished", reason: "exited", exit_code: 1 }), "error");
  assert.equal(hcState({ state: "finished", reason: "killed" }), "stopped");
  assert.equal(hcState(null), "stopped");
});

test("headless: one detached process per turn, state kept on disk, queue waits for the turn and steer kills it", async () => {
  const repo = scratchRepo();
  const spawned: { args: string[]; o: any; pid: number }[] = [];
  const live = new Set<number>();
  const killed: number[] = [];
  let pid = 100;
  const spawn = (cmd: string, args: string[], o: any) => { assert.equal(cmd, "sh"); const p = ++pid; live.add(p); spawned.push({ args, o, pid: p }); return { pid: p, unref() {} }; };
  const opts = { main: repo, spawn, alive: (p: number) => live.has(p), kill: (p: number) => { killed.push(p); live.delete(p); }, pollMs: 5 };
  const rt = createHeadlessRuntime(opts);
  const h = await rt.start({ projectId: "/w/t1", title: "lead", provider: "claude-code", model: "claude-haiku-5-5", prompt: "say ok", requestKey: "r-1" });
  const first = spawned[0];
  assert.ok(first.o.detached);
  assert.equal(first.o.cwd, "/w/t1");
  assert.equal(first.o.env.OXAGENT_RUN, "r-1");
  const argv = first.args.slice(3);
  assert.deepEqual(argv.slice(0, 6), ["claude", "-p", "--output-format", "stream-json", "--verbose", "--session-id"]);
  assert.deepEqual(settingsOf(argv).permissions.deny, ["Agent", "Task"]);
  assert.equal(argv.at(-1), "say ok");

  // A new runtime object (the next CLI call) sees the same session; a retry starts nothing.
  const rt2 = createHeadlessRuntime(opts);
  assert.equal((await rt2.start({ projectId: "/w/t1", title: "lead", provider: "claude-code", model: "x", prompt: "say ok", requestKey: "r-1" })).threadId, h.threadId);
  assert.equal(spawned.length, 1);
  assert.equal((await rt2.status(h)).state, "working");
  const { cursor } = await rt2.events([h.threadId], null, 10);

  // The turn ends: exit code 0 is settled.
  const s = JSON.parse(readFileSync(`${repo}/.0xagent/headless/${h.threadId}.json`, "utf8")) as HeadlessSession;
  live.delete(first.pid);
  writeFileSync(s.exitFile, "0\n");
  const r = await rt2.events([h.threadId], cursor, 1000);
  assert.deepEqual([r.events[0]?.name, r.events[0]?.outcome], ["settled", "completed"]);

  // Idle: a send resumes the same session at once.
  await rt2.send(h, "again", "queue");
  const resume = spawned[1].args;
  assert.ok(!resume[1].includes("kill -0"));
  assert.deepEqual(resume.slice(resume.indexOf("--resume"), resume.indexOf("--resume") + 2), ["--resume", s.sessionId]);
  assert.equal((await rt2.status(h)).state, "working");
  // Working: queue waits for this turn's process; steer kills it first.
  await rt2.send(h, "later", "queue");
  assert.match(spawned[2].args[1], new RegExp(`kill -0 ${spawned[1].pid}`));
  assert.deepEqual(killed, []);
  await rt2.send(h, "now", "steer");
  assert.deepEqual(killed, [spawned[2].pid]);
  assert.ok(!spawned[3].args[1].includes("kill -0"));

  await rt2.stop(h);
  assert.equal((await rt2.status(h)).state, "stopped");
  assert.equal(headlessState({ ...s, stopped: false, exitFile: `${repo}/nope` }, () => false), "error");
});

test("headless with Pi: json mode, its own session id, no settings file", async () => {
  const repo = scratchRepo();
  const spawned: string[][] = [];
  const rt = createHeadlessRuntime({ main: repo, spawn: (_c, args) => { spawned.push(args); return { pid: 7, unref() {} }; }, alive: () => true });
  await rt.start({ projectId: "/w", title: "verifier", provider: "pi", model: "default", prompt: "check", requestKey: "r-2" });
  const argv = spawned[0].slice(3);
  assert.deepEqual(argv.slice(0, 5), ["pi", "--mode", "json", "-p", "--session-id"]);
  assert.ok(!argv.includes("--settings"));
});

test("runtimeFor: t3, hc and headless; reachable names what is missing", async () => {
  const repo = scratchRepo();
  assert.equal(runtimeFor("hc", { main: repo }).name, "hc");
  assert.equal(runtimeFor("headless", { main: repo }).name, "headless");
  assert.throws(() => runtimeFor("tmux", { main: repo }), /unknown runtime/);
  const empty = { PATH: "/nonexistent" };
  const hc = await createHcRuntime({ main: repo, env: empty, call: async () => ({}) }).reachable();
  assert.equal(hc.ok, false);
  assert.match(hc.why, /hc and claude and pi not found on PATH/);
  const hl = await createHeadlessRuntime({ main: repo, env: empty }).reachable();
  assert.match(hl.why, /claude and pi not found/);
  const down = await createHcRuntime({ main: repo, call: async () => { throw new Error("no socket"); } }).reachable();
  if (!down.why.includes("not found")) assert.match(down.why, /herdr-core is not running \(no socket\)/);
});

test("t3: a steer to an idle session starts its next turn instead of failing", async () => {
  const { createT3Runtime } = await import("./runtime.ts");
  const { T3McpError } = await import("./t3/mcp.mjs");
  const modes: string[] = [];
  const call = async (_name: string, args: any) => {
    modes.push(args.mode);
    if (args.mode === "steer") throw new T3McpError("thread_not_sendable: Thread x has no running turn that can be steered.");
    return {};
  };
  assert.deepEqual(await createT3Runtime({ call }).send({ runtime: "t3", threadId: "x" }, "hi", "steer"), { delivered: true });
  assert.deepEqual(modes, ["steer", "queue"]);
});

test("t3: a thread with a pending request needs input, whatever its turn status says, until it ends", () => {
  assert.equal(t3State("waiting", 1), "needs-input");
  assert.equal(t3State("running", 1), "needs-input");
  assert.equal(t3State("running", 0), "working");
  assert.equal(t3State("completed", 1), "settled");
});

test("t3: the events of one poll come back in the order they happened, not grouped by type", async () => {
  const { createT3Runtime } = await import("./runtime.ts");
  // T3 polls one event type at a time; each event's data carries occurredAt.
  const event = (second: string, extra = {}) => ({ eventId: `e${second}`, data: { threadId: "x", occurredAt: `2026-12-14T10:00:${second}.000Z`, ...extra } });
  const feed: Record<string, unknown[]> = {
    "thread.run_settled": [event("03", { outcome: "completed" })],
    "thread.needs_input": [event("02")],
    "thread.input_resolved": [event("01")],
  };
  const rt = createT3Runtime({ poll: async (name) => ({ events: feed[name] ?? [], cursor: "c" }) });
  const { events } = await rt.events(["x"], null, 1);
  assert.deepEqual(events.map((e) => e.name), ["input-resolved", "needs-input", "settled"]);
});

test("t3: the sign-in is full-access with its expiry, warns within 5 days, and says how to sign in when missing or expired", async () => {
  const { createT3Runtime, EXPIRY_WARN_MS } = await import("./runtime.ts");
  const { writeFullAccess } = await import("./t3/cli.mjs");
  const env = { HOME: mkdtempSync(join(tmpdir(), "0xa-home-")) };
  const modes: string[] = [];
  const call = async (_name: string, args: any) => { modes.push(args.runtimeMode); return { threadId: "x" }; };
  const rt = createT3Runtime({ env, call }); // one runtime throughout, as a watcher holds it
  const sign = (ms: number): string => { const expiresAt = new Date(Date.now() + ms).toISOString(); writeFullAccess({ token: "secret-token", expiresAt }, env); return expiresAt; };
  const start = () => rt.start({ projectId: "p", title: "t", provider: "claude", model: "m", prompt: "go", requestKey: "r" });

  const missing = await rt.credential!();
  assert.deepEqual([missing.ceiling, missing.expiresAt], ["approval-required", null]);
  assert.match(missing.warning!, /no full-access credential.*0xagent t3 login/);
  assert.equal((await start()).runtimeMode, "approval-required");

  const far = sign(EXPIRY_WARN_MS + 60_000);
  assert.deepEqual(await rt.credential!(), { ceiling: "full-access", expiresAt: far, warning: null });
  assert.equal((await start()).runtimeMode, "full-access");
  assert.deepEqual(modes, ["approval-required", "full-access"]);

  const near = sign(EXPIRY_WARN_MS - 60_000);
  const soon = await rt.credential!();
  assert.equal(soon.ceiling, "full-access");
  assert.ok(soon.warning!.includes(near) && soon.warning!.includes("0xagent t3 login"));
  assert.ok(!JSON.stringify(soon).includes("secret-token"));

  const past = sign(-60_000);
  const expired = await rt.credential!();
  assert.equal(expired.ceiling, "approval-required");
  assert.match(expired.warning!, new RegExp(`expired at ${past}.*0xagent t3 login`));
});

test("t3: a pending request that is not in the question list is a permission prompt", async () => {
  const { createT3Runtime } = await import("./runtime.ts");
  const kind = async (list: unknown, pendingRequestCount: number) => {
    const asked: any[] = [];
    const call = async (name: string, args: any) => { asked.push([name, args]); return name === "t3_pending_request" ? list : { thread: { pendingRequestCount } }; };
    const got = await createT3Runtime({ call }).inputKind!({ runtime: "t3", threadId: "x" });
    assert.deepEqual(asked[0], ["t3_pending_request", { action: "list", threadId: "x" }]);
    return got;
  };
  assert.equal(await kind({ requestIds: [] }, 1), "permission");
  assert.equal(await kind({ requestIds: ["q"] }, 1), "user_input");
  assert.equal(await kind({ requestIds: [] }, 0), null);
  assert.equal(await kind("unexpected", 1), null);
});
