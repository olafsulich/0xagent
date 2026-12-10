// 0xagent doctor (docs/doctor.md): the environment a job needs, checked and reported with the fix for
// each problem. Read-only: it never installs a system package and never uses sudo. The only change
// it makes is behind --fix and repo-local (relinking node_modules, in 0xagent.mjs).
// Every probe comes in through `probe`, so tests run on a fake host.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fullAccessPath, mintToken, pickCredential, reachable, serviceStatus, version as t3Version } from "./t3/cli.mjs";
import { createClient } from "./t3/mcp.mjs";

export const MIN_NODE_MAJOR = 22;
export const MIN_FREE_DISK_MB = 2048;
export const WARN_DISK_USED = 0.9;

// [name, commands (any one found is enough), how to get it, required]
export const CLIS = [
  ["git", ["git"], "sudo apt install git", true],
  ["hc", ["hc"], "install herdr-core from https://herdr.dev/download/ (0xagent starts every pane through it)", false],
  ["herdr", ["herdr"], "install herdr only for the deprecated OXAGENT_BACKEND=herdr and jobs started on it", false],
  ["claude", ["claude"], "install Claude Code (npm i -g @anthropic-ai/claude-code)", true],
  ["rg", ["rg"], "sudo apt install ripgrep", true],
  ["jq", ["jq"], "sudo apt install jq", true],
  ["file", ["file"], "sudo apt install file", true],
  ["ImageMagick", ["magick", "identify"], "sudo apt install imagemagick", true],
  ["agent-browser", ["agent-browser"], "npm i -g agent-browser (only for browser checks)", false],
  ["pi", ["pi"], "npm i -g @earendil-works/pi-coding-agent (only for --kind pi jobs)", false],
];

const ok = (name, detail) => ({ name, status: "ok", detail });
const bad = (name, detail, fix, status = "fail") => ({ name, status, detail, fix });

export function cliChecks(probe) {
  return CLIS.map(([name, cmds, fix, required]) => {
    const found = cmds.map((c) => [c, probe.which(c)]).find(([, path]) => path);
    if (found) return ok(name, found[1]);
    return bad(name, `${cmds.join(" or ")} not on PATH`, `${fix}. 0xagent does not install it`, required ? "fail" : "warn");
  });
}

export function nodeCheck(probe) {
  const v = probe.nodeVersion();
  const major = Number(/^v?(\d+)/.exec(v || "")?.[1]);
  if (!major) return bad("node", "node not on PATH", `install node >= ${MIN_NODE_MAJOR} (nvm install ${MIN_NODE_MAJOR})`);
  return major >= MIN_NODE_MAJOR ? ok("node", v) : bad("node", `${v} is older than ${MIN_NODE_MAJOR}`, `nvm install ${MIN_NODE_MAJOR} && nvm use ${MIN_NODE_MAJOR}`);
}

// plan: deps.planDeps(main, worktree) for a job worktree, or null for the main checkout only.
// workspace: deps.workspaceMissing(worktree) ({ kind, missing, install }) when the worktree is a
// workspace repo, else null; last: the job's last job.deps entry (a failed worktreeSetup shows here).
export function depsCheck({ repo, worktree, plan, jobId, workspace, last }) {
  if (worktree && workspace) return workspaceDepsCheck({ worktree, plan, jobId, workspace, last });
  if (!existsSync(join(repo, "package.json"))) return ok("node_modules", "no package.json");
  let pkg = {};
  try {
    pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")) || {};
  } catch {
    pkg = {};
  }
  if (![pkg.dependencies, pkg.devDependencies, pkg.optionalDependencies].some((d) => d && Object.keys(d).length)) return ok("node_modules", "no dependencies in package.json");
  if (!worktree) {
    return existsSync(join(repo, "node_modules")) ? ok("node_modules", `${repo}/node_modules present`) : bad("node_modules", `${repo} has no node_modules`, `run the repo's install in ${repo} (npm ci)`, "warn");
  }
  const todo = (plan || []).filter((p) => p.action !== "ok");
  if (!todo.length) return ok("node_modules", "linked to the main checkout (or a real install)");
  return bad("node_modules", todo.map((p) => `${p.dir}: ${p.action} (${p.reason})`).join("; "), todo.some((p) => p.action === "install") ? `run ${todo.find((p) => p.install)?.install?.join(" ") || "the install"} in ${worktree}` : `0xagent doctor --job ${jobId} --fix (relinks to the main checkout)`);
}

