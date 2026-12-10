import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, readFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mintToken, tokenPath, tokenGetter, projectAdd, projectRemove, version, serviceStatus, reachable, fullAccessPath, pickCredential } from "../lib/t3/cli.mjs";

const bin = join(import.meta.dirname, "fixtures", "t3-fake", "t3");

function setup(extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "t3cli-"));
  const log = join(dir, "argv.log");
  const env = { ...process.env, XDG_RUNTIME_DIR: join(dir, "run"), XDG_STATE_HOME: join(dir, "state"), T3_FAKE_LOG: log, ...extra };
  const calls = () => { try { return readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  return { dir, env, opts: { bin, env }, calls };
}

test("mintToken argv with and without --base-dir", async () => {
  const s = setup();
  assert.equal(await mintToken(s.opts), "fake-token-1");
  await mintToken({ ...s.opts, baseDir: "/x/base" });
  const [a, b] = s.calls();
  assert.deepEqual(a, ["auth", "session", "issue", "--subject", "mcp-client", "--ttl", "1h", "--token-only"]);
  assert.deepEqual(b, [...a, "--base-dir", "/x/base"]);
});

test("mintToken failure does not leak a token", async () => {
  const s = setup();
  await assert.rejects(mintToken({ bin: "/nonexistent/t3", env: s.env }), (e) => !/fake-token/.test(e.message));
});

test("tokenPath uses XDG_RUNTIME_DIR, else tmpdir", () => {
  assert.equal(tokenPath({ XDG_RUNTIME_DIR: "/run/u" }), "/run/u/0xagent-t3/token");
  assert.match(tokenPath({}), /0xagent-t3-.*[\\/]token$/);
});

test("token file mode 600, dir 700, cached reuse, refresh re-mints", async () => {
  const s = setup();
  const get = tokenGetter(s.opts);
  assert.equal(await get({}), "fake-token-1");
  const f = tokenPath(s.env);
  assert.equal(statSync(f).mode & 0o777, 0o600);
  assert.equal(statSync(join(f, "..")).mode & 0o777, 0o700);
  s.env.T3_FAKE_N = "2";
  assert.equal(await get({ refresh: false }), "fake-token-1");
  assert.equal(s.calls().length, 1);
  assert.equal(await get({ refresh: true }), "fake-token-2");
  assert.equal(s.calls().length, 2);
  assert.equal(readFileSync(f, "utf8").trim(), "fake-token-2");
});

test("projectAdd and projectRemove argv, parsed id", async () => {
  const s = setup();
  const p = await projectAdd("/wt/a", { title: "my job", ...s.opts });
  assert.equal(p.id, "11111111-2222-3333-4444-555555555555");
  assert.deepEqual(s.calls()[0], ["project", "add", "/wt/a", "--title", "my job"]);
  await projectRemove(p.id, s.opts);
  assert.deepEqual(s.calls()[1], ["project", "remove", p.id]);
});

test("version and serviceStatus", async () => {
  const s = setup();
  assert.deepEqual(await version(s.opts), { ok: true, text: "0.0.0-fake" });
  assert.deepEqual(await serviceStatus(s.opts), { ok: true, text: "running" });
  assert.equal((await version({ bin: "/nonexistent/t3", env: s.env })).ok, false);
});

test("reachable: true on 401, false on a closed port", async () => {
  const srv = http.createServer((req, res) => { res.statusCode = 401; res.end("no"); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  const up = await reachable({ url: `http://127.0.0.1:${port}`, timeoutMs: 2000 });
  assert.equal(up.ok, true);
  assert.equal(up.status, 401);
  await new Promise((r) => srv.close(r));
  const down = await reachable({ url: `http://127.0.0.1:${port}`, timeoutMs: 2000 });
  assert.equal(down.ok, false);
  assert.ok(down.error);
});

function writeFull(s, body) {
  const f = fullAccessPath(s.env);
  mkdirSync(join(f, ".."), { recursive: true });
  writeFileSync(f, typeof body === "string" ? body : JSON.stringify(body));
}

test("fullAccessPath", () => {
  assert.equal(fullAccessPath({ XDG_STATE_HOME: "/st" }), "/st/0xagent-t3/full-access.json");
  assert.equal(fullAccessPath({ HOME: "/h" }), "/h/.local/state/0xagent-t3/full-access.json");
});

test("pickCredential: valid future file -> full-access", async () => {
  const s = setup();
  const exp = new Date(Date.now() + 3600e3).toISOString();
  writeFull(s, { token: "FA", expiresAt: exp });
  const c = await pickCredential(s.opts);
  assert.equal(c.kind, "full-access");
  assert.equal(c.ceiling, "full-access");
  assert.equal(c.warning, null);
  assert.equal(c.expiresAt, exp);
  assert.equal(await c.getToken({}), "FA");
  assert.equal(s.calls().length, 0);
});

test("pickCredential: missing -> approval-required without warning", async () => {
  const s = setup();
  const c = await pickCredential(s.opts);
  assert.equal(c.ceiling, "approval-required");
  assert.equal(c.kind, "mcp-client");
  assert.equal(c.warning, null);
  assert.equal(await c.getToken({}), "fake-token-1");
});

test("pickCredential: expired and malformed -> approval-required with warning", async () => {
  for (const body of [{ token: "FA", expiresAt: new Date(Date.now() - 1000).toISOString() }, "{not json", { token: "", expiresAt: "x" }]) {
    const s = setup();
    writeFull(s, body);
    const c = await pickCredential(s.opts);
    assert.equal(c.ceiling, "approval-required");
    assert.ok(c.warning);
    assert.ok(!c.warning.includes("FA"));
  }
});

test("the fake t3 never receives serve/start/restart/install", async () => {
  const s = setup();
  await mintToken(s.opts);
  await projectAdd("/w", { title: "t", ...s.opts });
  await projectRemove("id", s.opts);
  await version(s.opts);
  await serviceStatus(s.opts);
  await (await pickCredential(s.opts)).getToken({ refresh: true });
  for (const argv of s.calls()) {
    assert.ok(!argv.some((a) => ["serve", "start", "restart", "install"].includes(a)), argv.join(" "));
  }
});
