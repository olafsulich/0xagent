// A fake T3 MCP server for the t3 adapter tests: speaks initialize and tools/call over HTTP on a
// random 127.0.0.1 port (never 3773) and logs every tool call. Per-tool handlers override the defaults.
import { createServer } from "node:http";

export const CAPABILITIES = {
  providers: [
    { providerInstanceId: "codex", models: [] },
    { providerInstanceId: "claudeAgent", models: [{ id: "claude-opus-5-5" }, { id: "claude-sonnet-5-5" }, { id: "claude-fable-5-2" }, { id: "claude-haiku-5-5" }] },
  ],
};

export function thread(over = {}) {
  return { threadId: "mcp:t1", projectId: "p1", title: "w", link: "https://t3.example/t1", status: "running", pendingRequestCount: 0, archived: false, ...over };
}

// handlers: { [toolName]: (args, call) => structuredContent | throws { toolError } }
export async function startFakeT3(handlers = {}) {
  const calls = [];
  const defaults = {
    orchestrator_capabilities: () => CAPABILITIES,
    t3_thread_launch: () => ({ threadId: "mcp:t1", projectId: "p1", runId: "run1", status: "preparing", link: "https://t3.example/t1" }),
    t3_thread_send: (a) => ({ threadId: a.threadId, status: "running", delivery: a.mode === "steer" ? "steered" : "started" }),
    t3_thread_read: () => ({ thread: thread(), items: [] }),
    t3_thread_wait: (a) => ({ threadId: a.threadId, status: "completed", timedOut: false }),
    t3_thread_interrupt: (a) => ({ threadId: a.threadId, status: "interrupt_requested" }),
    t3_thread_organize: () => ({ sequence: 1 }),
    t3_thread_update: () => ({}),
  };
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    const json = (obj, status = 200, headers = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(obj));
    };
    if (body.method === "initialize") return json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18" } }, 200, { "mcp-session-id": "s1" });
    if (body.method === "notifications/initialized") return json({}, 202);
    if (body.method === "events/poll") {
      // handlers["events/poll"](params) -> { events, cursor }; unset: method not found (adapter falls back to wait)
      const fn = handlers["events/poll"];
      calls.push({ name: "events/poll", args: body.params, n: calls.filter((c) => c.name === "events/poll").length + 1 });
      if (!fn) return json({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "no events" } });
      try { return json({ jsonrpc: "2.0", id: body.id, result: await fn(body.params) }); } catch (e) { return json({ jsonrpc: "2.0", id: body.id, error: { code: -32000, message: e.message } }); }
    }
    if (body.method !== "tools/call") return json({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "nope" } });
    const { name, arguments: args } = body.params;
    const call = { name, args, n: calls.filter((c) => c.name === name).length + 1 };
    calls.push(call);
    const fn = handlers[name] || defaults[name];
    if (!fn) return json({ jsonrpc: "2.0", id: body.id, result: { isError: true, content: [{ type: "text", text: `unknown tool ${name}` }], structuredContent: { code: "unknown_tool" } } });
    try {
      const out = await fn(args, call);
      if (out && out.__http) return json({ jsonrpc: "2.0", id: body.id, error: { message: "boom" } }, out.__http);
      json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out } });
    } catch (e) {
      json({ jsonrpc: "2.0", id: body.id, result: { isError: true, content: [{ type: "text", text: e.message }], structuredContent: { code: e.code || "tool_error" } } });
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, calls, called: (n) => calls.filter((c) => c.name === n), close: () => server.close() };
}