function workspaceDepsCheck({ worktree, plan, jobId, workspace, last }) {
  const step = (plan || []).find((p) => p.action === "setup" || p.action === "install");
  const how = step?.action === "setup" ? `worktreeSetup (${step.setup})` : (step?.install || workspace.install || ["npm", "install"]).join(" ");
  const fix = `run ${how} in ${worktree}${jobId ? `, or 0xagent doctor --job ${jobId} --fix` : ""}`;
  const hookFailed = last?.action === "setup" && last.ok === false;
  const missing = workspace.missing || [];
  if (missing.length) {
    return bad("node_modules", `${workspace.kind} workspace worktree has no install (missing ${missing.join(", ")})${hookFailed ? "; the last worktreeSetup run failed" : ""}`, fix);
  }
  if (hookFailed) return bad("node_modules", `${workspace.kind} workspace: the last worktreeSetup run failed`, fix, "warn");
  return ok("node_modules", `${workspace.kind} workspace: installed in the worktree`);
}

// ports: [{ port, user }] where user is a process line or "" when free.
export function portChecks(ports) {
  if (!ports) return [];
  return ports.map(({ port, user }) => (user ? bad(`port ${port}`, `in use: ${user}`, `stop that process if it is a stale server from a finished job (0xagent cleanup finds those inside job worktrees), or let the job pick another of its ports`, "warn") : ok(`port ${port}`, "free")));
}

export function diskCheck(stat) {
  if (!stat) return bad("disk", "could not read", "check df -h", "warn");
  const freeMb = Math.floor(stat.freeBytes / 1048576);
  const used = stat.totalBytes ? 1 - stat.freeBytes / stat.totalBytes : 0;
  const detail = `${freeMb} MB free (${Math.round(used * 100)}% used)`;
  if (freeMb < MIN_FREE_DISK_MB) return bad("disk", detail, "free space: timeout 120 0xagent cleanup --dry-run lists done-job worktrees and their sizes");
  if (used > WARN_DISK_USED) return bad("disk", detail, "timeout 120 0xagent cleanup --dry-run lists what can go", "warn");
  return ok("disk", detail);
}

// hint: guard.finishedHint, naming the finished jobs that still hold memory ("" when none).
export function memoryCheck(availableMb, minMb, hint = "") {
  if (availableMb == null) return bad("memory", "MemAvailable unknown", "check free -m", "warn");
  return availableMb >= minMb ? ok("memory", `${availableMb} MB available`) : bad("memory", `${availableMb} MB available, under ${minMb} MB`, hint || "wait for workers to finish, or close idle panes of finished jobs (timeout 120 0xagent cleanup)", "warn");
}

export function swapCheck(swapMb) {
  if (swapMb == null) return ok("swap", "unknown (no meminfo)");
  if (swapMb > 0) return ok("swap", `${swapMb} MB`);
  return bad("swap", "no swap: when memory runs out, the kernel's OOM killer ends processes (a pane, Chrome, a build) instead of the host slowing down", "a 2-4 GB swapfile or zram, set up by hand (needs sudo; 0xagent never does it)", "warn");
}

export const WARN_TMPFS_MB = 1024;

