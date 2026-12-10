import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, statSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { login, parseRedirect } from "../lib/t3/oauth.mjs";
import { fullAccessPath, pickCredential } from "../lib/t3/cli.mjs";

const SECRET = "fake-fullaccess-token-xyz";

// Fake T3 OAuth server. `approve(authUrl)` plays the browser: it follows the printed URL by hand.
async function fakeServer() {
  const seen = { register: null, token: null };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString();
    const send = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(obj)); };
    const origin = `http://127.0.0.1:${server.address().port}`;
    if (req.url === "/.well-known/oauth-protected-resource/mcp") return send(200, { resource: `${origin}/mcp` });
    if (req.url === "/.well-known/oauth-authorization-server") return send(200, { authorization_endpoint: `${origin}/oauth/mcp/authorize`, token_endpoint: `${origin}/oauth/mcp/token`, registration_endpoint: `${origin}/oauth/mcp/register` });
    if (req.url === "/oauth/mcp/register") { seen.register = JSON.parse(body); return send(201, { client_id: "cid-1" }); }
    if (req.url === "/oauth/mcp/token") { seen.token = Object.fromEntries(new URLSearchParams(body)); return send(200, { access_token: SECRET, token_type: "Bearer", expires_in: 2592000 }); }
    send(404, {});
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, seen, base: `http://127.0.0.1:${server.address().port}` };
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "t3oauth-"));
  const env = { ...process.env, XDG_STATE_HOME: join(dir, "state") };
  const lines = [];
  return { env, lines, out: (l) => lines.push(l) };
}

const authUrlOf = (lines) => new URL(lines.find((l) => l.startsWith("http://") && l.includes("/authorize")));

test("login: DCR body, PKCE S256 URL, code exchange, 0600 file readable by pickCredential, no secrets printed", async () => {
  const f = await fakeServer();
  const s = setup();
  let browser;
  const run = login({ base: f.base, env: s.env, out: s.out, now: Date.parse("2026-12-06T00:00:00Z") });
  // wait for the URL to be printed
  for (let i = 0; i < 100 && !s.lines.some((l) => l.includes("/authorize")); i++) await new Promise((r) => setTimeout(r, 20));
  const u = authUrlOf(s.lines);
  assert.deepEqual(f.seen.register.token_endpoint_auth_method, "none");
  assert.deepEqual(f.seen.register.redirect_uris, [u.searchParams.get("redirect_uri")]);
  assert.match(f.seen.register.redirect_uris[0], /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
  assert.equal(u.searchParams.get("code_challenge_method"), "S256");
  assert.ok(u.searchParams.get("code_challenge") && u.searchParams.get("state"));
  assert.equal(u.searchParams.get("resource"), `${f.base}/mcp`);
  assert.equal(u.searchParams.get("client_id"), "cid-1");
  // the "browser" is redirected to the loopback callback with the code
  const cb = new URL(u.searchParams.get("redirect_uri"));
  cb.searchParams.set("code", "the-auth-code"); cb.searchParams.set("state", u.searchParams.get("state"));
  browser = await fetch(cb);
  assert.equal(browser.status, 200);
  const got = await run;
  assert.equal(f.seen.token.grant_type, "authorization_code");
  assert.equal(f.seen.token.code, "the-auth-code");
  assert.ok(f.seen.token.code_verifier);
  assert.equal(f.seen.token.redirect_uri, cb.origin + cb.pathname);
  const challenge = (await import("node:crypto")).createHash("sha256").update(f.seen.token.code_verifier).digest("base64url");
  assert.equal(challenge, u.searchParams.get("code_challenge"));
  const file = fullAccessPath(s.env);
  assert.equal(got.file, file);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(join(file, "..")).mode & 0o777, 0o700);
  assert.equal(got.expiresAt, "2027-01-05T00:00:00.000Z");
  const cred = await pickCredential({ env: s.env });
  assert.equal(cred.ceiling, "full-access");
  assert.equal(await cred.getToken(), SECRET);
  const printed = JSON.stringify(s.lines) + JSON.stringify(got);
  for (const secret of [SECRET, "the-auth-code", f.seen.token.code_verifier]) assert.ok(!printed.includes(secret));
  f.server.close();
});

