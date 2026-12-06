import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import * as doctor from "../lib/doctor.mjs";
import { fullAccessPath } from "../lib/t3/cli.mjs";

const FAKE_T3 = join(import.meta.dirname, "fixtures", "t3-fake", "t3");
const TOKEN = "doctor-SECRET-token";
const CRED_TOKEN = "full-access-SECRET-token";
const DAY = 86400000;

async function fakeServer(tools = doctor.T3_REQUIRED_TOOLS) {
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    if (req.method !== "POST") return res.writeHead(405).end();
    const body = JSON.parse(raw || "{}");
    const json = (obj, headers = {}) => res.writeHead(200, { "content-type": "application/json", ...headers }).end(JSON.stringify(obj));
    if (body.method === "initialize") return json({ jsonrpc: "2.0", id: body.id, result: {} }, { "mcp-session-id": "s1" });
    if (body.method === "tools/list") return json({ jsonrpc: "2.0", id: body.id, result: { tools: tools.map((name) => ({ name })) } });
    res.writeHead(202).end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

function envWith(cred) {
  const dir = mkdtempSync(join(tmpdir(), "orka-t3doc-"));
  const env = { ...process.env, XDG_STATE_HOME: dir, T3_FAKE_TOKEN: TOKEN };
  if (cred) {
    const file = fullAccessPath(env);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ token: CRED_TOKEN, expiresAt: new Date(cred).toISOString() }));
  }
  return env;
}

const by = (checks) => Object.fromEntries(checks.map((c) => [c.name, c]));
const run = (env, url, extra = {}) => doctor.t3Checks({ url, bin: FAKE_T3, env, ...extra });

test("t3 doctor: all green with a valid full-access credential", async () => {
  const srv = await fakeServer();
  try {
    const checks = await run(envWith(Date.now() + 20 * DAY), srv.url);
    assert.deepEqual(checks.map((c) => c.name), ["t3 version", "t3 service status", "t3 mcp", "t3 token", "t3 tools", "t3 credential"]);
    assert.deepEqual(checks.map((c) => c.status), Array(6).fill("ok"));
    assert.match(by(checks)["t3 credential"].detail, /ceiling full-access/);
    const out = doctor.render(checks);
    assert.ok(!out.includes(TOKEN) && !out.includes(CRED_TOKEN) && !JSON.stringify(checks).includes("SECRET"));
  } finally {
    await srv.close();
  }
});

test("t3 doctor: server down fails t3 mcp without telling orka to start it", async () => {
  const srv = await fakeServer();
  const url = srv.url;
  await srv.close();
  const got = by(await run(envWith(null), url));
  assert.equal(got["t3 mcp"].status, "fail");
  assert.match(got["t3 mcp"].fix, /orka never starts, restarts or installs/);
  assert.equal(got["t3 tools"].status, "warn");
  assert.match(got["t3 tools"].detail, /skipped/);
});

test("t3 doctor: a missing required tool is named", async () => {
  const srv = await fakeServer(doctor.T3_REQUIRED_TOOLS.filter((t) => t !== "t3_thread_organize" && t !== "t3_pending_request"));
  try {
    const got = by(await run(envWith(null), srv.url));
    assert.equal(got["t3 tools"].status, "fail");
    assert.match(got["t3 tools"].detail, /missing: t3_thread_organize, t3_pending_request/);
  } finally {
    await srv.close();
  }
});

test("t3 doctor: credential absent is ok (approval-required); expiring in 2 days and expired warn", async () => {
  const srv = await fakeServer();
  try {
    const absent = by(await run(envWith(null), srv.url))["t3 credential"];
    assert.equal(absent.status, "ok");
    assert.match(absent.detail, /absent.*approval-required/);
    const soon = by(await run(envWith(Date.now() + 2 * DAY), srv.url))["t3 credential"];
    assert.equal(soon.status, "warn");
    assert.match(soon.detail, /ceiling full-access/);
    assert.match(soon.detail, /\(in 2 days\)/, "2 days out shows 2 days, not 1 day");
    assert.match(by(await run(envWith(Date.now() + 30 * 3600000 - 60000), srv.url))["t3 credential"].detail, /\(in 30 hours\)/);
    const week = by(await run(envWith(Date.now() + 5 * DAY - 60000), srv.url))["t3 credential"];
    assert.match(week.detail, /\(in 5 days\)/);
    assert.match(soon.fix, /within 3 days/);
    const gone = by(await run(envWith(Date.now() - DAY), srv.url))["t3 credential"];
    assert.equal(gone.status, "warn");
    assert.match(gone.detail, /expired at .*ceiling approval-required/);
    const all = JSON.stringify([absent, soon, gone]);
    assert.ok(!all.includes(CRED_TOKEN));
  } finally {
    await srv.close();
  }
});

test("t3 doctor: a missing t3 binary fails version and service status, and a hung server cannot hang doctor", async () => {
  const hung = createServer(() => {});
  await new Promise((r) => hung.listen(0, "127.0.0.1", r));
  try {
    const started = Date.now();
    const checks = await doctor.t3Checks({ url: `http://127.0.0.1:${hung.address().port}`, bin: "/nonexistent/t3", env: envWith(null), timeoutMs: 300 });
    assert.ok(Date.now() - started < 4000);
    const got = by(checks);
    assert.equal(got["t3 version"].status, "fail");
    assert.equal(got["t3 token"].status, "fail");
    assert.ok(!doctor.render(checks).includes(TOKEN));
  } finally {
    hung.closeAllConnections();
    hung.close();
  }
});

test("orka doctor CLI: ORKA_T3_BIN empty prints no t3 lines even with a t3 on PATH; a fake bin prints the section", async () => {
  const { spawnSync } = await import("node:child_process");
  const repo = mkdtempSync(join(tmpdir(), "orka-t3cli-"));
  const { execFileSync } = await import("node:child_process");
  execFileSync("git", ["init", "-q", "-b", "main", repo], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
  const base = { ...process.env, PATH: `${join(import.meta.dirname, "fixtures", "t3-fake")}:${process.env.PATH}`, XDG_STATE_HOME: join(repo, "state") };
  const orka = (env) => spawnSync(process.execPath, [join(import.meta.dirname, "..", "bin", "orka.mjs"), "doctor", "--cwd", repo], { encoding: "utf8", env });
  spawnSync(process.execPath, [join(import.meta.dirname, "..", "bin", "orka.mjs"), "init", "--cwd", repo], { encoding: "utf8", env: base });
  assert.ok(!/t3/i.test(orka({ ...base, ORKA_T3_BIN: "" }).stdout.replace(/\.orka|orka-t3cli/g, "")), "disabled: no t3 line");
  const out = orka({ ...base, ORKA_T3_BIN: FAKE_T3, T3_FAKE_TOKEN: TOKEN }).stdout;
  assert.match(out, /t3 version: 0\.0\.0-fake/);
  assert.ok(!out.includes(TOKEN));
});