// tmp: { path, fstype, usedBytes } of the temp folder's filesystem. A tmpfs holds its files in RAM.
export function tmpfsCheck(tmp) {
  if (!tmp?.fstype) return ok("tmp", "filesystem unknown");
  const usedMb = Math.round((tmp.usedBytes || 0) / 1048576);
  if (tmp.fstype !== "tmpfs") return ok("tmp", `${tmp.path} on ${tmp.fstype}`);
  const detail = `${tmp.path} is a tmpfs (RAM) with ${usedMb} MB in use`;
  if (usedMb <= WARN_TMPFS_MB) return ok("tmp", detail);
  return bad("tmp", detail, "timeout 120 0xagent cleanup --dry-run lists the Claude scratch folders of finished jobs it would remove; other files there are yours to judge", "warn");
}

// Claude Code keeps folder trust per project path in ~/.claude.json (projects[<path>].hasTrustDialogAccepted);
// a job worktree is trusted through its repo root. Claude offers no supported way to pre-trust from the
// command line, so 0xagent only reports it.
export function trustCheck({ repo, claudeJson }) {
  let data = null;
  try {
    data = JSON.parse(readFileSync(claudeJson, "utf8"));
  } catch {
    return bad("claude trust", `${claudeJson} not readable`, `run claude once in ${repo} and choose "Yes, I trust this folder"`, "warn");
  }
  if (data?.projects?.[repo]?.hasTrustDialogAccepted === true) return ok("claude trust", `${repo} trusted`);
  return bad("claude trust", `${repo} is not trusted by Claude Code: every claude pane would stop on the folder-trust dialog`, `once, by hand: cd ${repo} && claude, choose "Yes, I trust this folder", then /exit. 0xagent never accepts the dialog for you`);
}

// herdr-core serve, which every hc pane runs under. Read-only: the socket file and the process, never an
// hc command (any of them, even hc server status, starts a core when none runs).
export function hcServeCheck({ socket, socketExists, serving }) {
  if (socketExists && serving) return ok("herdr-core", `serve running, socket ${socket}`);
  const why = !serving ? "no herdr-core serve process" : `no socket at ${socket}`;
  return bad("herdr-core", `${why}: 0xagent run on the hc default would refuse to start`, "open the Herdr app on this host or run hc server start; 0xagent never starts it (OXAGENT_BACKEND=herdr uses the deprecated herdr instead)", "warn");
}

// Pi on hc: only Pi that reports OSC 7501 status (1.1.0+) can be watched there.
export function piStatusCheck(version, min, reports) {
  if (reports(version)) return ok("pi status", `pi ${version} reports its state to herdr-core (OSC 7501)`);
  return bad("pi status", `pi ${version || "(version unknown)"} reports no state to herdr-core: pi jobs on hc are refused`, `update pi to ${min} or later (npm i -g @earendil-works/pi-coding-agent@latest); OXAGENT_BACKEND=herdr runs pi jobs on the deprecated herdr meanwhile`, "warn");
}

// The backend each source resolves to (--backend, OXAGENT_BACKEND, repo config, default) and which wins.
// resolved is lib/backend resolveBackend's { sources }; error is a bad source or t3 block that would stop 0xagent new/run.
export function backendCheck({ sources = [], error = "", built = ["hc", "herdr"] } = {}) {
  const parts = [{ source: "--backend", flag: true }, ...sources.filter((s) => s.source !== "--backend")].map((s) => {
    if (s.flag) return "--backend n/a (per command)";
    if (s.error) return `${s.source} invalid (${JSON.stringify(String(s.value))})`;
    return `${s.source} ${s.set ? s.name : "unset"}`;
  });
  const win = sources.find((s) => s.set && s.source !== "--backend");
  const detail = `${parts.join(", ")}; wins: ${win ? `${win.source} -> ${win.error ? "invalid" : win.name}` : "none"}`;
  if (error) return bad("backend", `${detail}; ${error}`, "fix OXAGENT_BACKEND or the repo .0xagent/config.json (backend: hc, t3 or herdr; t3: url, baseDir, provider)");
  if (win && !built.includes(win.name)) return bad("backend", `${detail}; ${win.name} is not built yet: 0xagent run refuses it`, "pick hc (the default) with --backend hc, OXAGENT_BACKEND or the config", "warn");
  return ok("backend", detail);
}

