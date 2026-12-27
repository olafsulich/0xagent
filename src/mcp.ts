#!/usr/bin/env node
// `0xagent mcp`: the front door as an MCP server on stdio (docs/design/factory.md §4 FrontDoor).
// Newline-delimited JSON-RPC 2.0, zero deps. Every tool call runs the CLI as a subprocess, so the
// server holds no state, cannot drift from the CLI, and a crash in one call cannot wedge the next.
// stdout carries protocol messages only; anything else goes to stderr.
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const CLI = join(import.meta.dirname, "cli.ts");
const PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const TIMEOUT_MS = 5 * 60 * 1000; // task start fetches and opens a T3 project; give it room

type Json = Record<string, unknown>;
interface Tool { name: string; description: string; inputSchema: Json; args: (p: Json) => string[] }

const str = (description: string): Json => ({ type: "string", description });
const boolean = (description: string): Json => ({ type: "boolean", description });
const schema = (properties: Record<string, Json>, required: string[] = []): Json => ({ type: "object", properties, required, additionalProperties: false });
const opt = (name: string, v: unknown): string[] => (v === undefined || v === null || v === "" ? [] : [`--${name}=${v}`]);
const on = (name: string, v: unknown): string[] => (v === true ? [`--${name}`] : []);
const need = (p: Json, k: string): string => {
  const v = p[k];
  if (typeof v !== "string" || !v.trim()) throw new Error(`${k} is required`);
  return v;
};
const startFlags = (p: Json): string[] => [...opt("note", p.note), ...opt("door", p.door), ...opt("origin", p.origin), ...opt("lane", p.lane)];
const LANE = str("light: one fast agent for a docs-only, status or copy task whose Paths are all light paths; full (default): lead, builders, verifier");
const JSON_OUT = { json: boolean("full JSON instead of the short text") };

