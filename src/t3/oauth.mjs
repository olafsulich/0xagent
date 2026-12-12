// `0xagent t3 login`: MCP OAuth client registration (DCR) + PKCE S256 against the T3 server. 0xagent prints the
// browser approval URL and never approves it. The authorization code comes back through a loopback
// redirect listener, or a pasted redirect URL. Never prints a token, code, verifier or state.
import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import { writeFullAccess } from "./cli.mjs";

const DEFAULT_TTL_MS = 30 * 24 * 3600 * 1000;

export class T3OAuthError extends Error {}

function trim(url) { return String(url).replace(/\/+$/, ""); }

async function call(fetchFn, url, init, what) {
  let res;
  try { res = await fetchFn(url, init); } catch (e) { throw new T3OAuthError(`${what}: ${e?.cause?.code || e?.message || "request failed"}`); }
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch {}
  // Error bodies may echo request fields: report only the status and the OAuth error code.
  if (!res.ok) throw new T3OAuthError(`${what}: HTTP ${res.status}${body?.error ? ` ${String(body.error).slice(0, 80)}` : ""}`);
  if (!body || typeof body !== "object") throw new T3OAuthError(`${what}: response is not JSON`);
  return body;
}

// A redirect URL (or a bare query string) pasted by Olaf -> { code, state } | { error }.
export function parseRedirect(text) {
  const raw = String(text || "").trim();
  if (!raw) return null;
  let params;
  try { params = new URL(raw, "http://127.0.0.1").searchParams; } catch { return null; }
  if (params.get("error")) return { error: String(params.get("error")).slice(0, 80) };
  if (!params.get("code")) return null;
  return { code: params.get("code"), state: params.get("state") };
}

// Loopback listener for the redirect. Resolves { port, wait(), close() }.
function listen(port, host = "127.0.0.1") {
  let settle;
  const arrived = new Promise((r) => { settle = r; });
  const server = http.createServer((req, res) => {
    const got = req.url?.startsWith("/callback") ? parseRedirect(req.url) : null;
    if (!got) { res.writeHead(404).end(); return; }
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end(got.error ? "0xagent t3 login: sign-in was not approved. You can close this tab.\n" : "0xagent t3 login: approved. You can close this tab.\n");
    settle(got);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve({ port: server.address().port, wait: () => arrived, close: () => server.close() }));
  });
}

/**
 * opts: { base, fetch, env, out(line), callbackPort (0 = free), readPasted() -> Promise<string>|null,
 *         timeoutMs, name, now }
 * Returns { file, expiresAt }.
 */
export async function login(opts = {}) {
  const { base = "http://127.0.0.1:3773", fetch: fetchFn = globalThis.fetch, env = process.env, out = (l) => console.log(l),
    callbackPort = 0, readPasted = null, timeoutMs = 10 * 60 * 1000, name = "0xagent", now = Date.now() } = opts;
  const root = trim(base);
  const json = (b) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });

  const prm = await call(fetchFn, `${root}/.well-known/oauth-protected-resource/mcp`, {}, "resource metadata");
  const resource = prm.resource;
  if (!resource) throw new T3OAuthError("resource metadata has no resource");
  const as = await call(fetchFn, `${root}/.well-known/oauth-authorization-server`, {}, "authorization server metadata").catch(() => ({}));
  const authorizeUrl = as.authorization_endpoint || `${root}/oauth/mcp/authorize`;
  const tokenUrl = as.token_endpoint || `${root}/oauth/mcp/token`;
  const registerUrl = as.registration_endpoint || `${root}/oauth/mcp/register`;

  const listener = await listen(callbackPort);
  const redirect = `http://127.0.0.1:${listener.port}/callback`;
  let pastedStop = () => {};
  try {
    const client = await call(fetchFn, registerUrl, json({ client_name: name, redirect_uris: [redirect], token_endpoint_auth_method: "none" }), "client registration");
    if (!client.client_id) throw new T3OAuthError("client registration returned no client_id");
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const state = randomBytes(16).toString("base64url");
    const url = new URL(authorizeUrl);
    for (const [k, v] of Object.entries({ response_type: "code", client_id: client.client_id, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256", state, resource })) url.searchParams.set(k, v);

    out("Open this URL in your browser and approve the sign-in (0xagent never approves it):");
    out(url.toString());
    out(`After approval the browser goes to ${redirect}. If that page does not load (browser on another machine), copy the full address from the browser bar and paste it here.`);

    const racers = [listener.wait()];
    if (readPasted) {
      let stopped = false;
      pastedStop = () => { stopped = true; };
      racers.push((async () => { for (;;) { const line = await readPasted(); if (stopped || line == null) return new Promise(() => {}); const got = parseRedirect(line); if (got) return got; out("not a redirect URL with a code; paste the full address again"); } })());
    }
    let timer;
    racers.push(new Promise((_, rej) => { timer = setTimeout(() => rej(new T3OAuthError("timed out waiting for the approval")), timeoutMs); timer.unref?.(); }));
    let got;
    try { got = await Promise.race(racers); } finally { clearTimeout(timer); }
    if (got.error) throw new T3OAuthError(`sign-in refused: ${got.error}`);
    if (got.state !== state) throw new T3OAuthError("state mismatch: the redirect did not come from this sign-in; nothing stored");

    const form = new URLSearchParams({ grant_type: "authorization_code", code: got.code, redirect_uri: redirect, client_id: client.client_id, code_verifier: verifier, resource });
    const tok = await call(fetchFn, tokenUrl, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form }, "token exchange");
    if (typeof tok.access_token !== "string" || !tok.access_token) throw new T3OAuthError("token exchange returned no access_token");
    const ttl = Number(tok.expires_in) > 0 ? Number(tok.expires_in) * 1000 : DEFAULT_TTL_MS;
    const expiresAt = new Date(now + ttl).toISOString();
    const file = writeFullAccess({ token: tok.access_token, expiresAt }, env);
    return { file, expiresAt };
  } finally {
    pastedStop();
    listener.close();
  }
}