export function chromeCheck(orphans) {
  if (!orphans.length) return ok("chrome", "no orphan agent-browser Chrome");
  return bad("chrome", `${orphans.length} orphan agent-browser Chrome root(s) with no running job (pids ${orphans.slice(0, 5).join(", ")})`, "timeout 120 0xagent cleanup", "warn");
}

export const T3_REQUIRED_TOOLS = ["t3_thread_launch", "t3_thread_send", "t3_thread_wait", "t3_thread_read", "t3_thread_interrupt", "t3_thread_organize", "t3_pending_request", "orchestrator_capabilities"];
export const T3_WARN_EXPIRY_DAYS = 3;
const T3_PROBE_MS = 5000;

const within = (ms, promise, what) => Promise.race([promise, new Promise((_, rej) => setTimeout(() => rej(new Error(`${what} timed out after ${ms} ms`)), ms).unref())]);

// The "t3" section of 0xagent doctor (docs/doctor.md#t3): read-only probes of the t3 service at url.
// It never starts, restarts or installs the server and never prints a token (the minted token is
// used for tools/list only; the credential file is parsed for its expiry, its token is dropped).
// opts: bin, env, url, baseDir, fetch, timeoutMs, now (tests inject them).
export async function t3Checks({ url, baseDir = null, bin = "t3", env = process.env, fetch: fetchFn = globalThis.fetch, timeoutMs = T3_PROBE_MS, now = Date.now() } = {}) {
  const cli = { bin, env, timeoutMs, ...(baseDir ? { baseDir } : {}) };
  const checks = [];
  const guard = (fn, what) => within(timeoutMs + 1000, Promise.resolve().then(fn), what);
  const byHand = "0xagent never starts, restarts or installs the t3 server; start or fix it by hand (t3 service status, t3 service start)";

  const ver = await guard(() => t3Version(cli), "t3 --version").catch((e) => ({ ok: false, text: e.message }));
  checks.push(ver.ok ? ok("t3 version", ver.text || "t3 (version not printed)") : bad("t3 version", `t3 --version failed: ${ver.text || "no output"}`, "install t3 by hand and put it on PATH; 0xagent never installs it"));

  const svc = await guard(() => serviceStatus(cli), "t3 service status").catch((e) => ({ ok: false, text: e.message }));
  const svcLine = (svc.text || "").split("\n")[0].slice(0, 160);
  checks.push(svc.ok ? ok("t3 service status", svcLine || "ok") : bad("t3 service status", `t3 service status failed: ${svcLine || "no output"}`, byHand));

  const reach = await reachable({ url, fetch: fetchFn, timeoutMs });
  checks.push(reach.ok ? ok("t3 mcp", `${String(url).replace(/\/+$/, "")}/mcp reachable (HTTP ${reach.status})`) : bad("t3 mcp", `${String(url).replace(/\/+$/, "")}/mcp not reachable (${reach.error})`, `check t3.url (${url}) in .0xagent/config.json; ${byHand}`));

  let token = null;
  try {
    token = await guard(() => mintToken(cli), "t3 token mint");
    checks.push(ok("t3 token", "mint works (mcp-client, 1h; token not shown)"));
  } catch (e) {
    checks.push(bad("t3 token", String(e.message).replace(/\s+/g, " ").slice(0, 200), `run t3 auth session issue --subject mcp-client --ttl 1h --token-only by hand to see why${baseDir ? ` (--base-dir ${baseDir})` : ""}; ${byHand}`));
  }

  if (!reach.ok) {
    checks.push(bad("t3 tools", "skipped: /mcp is not reachable", `fix t3 mcp first; ${byHand}`, "warn"));
  } else if (!token) {
    checks.push(bad("t3 tools", "skipped: no token to call tools/list with", "fix t3 token first", "warn"));
  } else {
    const scoped = (u, o = {}) => fetchFn(u, { ...o, signal: AbortSignal.timeout(timeoutMs) });
    const client = createClient({ url, getToken: async () => token, fetch: scoped });
    try {
      const names = await guard(() => client.listTools(), "t3 tools/list");
      const missing = T3_REQUIRED_TOOLS.filter((t) => !names.includes(t));
      checks.push(missing.length ? bad("t3 tools", `${names.length} tools listed, missing: ${missing.join(", ")}`, "the t3 server is older or newer than 0xagent expects; update t3 by hand (0xagent never installs it) or tell Olaf") : ok("t3 tools", `all ${T3_REQUIRED_TOOLS.length} required tools present (${names.length} listed)`));
    } catch (e) {
      checks.push(bad("t3 tools", `tools/list failed: ${String(e.message).slice(0, 200)}`, `fix t3 mcp and t3 token first; ${byHand}`));
    } finally {
      client.close();
    }
  }

  checks.push(t3CredentialCheck({ env, now }, await pickCredential({ ...cli, env }).catch(() => null)));
  return checks;
}

