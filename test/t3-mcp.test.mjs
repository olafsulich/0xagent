import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { T3McpError, createClient } from "../lib/t3/mcp.mjs";

async function fake(handler) {
  const reqs = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    const rec = { headers: req.headers, body, url: req.url };
    reqs.push(rec);
    const reply = (obj, { status = 200, sse = false, headers = {} } = {}) => {
      if (sse) {
        res.writeHead(status, { "content-type": "text/event-stream", ...headers });
        res.end(`event: message\ndata: ${JSON.stringify(obj)}\n\n`);
      } else {
        res.writeHead(status, { "content-type": "application/json", ...headers });
        res.end(JSON.stringify(obj));
      }
    };
    handler(rec, reply);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, reqs, close: () => server.close() };
}

const ok = (body, result) => ({ jsonrpc: "2.0", id: body.id, result });
const TOKEN = "tok-SECRET-123";
const getToken = async () => TOKEN;

function std(extra = {}) {
  return (rec, reply) => {
    const { method } = rec.body;
    if (method === "initialize") return reply(ok(rec.body, { protocolVersion: "2025-06-18" }), { sse: true, headers: { "mcp-session-id": "sess-1" } });
    if (method === "notifications/initialized") return reply({}, { status: 202 });
    if (extra[method]) return extra[method](rec, reply);
    reply({ jsonrpc: "2.0", id: rec.body.id, error: { code: -32601, message: "nope" } });
  };
}

test("initialize stores the session id and reuses it", async () => {
  const s = await fake(std({ "tools/call": (rec, reply) => reply(ok(rec.body, { structuredContent: { a: 1 }, content: [] })) }));
  try {
    const c = createClient({ url: s.url, getToken });
    await c.initialize();
    assert.deepEqual(await c.callTool("x", {}), { a: 1 });
    const call = s.reqs.find((r) => r.body.method === "tools/call");
    assert.equal(call.headers["mcp-session-id"], "sess-1");
    assert.equal(call.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(call.headers["mcp-method"], "tools/call");
    assert.equal(call.url, "/mcp");
    assert.equal(s.reqs.filter((r) => r.body.method === "initialize").length, 1);
  } finally { s.close(); }
});

test("callTool initializes lazily, returns parsed text without structuredContent", async () => {
  const s = await fake(std({ "tools/call": (rec, reply) => reply(ok(rec.body, { content: [{ type: "text", text: '{"b":2}' }] })) }));
  try {
    const c = createClient({ url: s.url, getToken });
    assert.deepEqual(await c.callTool("x"), { b: 2 });
    assert.equal(s.reqs[0].body.method, "initialize");
  } finally { s.close(); }
});

test("isError result throws T3McpError", async () => {
  const s = await fake(std({ "tools/call": (rec, reply) => reply(ok(rec.body, { isError: true, content: [{ type: "text", text: "bad thing" }], structuredContent: { code: "E_BAD" } })) }));
  try {
    const c = createClient({ url: s.url, getToken });
    await assert.rejects(c.callTool("x"), (e) => e instanceof T3McpError && e.code === "E_BAD" && /bad thing|x failed/.test(e.message) && e.data.code === "E_BAD");
  } finally { s.close(); }
});

test("JSON-RPC error throws with code", async () => {
  const s = await fake(std());
  try {
    const c = createClient({ url: s.url, getToken });
    await assert.rejects(c.callTool("x"), (e) => e instanceof T3McpError && e.code === -32601);
  } finally { s.close(); }
});

test("listTools returns names", async () => {
  const s = await fake(std({ "tools/list": (rec, reply) => reply(ok(rec.body, { tools: [{ name: "a" }, { name: "b" }] })) }));
  try {
    assert.deepEqual(await createClient({ url: s.url, getToken }).listTools(), ["a", "b"]);
  } finally { s.close(); }
});

test("pollEvents sends 2026-07-28 headers and _meta, returns events and cursor", async () => {
  const s = await fake(std({ "events/poll": (rec, reply) => reply(ok(rec.body, { events: [{ eventId: "e1" }], cursor: "c2", hasMore: false })) }));
  try {
    const c = createClient({ url: s.url, getToken });
    const r = await c.pollEvents({ name: "thread.run_settled", cursor: "c1" });
    assert.deepEqual(r.events, [{ eventId: "e1" }]);
    assert.equal(r.cursor, "c2");
    const p = s.reqs.find((x) => x.body.method === "events/poll");
    assert.equal(p.headers["mcp-protocol-version"], "2026-07-28");
    assert.equal(p.headers["mcp-method"], "events/poll");
    assert.equal(p.headers["mcp-name"], "thread.run_settled");
    assert.equal(p.headers["mcp-session-id"], undefined);
    assert.equal(p.body.params.name, "thread.run_settled");
    assert.equal(p.body.params.cursor, "c1");
    assert.deepEqual(p.body.params._meta, {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/events": {} } },
      "io.modelcontextprotocol/clientInfo": { name: "0xagent", version: "0" },
    });
  } finally { s.close(); }
});

test("401 refreshes the token once and retries", async () => {
  let n = 0;
  const s = await fake((rec, reply) => {
    if (rec.headers.authorization !== "Bearer fresh") { n++; return reply({ error: "x" }, { status: 401 }); }
    std({ "tools/list": (r, rp) => rp(ok(r.body, { tools: [{ name: "t" }] })) })(rec, reply);
  });
  try {
    const calls = [];
    let cur = "stale";
    const c = createClient({ url: s.url, getToken: async ({ refresh }) => { calls.push(refresh); if (refresh) cur = "fresh"; return cur; } });
    assert.deepEqual(await c.listTools(), ["t"]);
    assert.equal(n, 1);
    assert.equal(calls.filter(Boolean).length, 1);
  } finally { s.close(); }
});

test("double 401 throws T3McpError status 401 without the token", async () => {
  const s = await fake((rec, reply) => reply({ error: `denied ${TOKEN}` }, { status: 401 }));
  try {
    const c = createClient({ url: s.url, getToken });
    await assert.rejects(c.callTool("x"), (e) => {
      assert.ok(e instanceof T3McpError);
      assert.equal(e.status, 401);
      assert.ok(!e.message.includes(TOKEN));
      assert.ok(!String(e.stack).includes(TOKEN));
      return true;
    });
    assert.equal(s.reqs.length, 2);
  } finally { s.close(); }
});

test("other HTTP errors and network errors never leak the token", async () => {
  const s = await fake((rec, reply) => reply({ jsonrpc: "2.0", id: 1, error: { code: -1, message: `boom ${TOKEN}` } }, { status: 500 }));
  try {
    const c = createClient({ url: s.url, getToken });
    await assert.rejects(c.callTool("x"), (e) => e.status === 500 && !e.message.includes(TOKEN));
  } finally { s.close(); }
  const c = createClient({ url: "http://x", getToken, fetch: async () => { throw new Error(`connect failed with ${TOKEN}`); } });
  await assert.rejects(c.initialize(), (e) => e instanceof T3McpError && !e.message.includes(TOKEN));
});