export const TOOLS: Tool[] = [
  {
    name: "task_new",
    description: "Start a task from a task ref (tasks/0062) or from the text of an idea; text files a draft first, then its lead starts.",
    inputSchema: schema({ text: str("the idea: intent, scope, how we know it works"), ref: str("an existing task ref instead of text"), title: str("title for a new draft"), note: str("context Olaf added"), door: str("the door that gets this task's asks and outcomes (a Grok Bot bot name)"), origin: str("schedule:<name> or event:<name> when Olaf did not start it"), lane: LANE }),
    args: (p) => {
      const what = typeof p.ref === "string" && p.ref ? p.ref : need(p, "text");
      return ["task", "new", ...opt("title", p.title), ...startFlags(p), "--", what];
    },
  },
  {
    name: "task_start",
    description: "Start the lead of a ready task.",
    inputSchema: schema({ ref: str("task ref, e.g. tasks/0062"), note: str("context Olaf added"), door: str("the door that gets this task's asks and outcomes"), origin: str("schedule:<name> or event:<name>"), lane: LANE }, ["ref"]),
    args: (p) => ["task", "start", need(p, "ref"), ...startFlags(p)],
  },
  {
    name: "status",
    description: "Runs and their state, with T3 links.",
    inputSchema: schema({ task: str("only this task's runs"), all: boolean("include runs that ended over a day ago"), ...JSON_OUT }),
    args: (p) => ["status", ...opt("task", p.task), ...on("all", p.all), ...on("json", p.json)],
  },
  {
    name: "steer",
    description: "Send Olaf's words into a live run's session: now, or after its current turn with queue.",
    inputSchema: schema({ run: str("run id"), text: str("what to tell the run"), queue: boolean("deliver after the current turn instead of now") }, ["run", "text"]),
    args: (p) => ["steer", need(p, "run"), ...on("queue", p.queue), "--", need(p, "text")],
  },
  {
    name: "stop",
    description: "Stop a run and its Workers.",
    inputSchema: schema({ run: str("run id"), reason: str("why") }, ["run"]),
    args: (p) => ["stop", need(p, "run"), ...opt("reason", p.reason ?? "stopped from the MCP front door")],
  },
  {
    name: "merge",
    description: "Merge a PR yourself, pinned to the head you reviewed. CI must be green and the PR mergeable; a held PR is refused. Logged in the events with your reason.",
    inputSchema: schema({ pr: str("PR number, URL or task ref"), reviewed: str("the head commit you reviewed (full sha or a prefix of at least 7)"), reason: str("why: it goes in the audit log") }, ["pr", "reviewed", "reason"]),
    args: (p) => ["merge", need(p, "pr"), `--reviewed=${need(p, "reviewed")}`, `--reason=${need(p, "reason")}`],
  },
  {
    name: "hold",
    description: "Keep 0xagent from merging a PR, whatever its merge rule says, until it is released with unhold.",
    inputSchema: schema({ pr: str("PR number, URL or task ref"), reason: str("why it is held") }, ["pr"]),
    args: (p) => ["hold", need(p, "pr"), ...opt("reason", p.reason)],
  },
  {
    name: "unhold",
    description: "Release a held PR: its merge rule applies again.",
    inputSchema: schema({ pr: str("PR number, URL or task ref") }, ["pr"]),
    args: (p) => ["unhold", need(p, "pr")],
  },
  {
    name: "asks",
    description: "Open questions waiting for Olaf.",
    inputSchema: schema({ all: boolean("answered ones too"), ...JSON_OUT }),
    args: (p) => ["asks", ...on("all", p.all), ...on("json", p.json)],
  },
  {
    name: "answer",
    description: 'Answer an ask (q... id, free text) or a decision page (p... id, e.g. "1b, 2a").',
    inputSchema: schema({ id: str("ask id (q...) or page id (p...)"), text: str("Olaf's answer"), door: str("where the answer came from") }, ["id", "text"]),
    args: (p) => ["answer", need(p, "id"), ...opt("door", p.door), "--", need(p, "text")],
  },
  {
    name: "inbox",
    description: "What is waiting for Olaf: asks and outcomes not yet delivered; all, or the digest.",
    inputSchema: schema({ all: boolean("delivered items too"), digest: boolean("the digest instead"), ack: boolean("mark what is shown as delivered"), ...JSON_OUT }),
    args: (p) => ["inbox", ...on("all", p.all), ...on("digest", p.digest), ...on("ack", p.ack), ...on("json", p.json)],
  },
  {
    name: "guide",
    description: "How the front-door agent drives 0xagent. Read it once per session.",
    inputSchema: schema({}),
    args: () => ["guide"],
  },
  {
    name: "capabilities",
    description: "What this project can do now: runtime and reachability, models per template, free memory and runs, tools, task source, forge, merge rules.",
    inputSchema: schema({ ...JSON_OUT }),
    args: (p) => ["capabilities", ...on("json", p.json)],
  },
  {
    name: "swarm",
    description: "Queue independent tasks; the watcher starts at most max at a time. Or the queue's status, or stop it.",
    inputSchema: schema({ refs: { type: "array", items: { type: "string" }, description: "task refs to queue" }, ready: boolean("queue every ready task"), max: { type: "integer", minimum: 1, description: "at most this many at a time" }, action: { type: "string", enum: ["status", "stop"], description: "instead of queueing" } }),
    args: (p) => p.action ? ["swarm", String(p.action)] : ["swarm", ...on("ready", p.ready), ...opt("max", p.max), "--", ...(Array.isArray(p.refs) ? p.refs.map(String) : [])],
  },
  {
    name: "decider",
    description: "The decision model (Jev, OpenAI or Gemini Decisions API): its calls against the rules, or switch it live/shadow/off or change the provider.",
    inputSchema: schema({ mode: { type: "string", enum: ["on", "shadow", "off"], description: "on = live: it decides what the rules leave open" }, provider: { type: "string", enum: ["jev", "openai", "gemini"] }, model: str("model id for the provider") }),
    args: (p) => p.provider ? ["decider", "provider", String(p.provider), ...opt("model", p.model)] : p.mode ? ["decider", String(p.mode)] : ["decider"],
  },
  {
    name: "events",
    description: "The latest events, one JSON object per line.",
    inputSchema: schema({ last: { type: "integer", minimum: 1, description: "how many (default 20)" } }),
    args: (p) => ["events", ...opt("last", p.last)],
  },
];