// Full-access credential (JOBS.md D1, section 10): absent is fine (approval-required plus the allow hook).
function t3CredentialCheck({ env, now }, picked) {
  const file = fullAccessPath(env);
  let expiresAt = null;
  let present = false;
  try {
    const j = JSON.parse(readFileSync(file, "utf8"));
    present = true;
    const t = Date.parse(j?.expiresAt);
    if (!Number.isNaN(t)) expiresAt = t;
  } catch (e) {
    present = e instanceof SyntaxError;
  }
  const ceiling = picked?.ceiling || "approval-required";
  if (!present) return ok("t3 credential", `absent (${file}); ceiling approval-required: threads run approval-required plus the allow hook`);
  if (expiresAt === null) return bad("t3 credential", `${file} is malformed; ceiling ${ceiling}`, "write a fresh full-access credential (job 10); until then 0xagent uses the minted mcp-client token", "warn");
  const iso = new Date(expiresAt).toISOString();
  const left = expiresAt - now;
  if (left <= 0) return bad("t3 credential", `expired at ${iso}; ceiling ${ceiling}`, "issue a new full-access credential (job 10); until then 0xagent falls back to approval-required plus the allow hook", "warn");
  const hours = Math.ceil(left / 3600000);
  const days = Math.ceil(left / 86400000);
  const rest = hours < 48 ? `${hours} hour${hours === 1 ? "" : "s"}` : `${days} day${days === 1 ? "" : "s"}`;
  const detail = `present, expires ${iso} (in ${rest}); ceiling ${ceiling}`;
  if (left < T3_WARN_EXPIRY_DAYS * 86400000) return bad("t3 credential", detail, `expires within ${T3_WARN_EXPIRY_DAYS} days: issue a new full-access credential (job 10) before it lapses`, "warn");
  return ok("t3 credential", detail);
}

export function summary(checks) {
  const failed = checks.filter((c) => c.status === "fail").map((c) => c.name);
  const warnings = checks.filter((c) => c.status === "warn").map((c) => c.name);
  return { ok: !failed.length, failed, warnings };
}

export function render(checks) {
  const tag = { ok: "ok  ", warn: "warn", fail: "FAIL" };
  const lines = checks.map((c) => `  ${tag[c.status]}  ${c.name}: ${c.detail}${c.fix ? `\n          fix: ${c.fix}` : ""}`);
  const s = summary(checks);
  lines.push(s.ok ? `doctor: ok${s.warnings.length ? ` (${s.warnings.length} warning(s): ${s.warnings.join(", ")})` : ""}` : `doctor: ${s.failed.length} failed: ${s.failed.join(", ")}${s.warnings.length ? `; warnings: ${s.warnings.join(", ")}` : ""}`);
  return lines.join("\n");
}