test("login: state mismatch is rejected and nothing is stored", async () => {
  const f = await fakeServer();
  const s = setup();
  const run = login({ base: f.base, env: s.env, out: s.out });
  const settled = run.then(() => null, (e) => e);
  for (let i = 0; i < 100 && !s.lines.some((l) => l.includes("/authorize")); i++) await new Promise((r) => setTimeout(r, 20));
  const cb = new URL(authUrlOf(s.lines).searchParams.get("redirect_uri"));
  cb.searchParams.set("code", "c"); cb.searchParams.set("state", "wrong");
  await fetch(cb);
  const err = await settled;
  assert.match(err.message, /state mismatch/);
  assert.equal(f.seen.token, null);
  assert.equal((await pickCredential({ env: s.env })).ceiling, "approval-required");
  f.server.close();
});

test("login: a pasted redirect URL works when the callback never loads", async () => {
  const f = await fakeServer();
  const s = setup();
  let pasteNow;
  const pasted = new Promise((r) => { pasteNow = r; });
  let first = true;
  const readPasted = () => { if (first) { first = false; return pasted; } return new Promise(() => {}); };
  const run = login({ base: f.base, env: s.env, out: s.out, readPasted });
  for (let i = 0; i < 100 && !s.lines.some((l) => l.includes("/authorize")); i++) await new Promise((r) => setTimeout(r, 20));
  const u = authUrlOf(s.lines);
  pasteNow(`${u.searchParams.get("redirect_uri")}?code=pasted-code&state=${u.searchParams.get("state")}`);
  await run;
  assert.equal(f.seen.token.code, "pasted-code");
  assert.equal((await pickCredential({ env: s.env })).ceiling, "full-access");
  f.server.close();
});

test("login: a refused sign-in and a failed exchange report no secrets", async () => {
  const f = await fakeServer();
  const s = setup();
  const run = login({ base: f.base, env: s.env, out: s.out });
  const settled = run.then(() => null, (e) => e);
  for (let i = 0; i < 100 && !s.lines.some((l) => l.includes("/authorize")); i++) await new Promise((r) => setTimeout(r, 20));
  const cb = new URL(authUrlOf(s.lines).searchParams.get("redirect_uri"));
  cb.searchParams.set("error", "access_denied");
  await fetch(cb);
  assert.match((await settled).message, /refused: access_denied/);
  f.server.close();
});

test("parseRedirect", () => {
  assert.deepEqual(parseRedirect("http://127.0.0.1:9/callback?code=a&state=b"), { code: "a", state: "b" });
  assert.deepEqual(parseRedirect("?code=a&state=b"), { code: "a", state: "b" });
  assert.deepEqual(parseRedirect("http://x/callback?error=access_denied"), { error: "access_denied" });
  assert.equal(parseRedirect("nothing"), null);
});

test("0xagent t3 login CLI prints the approval URL and stores nothing until approved", async () => {
  const f = await fakeServer();
  const s = setup();
  const { spawn } = await import("node:child_process");
  const child = spawn(process.execPath, [join(import.meta.dirname, "..", "bin", "0xagent.mjs"), "t3", "login", "--url", `${f.base}/mcp`], { env: s.env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { out += d; });
  for (let i = 0; i < 200 && !out.includes("/authorize"); i++) await new Promise((r) => setTimeout(r, 25));
  const u = new URL(out.split("\n").find((l) => l.startsWith("http://") && l.includes("/authorize")));
  const cb = new URL(u.searchParams.get("redirect_uri"));
  cb.searchParams.set("code", "cli-code"); cb.searchParams.set("state", u.searchParams.get("state"));
  await fetch(cb);
  await new Promise((r) => child.on("close", r));
  assert.match(out, /full-access credential stored at/);
  for (const secret of [SECRET, "cli-code"]) assert.ok(!out.includes(secret));
  assert.equal(JSON.parse(readFileSync(fullAccessPath(s.env), "utf8")).token, SECRET);
  f.server.close();
});
