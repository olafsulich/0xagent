import "./testkit.ts";
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { scratchRepo, TASK } from "./testkit.ts";
import { saveAsk } from "./store.ts";
import { appendJsonl } from "./fsx.ts";

// Drives `0xagent mcp` the way T3 or Claude Code does: one JSON-RPC message per line on stdio.
function server(repo: string) {
  const child = spawn(process.execPath, [join(import.meta.dirname, "cli.ts"), "mcp", "--cwd", repo], { stdio: ["pipe", "pipe", "pipe"], env: process.env });
  const waiting = new Map<number, (m: any) => void>();
  const stray: string[] = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    const m = JSON.parse(line); // anything on stdout that is not JSON fails the test here
    if (waiting.has(m.id)) { waiting.get(m.id)!(m); waiting.delete(m.id); } else stray.push(line);
  });
  let n = 0;
  const request = (method: string, params: unknown = {}): Promise<any> => new Promise((resolve) => {
    const id = ++n;
    waiting.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  const notify = (method: string): void => { child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method })}\n`); };
  const close = (): Promise<number | null> => new Promise((resolve) => { child.on("close", resolve); child.stdin.end(); });
  return { request, notify, close, stray };
}

test("mcp: initialize, tools/list and tool calls that run the CLI", async () => {
  const repo = scratchRepo({ "tasks/0001-quiz.md": TASK });
  saveAsk(repo, { id: "q1", question: "Which copy?", options: [{ key: "a", label: "short" }, { key: "b", label: "long" }], recommended: "a", reason: "", reversible: true, route: "now", routeWhy: "", status: "open", created: "" });
  appendJsonl(join(repo, ".0xagent", "inbox.jsonl"), { id: "i1", ts: "2026-12-11T10:00:00Z", kind: "tell", taskRef: "tasks/0001", text: "PR merged" });
  const s = server(repo);
  try {
    const init = await s.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
    assert.equal(init.result.protocolVersion, "2025-06-18");
    assert.equal(init.result.serverInfo.name, "0xagent");
    assert.ok(init.result.capabilities.tools);
    s.notify("notifications/initialized");
    assert.deepEqual((await s.request("ping")).result, {});

    const { tools } = (await s.request("tools/list")).result;
    const names = tools.map((t: any) => t.name);
    for (const n of ["task_new", "task_start", "status", "steer", "stop", "asks", "answer", "inbox", "guide", "capabilities", "events", "swarm", "decider"]) assert.ok(names.includes(n), n);
    for (const t of tools) assert.equal(t.inputSchema.type, "object", t.name);
    assert.deepEqual(tools.find((t: any) => t.name === "steer").inputSchema.required, ["run", "text"]);

    const asks = (await s.request("tools/call", { name: "asks", arguments: {} })).result;
    assert.ok(!asks.isError);
    assert.match(asks.content[0].text, /q1 \[now\] Which copy\?\n {3}a\) short \*  b\) long/);

    const inbox = (await s.request("tools/call", { name: "inbox", arguments: {} })).result;
    assert.match(inbox.content[0].text, /tell tasks\/0001: PR merged/);

    const caps = (await s.request("tools/call", { name: "capabilities", arguments: { json: true } })).result;
    const c = JSON.parse(caps.content[0].text);
    assert.equal(c.runtime.name, "t3");
    assert.equal(c.models.find((m: any) => m.template === "lead").model, "claude/claude-opus-5-5");

    // A CLI failure comes back as a tool error with its message, not a protocol error.
    const bad = (await s.request("tools/call", { name: "steer", arguments: { run: "r-none", text: "hi" } })).result;
    assert.equal(bad.isError, true);
    assert.ok(bad.content[0].text.length > 0);
    const missing = (await s.request("tools/call", { name: "answer", arguments: { id: "q1" } })).result;
    assert.equal(missing.isError, true);
    assert.match(missing.content[0].text, /text is required/);

    // Free text that starts with dashes is text, not a flag.
    const answered = (await s.request("tools/call", { name: "answer", arguments: { id: "q1", text: "--b, the long one" } })).result;
    assert.ok(!answered.isError, answered.content[0].text);
    assert.match(answered.content[0].text, /answered q1: .*--b, the long one/);

    assert.equal((await s.request("nope/method")).error.code, -32601);
    assert.equal((await s.request("tools/call", { name: "nope" })).error.code, -32602);
  } finally {
    assert.equal(await s.close(), 0);
  }
  assert.deepEqual(s.stray, []);
});

test("mcp: merge and unhold are refused when the server runs inside a run; hold is not", async () => {
  const repo = scratchRepo({ "tasks/0001-quiz.md": TASK });
  process.env.OXAGENT_RUN = "r-a-worker"; // what a run's session carries; the server and its CLI calls inherit it
  const s = server(repo);
  try {
    await s.request("initialize", { protocolVersion: "2025-06-18" });
    const call = async (name: string, args: Record<string, unknown>) => (await s.request("tools/call", { name, arguments: args })).result;
    const merge = await call("merge", { pr: "7", reviewed: "abcdef1", reason: "because" });
    assert.equal(merge.isError, true);
    assert.match(merge.content[0].text, /merge is for Olaf.*not for a run \(r-a-worker\)/);
    const unhold = await call("unhold", { pr: "7" });
    assert.equal(unhold.isError, true);
    assert.match(unhold.content[0].text, /unhold is for Olaf/);
    const hold = await call("hold", { pr: "7" });
    assert.equal(hold.isError, true);
    assert.match(hold.content[0].text, /no open PR for "7"/); // it got past the caller check
  } finally {
    delete process.env.OXAGENT_RUN;
    await s.close();
  }
});
