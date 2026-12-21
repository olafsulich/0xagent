// Zero-dependency MCP-over-HTTP client for the T3 Code server.
// Session MCP (initialize, tools/call, tools/list) plus stateless events/poll (MCP 2026-07-28).
// Tokens come from getToken and are never logged or placed in error messages.

const SESSION_PROTOCOL = "2025-06-18";
const EVENTS_PROTOCOL = "2026-07-28";
const EVENTS_META = {
  "io.modelcontextprotocol/protocolVersion": EVENTS_PROTOCOL,
  "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/events": {} } },
  "io.modelcontextprotocol/clientInfo": { name: "0xagent", version: "0" },
};

export class T3McpError extends Error {
  constructor(message, { status = null, code = null, data = undefined } = {}) {
    super(message);
    this.name = "T3McpError";
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

function parseBody(text, contentType) {
  const msgs = [];
  if (contentType.includes("text/event-stream")) {
    for (const line of text.split("\n")) {
      if (!line.startsWith("data:")) continue;
      try { msgs.push(JSON.parse(line.slice(5))); } catch { /* skip non-JSON data lines */ }
    }
  } else if (text) {
    try { msgs.push(JSON.parse(text)); } catch { msgs.push({ raw: text }); }
  }
  return msgs;
}

function scrub(text, token) {
  let s = String(text ?? "");
  if (token) s = s.split(token).join("[redacted]");
  return s.length > 300 ? `${s.slice(0, 300)}…` : s;
}

export function createClient({ url, getToken, fetch = globalThis.fetch }) {
  const endpoint = `${String(url).replace(/\/+$/, "")}/mcp`;
  let sessionId = null;
  let initialized = false;
  let nextId = 1;

  async function send(body, { headers: extra = {}, useSession = true } = {}) {
    let refreshed = false;
    for (;;) {
      const token = await getToken({ refresh: refreshed });
      const headers = {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
        "mcp-protocol-version": SESSION_PROTOCOL,
        ...(body.method ? { "mcp-method": body.method } : {}),
        ...extra,
      };
      if (useSession && sessionId) headers["mcp-session-id"] = sessionId;
      let res, text;
      try {
        res = await fetch(endpoint, { method: "POST", headers, body: JSON.stringify(body) });
        text = await res.text();
      } catch (e) {
        throw new T3McpError(`t3 mcp request failed: ${scrub(e?.message, token)}`);
      }
      if (res.status === 401) {
        if (!refreshed) { refreshed = true; continue; }
        throw new T3McpError("t3 mcp: unauthorized (401) after token refresh", { status: 401 });
      }
      const msgs = parseBody(text, res.headers.get("content-type") ?? "");
      if (res.status >= 300) {
        const err = msgs.find((m) => m.error)?.error;
        throw new T3McpError(`t3 mcp HTTP ${res.status}${err?.message ? `: ${scrub(err.message, token)}` : ""}`, { status: res.status, code: err?.code ?? null, data: err?.data ?? msgs });
      }
      const sid = res.headers.get("mcp-session-id");
      if (sid && useSession) sessionId = sid;
      return { status: res.status, msgs };
    }
  }

  async function rpc(method, params, opts) {
    const id = nextId++;
    const { status, msgs } = await send({ jsonrpc: "2.0", id, method, params }, opts);
    const msg = msgs.find((m) => m.id === id) ?? msgs.findLast?.((m) => "result" in m || "error" in m);
    if (!msg) throw new T3McpError(`t3 mcp ${method}: empty response`, { status });
    if (msg.error) throw new T3McpError(`t3 mcp ${method}: ${msg.error.message ?? "error"}`, { status, code: msg.error.code ?? null, data: msg.error.data });
    return msg.result;
  }

  async function initialize() {
    if (initialized) return { sessionId };
    const result = await rpc("initialize", { protocolVersion: SESSION_PROTOCOL, capabilities: {}, clientInfo: { name: "0xagent", version: "0" } });
    await send({ jsonrpc: "2.0", method: "notifications/initialized" });
    initialized = true;
    return { sessionId, result };
  }

  const ready = () => (initialized ? null : initialize());

  // The server forgets a session after a while (HTTP 404 "Unknown or expired MCP-Session-Id"): a
  // long-lived caller such as the watcher opens a new one and sends the call once more.
  async function sessionRpc(method, params) {
    await ready();
    try { return await rpc(method, params); }
    catch (e) {
      if (!(e instanceof T3McpError) || e.status !== 404 || !sessionId) throw e;
      close();
      await initialize();
      return rpc(method, params);
    }
  }

  async function callTool(name, args = {}) {
    const result = await sessionRpc("tools/call", { name, arguments: args });
    const text = (result?.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
    if (result?.isError) {
      throw new T3McpError(`t3 tool ${name} failed: ${scrub(text || JSON.stringify(result.structuredContent ?? ""), null)}`, { code: result.structuredContent?.code ?? null, data: result.structuredContent ?? text });
    }
    if (result?.structuredContent !== undefined && result.structuredContent !== null) return result.structuredContent;
    if (!text) return null;
    try { return JSON.parse(text); } catch { return text; }
  }

  async function listTools() {
    const names = [];
    let cursor;
    do {
      const result = await sessionRpc("tools/list", cursor ? { cursor } : {});
      for (const t of result?.tools ?? []) names.push(t.name);
      cursor = result?.nextCursor || undefined;
    } while (cursor);
    return names;
  }

  // Stateless: no session id, 2026-07-28 headers and _meta, as spike/events.mjs.
  async function pollEvents({ cursor = null, name, ...opts } = {}) {
    if (!name) throw new T3McpError("pollEvents needs an event name");
    const result = await rpc(
      "events/poll",
      { name, cursor, ...opts, _meta: EVENTS_META },
      { useSession: false, headers: { "mcp-protocol-version": EVENTS_PROTOCOL, "mcp-name": name } },
    );
    return { ...result, events: result?.events ?? [], cursor: result?.cursor ?? cursor };
  }

  function close() {
    sessionId = null;
    initialized = false;
  }

  return { initialize, callTool, listTools, pollEvents, close };
}