// One CLI call. --cwd goes first because free text after `--` ends the flags. stdin is closed so a
// stray prompt cannot hang the server.
export function runCli(repo: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, "--cwd", repo, ...args], { stdio: ["ignore", "pipe", "pipe"], env: process.env, timeout: TIMEOUT_MS });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", (e) => resolve({ code: 1, stdout, stderr: stderr + e.message }));
    child.on("close", (code, signal) => resolve({ code: code ?? 1, stdout, stderr: signal ? `${stderr}killed by ${signal}` : stderr }));
  });
}

async function callTool(repo: string, params: Json): Promise<Json> {
  const tool = TOOLS.find((t) => t.name === params.name);
  if (!tool) throw Object.assign(new Error(`unknown tool: ${params.name}`), { code: -32602 });
  let args: string[];
  try { args = tool.args((params.arguments ?? {}) as Json); } catch (e) { return { content: [{ type: "text", text: (e as Error).message }], isError: true }; }
  const r = await runCli(repo, args);
  if (r.code !== 0) return { content: [{ type: "text", text: (r.stderr.trim() || r.stdout.trim() || `exit ${r.code}`).replace(/^0xagent: /, "") }], isError: true };
  return { content: [{ type: "text", text: r.stdout.trimEnd() || "(no output)" }] };
}

export async function handle(repo: string, msg: Json): Promise<Json | null> {
  const { id, method } = msg;
  const params = (msg.params ?? {}) as Json;
  const isRequest = id !== undefined && id !== null;
  const reply = (result: Json): Json => ({ jsonrpc: "2.0", id, result });
  try {
    if (method === "initialize") {
      const asked = String(params.protocolVersion ?? "");
      return reply({
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "0xagent", version: "0.0.1" },
        instructions: "0xagent runs software tasks in separate sessions. Call guide once, then inbox at the start of a session.",
      });
    }
    if (method === "ping") return reply({});
    if (method === "tools/list") return reply({ tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    if (method === "tools/call") return reply(await callTool(repo, params));
    if (!isRequest) return null; // notifications/initialized and any other notification need no answer
    return { jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } };
  } catch (e) {
    return isRequest ? { jsonrpc: "2.0", id, error: { code: (e as any).code ?? -32603, message: (e as Error).message } } : null;
  }
}

// Serves until stdin closes, then waits for calls still running so their answers go out.
export async function serve(repo: string): Promise<void> {
  const send = (m: Json): void => { process.stdout.write(`${JSON.stringify(m)}\n`); };
  const pending = new Set<Promise<void>>();
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  process.stderr.write(`0xagent mcp: serving ${repo}\n`);
  for await (const line of lines) {
    if (!line.trim()) continue;
    let msg: Json;
    try { msg = JSON.parse(line); } catch { send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }); continue; }
    const p = handle(repo, msg).then((r) => { if (r) send(r); }).finally(() => pending.delete(p));
    pending.add(p);
  }
  await Promise.all(pending);
}

// `node src/mcp.ts [--cwd repo]` works too; `0xagent mcp` is the usual way in.
const entry = (() => { try { return realpathSync(process.argv[1] ?? ""); } catch { return ""; } })();
if (entry && import.meta.url === `file://${entry}`) {
  const { main } = await import("./cli.ts");
  main(["mcp", ...process.argv.slice(2)]).then(
    (code) => { process.exitCode = code; },
    (e) => { process.stderr.write(`0xagent mcp: ${(e as Error).message}\n`); process.exitCode = 1; },
  );
}
