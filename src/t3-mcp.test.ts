import { strict as assert } from "node:assert";
import { test } from "node:test";
// @ts-ignore -- plain JS module
import { createClient } from "./t3/mcp.mjs";

// A fake T3 MCP endpoint: sessions it has forgotten answer 404, as the real server does.
function fakeServer() {
  const live = new Set<string>();
  let n = 0;
  const calls: string[] = [];
  const fetch = async (_url: string, init: { headers: Record<string, string>; body: string }) => {
    const body = JSON.parse(init.body);
    const sid = init.headers["mcp-session-id"];
    calls.push(`${body.method}${sid ? `@${sid}` : ""}`);
    const reply = (status: number, msg: unknown, headers: Record<string, string> = {}) =>
      new Response(msg === null ? "" : JSON.stringify(msg), { status, headers: { "content-type": "application/json", ...headers } });
    if (body.method === "initialize") { const id = `s${++n}`; live.add(id); return reply(200, { jsonrpc: "2.0", id: body.id, result: {} }, { "mcp-session-id": id }); }
    if (body.method === "notifications/initialized") return reply(202, null);
    if (!sid || !live.has(sid)) return reply(404, { jsonrpc: "2.0", id: body.id, error: { code: -32001, message: "Unknown or expired MCP-Session-Id" } });
    return reply(200, { jsonrpc: "2.0", id: body.id, result: { structuredContent: { ok: true, sid } } });
  };
  return { fetch, calls, expire: () => live.clear() };
}

test("an expired MCP session is opened again and the call is sent once more", async () => {
  const srv = fakeServer();
  const client = createClient({ url: "http://t3", getToken: async () => "tok", fetch: srv.fetch });
  assert.deepEqual(await client.callTool("t3_thread_send", { threadId: "t1" }), { ok: true, sid: "s1" });
  srv.expire();
  assert.deepEqual(await client.callTool("t3_thread_send", { threadId: "t1" }), { ok: true, sid: "s2" });
  assert.deepEqual(srv.calls.slice(3), ["tools/call@s1", "initialize", "notifications/initialized@s2", "tools/call@s2"]);
});

test("a 404 that a fresh session does not cure is reported, not retried forever", async () => {
  const srv = fakeServer();
  const client = createClient({ url: "http://t3", getToken: async () => "tok", fetch: async (u: string, i: any) => {
    const r = await srv.fetch(u, i);
    if (JSON.parse(i.body).method === "tools/call") srv.expire();
    return r.status === 200 && JSON.parse(i.body).method === "tools/call" ? new Response(JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(i.body).id, error: { message: "Unknown or expired MCP-Session-Id" } }), { status: 404, headers: { "content-type": "application/json" } }) : r;
  } });
  await assert.rejects(client.callTool("t3_thread_read", {}), /HTTP 404/);
  assert.equal(srv.calls.filter((c) => c.startsWith("tools/call")).length, 2);
});
