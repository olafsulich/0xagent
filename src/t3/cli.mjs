// T3 CLI wrappers, token cache, reachability and the credential picker.
// Never starts, restarts or installs a t3 server. Never puts a token in an error message or log.
import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

function run(args, opts = {}) {
  const { bin = "t3", env = process.env, timeoutMs = 30000 } = opts;
  return new Promise((resolve) => {
    execFile(bin, args, { env, timeout: timeoutMs, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err ? (typeof err.code === "number" ? err.code : null) : 0, stdout: stdout || "", stderr: stderr || "", error: err ? err.message : null });
    });
  });
}

function withBase(args, opts) {
  return opts.baseDir ? [...args, "--base-dir", opts.baseDir] : args;
}

// stderr of a failed auth call may echo secrets; callers see only a generic message.
export async function mintToken(opts = {}) {
  const r = await run(withBase(["auth", "session", "issue", "--subject", "mcp-client", "--ttl", "1h", "--token-only"], opts), opts);
  const token = r.stdout.trim();
  if (!r.ok || !token) throw new Error(`t3 token mint failed (exit ${r.code ?? "none"})`);
  return token;
}

export function tokenPath(env = process.env) {
  if (env.XDG_RUNTIME_DIR) return join(env.XDG_RUNTIME_DIR, "0xagent-t3", "token");
  const uid = typeof process.getuid === "function" ? process.getuid() : "user";
  return join(tmpdir(), `0xagent-t3-${uid}`, "token");
}

function writePrivate(file, text) {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

export function tokenGetter(opts = {}) {
  const file = tokenPath(opts.env || process.env);
  return async ({ refresh = false } = {}) => {
    if (!refresh) {
      try {
        const cached = readFileSync(file, "utf8").trim();
        if (cached) return cached;
      } catch {}
    }
    const token = await mintToken(opts);
    writePrivate(file, token + "\n");
    return token;
  };
}

function parseProject(text) {
  try {
    const j = JSON.parse(text);
    const p = j && typeof j === "object" && j.project ? j.project : j;
    if (p && typeof p === "object" && p.id) return p;
  } catch {}
  const m = /Added project (\S+)(?: \((.*)\))? at (.+?)\.?\s*$/m.exec(text);
  if (m) return { id: m[1], title: m[2] ?? null, path: m[3] };
  return null;
}

export async function projectAdd(worktree, { title, ...opts } = {}) {
  const args = ["project", "add", worktree];
  if (title) args.push("--title", title);
  const r = await run(withBase(args, opts), opts);
  if (!r.ok) throw new Error(`t3 project add failed (exit ${r.code ?? "none"}): ${r.stderr.trim().slice(0, 300)}`);
  const project = parseProject(r.stdout);
  if (!project) throw new Error("t3 project add: could not parse the project id from the output");
  return project;
}

export async function projectRemove(idOrPath, opts = {}) {
  const r = await run(withBase(["project", "remove", idOrPath], opts), opts);
  if (!r.ok) throw new Error(`t3 project remove failed (exit ${r.code ?? "none"}): ${r.stderr.trim().slice(0, 300)}`);
  return { ok: true, text: r.stdout.trim() };
}

export async function version(opts = {}) {
  const r = await run(["--version"], opts);
  return { ok: r.ok, text: (r.ok ? r.stdout : r.stderr || r.error || "").trim() };
}

export async function serviceStatus(opts = {}) {
  const r = await run(withBase(["service", "status"], opts), opts);
  return { ok: r.ok, text: (r.stdout || r.stderr || r.error || "").trim() };
}

export async function reachable({ url, fetch: fetchFn = globalThis.fetch, timeoutMs = 3000 } = {}) {
  const target = `${String(url).replace(/\/+$/, "")}/mcp`;
  try {
    const res = await fetchFn(target, { method: "GET", signal: AbortSignal.timeout(timeoutMs) });
    try { await res.body?.cancel(); } catch {}
    return { ok: true, status: res.status, error: null };
  } catch (e) {
    return { ok: false, status: null, error: e?.cause?.code || e?.name || String(e) };
  }
}

export function fullAccessPath(env = process.env) {
  const base = env.XDG_STATE_HOME || join(env.HOME || homedir(), ".local", "state");
  return join(base, "0xagent-t3", "full-access.json");
}

// Stores the full-access credential where pickCredential reads it: dir 700, file 600, written atomically.
export function writeFullAccess({ token, expiresAt }, env = process.env) {
  if (typeof token !== "string" || !token || Number.isNaN(Date.parse(expiresAt))) throw new Error("full-access credential needs a token and an expiresAt");
  const file = fullAccessPath(env);
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ token, expiresAt: new Date(expiresAt).toISOString() }), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  return file;
}

// The credential orka's `t3 login` wrote, read only when 0xagent has none of its own yet.
export function legacyFullAccessPath(env = process.env) {
  const base = env.XDG_STATE_HOME || join(env.HOME || homedir(), ".local", "state");
  return join(base, "orka-t3", "full-access.json");
}

export async function pickCredential(opts = {}) {
  const env = opts.env || process.env;
  let file = fullAccessPath(env);
  try { readFileSync(file); } catch { file = legacyFullAccessPath(env); }
  let warning = null;
  let raw = null;
  try {
    raw = readFileSync(file, "utf8");
  } catch (e) {
    if (e.code !== "ENOENT") warning = `full-access credential unreadable (${e.code || "error"}); using the approval-required token`;
  }
  if (raw !== null) {
    try {
      const j = JSON.parse(raw);
      const exp = Date.parse(j?.expiresAt);
      if (typeof j?.token !== "string" || !j.token || Number.isNaN(exp)) {
        warning = "full-access credential file is malformed; using the approval-required token";
      } else if (exp <= Date.now()) {
        warning = `full-access credential expired at ${j.expiresAt}; using the approval-required token`;
      } else {
        const token = j.token;
        return { kind: "full-access", ceiling: "full-access", getToken: async () => token, expiresAt: new Date(exp).toISOString(), warning: null };
      }
    } catch {
      warning = "full-access credential file is malformed; using the approval-required token";
    }
  }
  return { kind: "mcp-client", ceiling: "approval-required", getToken: tokenGetter(opts), expiresAt: null, warning };
}
