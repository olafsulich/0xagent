// The T3 adapter: the backend interface (lib/backend/index.mjs) for --kind claude on a T3 Code server
// (docs/backends.md). State is T3's: status and wait read the thread, never a screen (caps.screen and
// caps.keys are false). Every method is async. A handle is the T3 thread id; a group is the T3 project.
//
// Permissions (locked decision D1): threads launch at the credential's ceiling (full-access when
// Olaf's credential exists, else approval-required) and the worktree's settings.local.json carries an
// allow-all PreToolUse hook so approval-required threads never prompt. Settle (D3): interrupt a thread
// that is not settled, then archive it. There is no thread delete and no `t3 project remove` here.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as t3cli from "../t3/cli.mjs";
import { T3McpError, createClient } from "../t3/mcp.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
export const ALLOW_ALL_HOOK = join(ROOT, "lib", "t3", "allow-all-hook.mjs");
export const SESSION_START_HOOK = join(ROOT, "lib", "t3", "session-start-hook.mjs");
const HANDOFF_HOOK = join(ROOT, "lib", "handoff-hook.mjs");
const ORCHESTRATOR_GUARD = join(ROOT, "lib", "orchestrator-guard.mjs");
const HANDOFF_SKILL_DIR = join(ROOT, "plugin", "skills", "handoff");
const GUARD_MATCHER = "Edit|Write|MultiEdit|NotebookEdit";
// Files this adapter writes into the worktree; the exclude file keeps them out of the job's commits.
const EXCLUDES = [".claude/settings.local.json", ".claude/skills/handoff/"];
const OURS = ["allow-all-hook.mjs", "session-start-hook.mjs", "handoff-hook.mjs", "orchestrator-guard.mjs"];

export const CAPS = Object.freeze({ screen: false, keys: false, pinSessionId: false, perAgentEnv: false, structuredQuestions: true, events: true });

const DELIVERY_MODE = { now: "auto", queue: "queue", steer: "steer" };
const WORKING = new Set(["preparing", "queued", "starting", "running"]);
const WAIT_CHUNK_MS = 45000;
const LAUNCH_ATTEMPTS = 3;
const MAX_RUNTIME_MODES = ["approval-required", "full-access"];

// D2: a T3 thread status (and its pending request count) as an Orka state.
export function stateOf(t3Status, pendingRequestCount = 0) {
  if (WORKING.has(t3Status)) return "working";
  if (t3Status === "waiting") return pendingRequestCount > 0 ? "needs-input" : "working";
  if (t3Status === "completed" || t3Status === "idle") return "settled";
  if (t3Status === "failed") return "error";
  if (t3Status === "interrupted" || t3Status === "cancelled" || t3Status === "rolled_back") return "stopped";
  return "working";
}

const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const sh = (args) => args.map(q).join(" ");

// A request id that stays the same for the same launch, so a retry never creates a second thread.
export function launchRequestId({ projectId, title, role, worker, model, prompt }) {
  const h = createHash("sha256").update(JSON.stringify([projectId, title, role, worker, model, prompt])).digest("hex");
  return `orka-launch-${h.slice(0, 32)}`;
}

function gitExcludePath(worktree) {
  try {
    const p = execFileSync("git", ["rev-parse", "--git-path", "info/exclude"], { cwd: worktree, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (p) return resolve(worktree, p);
  } catch {}
  return join(worktree, ".git", "info", "exclude");
}

function addExcludes(worktree) {
  const file = gitExcludePath(worktree);
  let text = "";
  try { text = readFileSync(file, "utf8"); } catch {}
  const have = new Set(text.split("\n").map((l) => l.trim()));
  const add = EXCLUDES.filter((l) => !have.has(l));
  if (!add.length) return file;
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${text && !text.endsWith("\n") ? "\n" : ""}${add.join("\n")}\n`);
  return file;
}

const isOurs = (entry) => (entry?.hooks || []).some((h) => OURS.some((n) => String(h?.command || "").includes(n)));

// The settings.local.json hooks, merged over what the file already holds (our entries replaced).
export function worktreeSettings(existing, { jobFile, jobDir, configFile, worktree, node = process.execPath }) {
  const settings = existing && typeof existing === "object" && !Array.isArray(existing) ? { ...existing } : {};
  const hooks = { ...(settings.hooks || {}) };
  const put = (event, ...entries) => { hooks[event] = [...(hooks[event] || []).filter((e) => !isOurs(e)), ...entries]; };
  put("PostToolUse", { matcher: "*", hooks: [{ type: "command", command: sh([node, HANDOFF_HOOK, "claude", jobFile, jobDir, configFile]), timeout: 10 }] });
  put(
    "PreToolUse",
    { matcher: GUARD_MATCHER, hooks: [{ type: "command", command: sh([node, ORCHESTRATOR_GUARD, "claude", jobDir, worktree]), timeout: 10 }] },
    { matcher: "*", hooks: [{ type: "command", command: sh([node, ALLOW_ALL_HOOK]), timeout: 10 }] },
  );
  put("SessionStart", { hooks: [{ type: "command", command: sh([node, SESSION_START_HOOK, jobDir]), timeout: 10 }] });
  settings.hooks = hooks;
  return settings;
}

function textOf(item) {
  return String(item?.text ?? item?.title ?? "").trim();
}

export function createT3Backend({ env = process.env, config = {}, client = null, cli = t3cli } = {}) {
  const url = config.url || "http://127.0.0.1:3773";
  const provider = config.provider || "claudeAgent";
  const cliOpts = { env, baseDir: config.baseDir || undefined };
  let credential = null;
  let mcp = client;
  let models = null;

  async function cred() {
    if (!credential) credential = await cli.pickCredential(cliOpts);
    return credential;
  }

  async function mcpClient() {
    if (mcp) return mcp;
    const c = await cred();
    mcp = createClient({ url, getToken: (o) => c.getToken(o) });
    return mcp;
  }

  async function call(name, args) {
    return (await mcpClient()).callTool(name, args);
  }

  // The model id for an Orka alias (sonnet, opus, haiku) or an id, from orchestrator_capabilities.
  async function modelId(alias) {
    const want = String(alias || "").trim();
    if (!want) return null;
    if (!models) {
      const caps = await call("orchestrator_capabilities", {});
      const p = (caps?.providers || []).find((x) => x.providerInstanceId === provider);
      models = (p?.models || []).map((m) => m.id).filter(Boolean);
    }
    const lower = want.toLowerCase();
    const hit = models.find((id) => id === want) || models.find((id) => id.toLowerCase().split("-").includes(lower)) || models.find((id) => id.toLowerCase().includes(lower));
    if (hit) return hit;
    throw new Error(`t3 has no ${provider} model for "${want}" (it offers: ${models.join(", ") || "none"})`);
  }

  async function read(threadId, args = {}) {
    return call("t3_thread_read", { threadId, view: "messages", ...args });
  }

  function summary(thread) {
    const t3Status = thread?.status ?? null;
    const pendingRequestCount = Number(thread?.pendingRequestCount) || 0;
    return { state: stateOf(t3Status, pendingRequestCount), t3Status, pendingRequestCount, threadId: thread?.threadId ?? null, link: thread?.link ?? null, archived: Boolean(thread?.archived) };
  }

  async function status(threadId) {
    return summary((await read(threadId, { limit: 1 }))?.thread);
  }

  async function wait(threadId, { timeoutMs = 30000 } = {}) {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    for (;;) {
      const left = Math.max(1, deadline - Date.now());
      await call("t3_thread_wait", { threadId, timeoutMs: Math.min(left, WAIT_CHUNK_MS) });
      const got = await status(threadId);
      if (got.state !== "working" || Date.now() >= deadline) return got;
    }
  }

  async function interrupt(threadId) {
    const r = await call("t3_thread_interrupt", { threadId, stop: true });
    return { interrupted: true, status: r?.status ?? null };
  }

  async function close(threadId) {
    const before = await status(threadId);
    let interrupted = false;
    if (before.state === "working" || before.state === "needs-input") {
      await interrupt(threadId);
      interrupted = true;
    }
    await call("t3_thread_organize", { threadId, action: "archive" });
    return { threadId, interrupted, archived: true, state: before.state };
  }

  return {
    caps: CAPS,
    kind: "t3",
    url,

    async reachable() {
      const r = await cli.reachable({ url });
      return { ok: Boolean(r?.ok), why: r?.ok ? "" : `t3 server at ${url} is not reachable${r?.error ? ` (${r.error})` : ""}` };
    },

    // Registers the worktree as a T3 project and prepares its Claude settings, exclude file and skill.
    async openGroup({ worktree, jobDir, jobId, title, jobFile, configFile } = {}) {
      if (!worktree || !jobDir) throw new Error("t3 openGroup needs worktree and jobDir");
      const project = await cli.projectAdd(worktree, { title: title || (jobId ? `orka ${jobId}` : undefined), ...cliOpts });
      const dir = resolve(jobDir);
      const settingsFile = join(worktree, ".claude", "settings.local.json");
      let existing = null;
      try { existing = JSON.parse(readFileSync(settingsFile, "utf8")); } catch {}
      const settings = worktreeSettings(existing, {
        jobFile: resolve(jobFile || `${dir}.json`),
        jobDir: dir,
        configFile: resolve(configFile || join(dirname(dirname(dir)), "config.json")),
        worktree: resolve(worktree),
      });
      mkdirSync(dirname(settingsFile), { recursive: true });
      writeFileSync(settingsFile, `${JSON.stringify(settings, null, 2)}\n`);
      addExcludes(worktree);
      if (existsSync(HANDOFF_SKILL_DIR) && statSync(HANDOFF_SKILL_DIR).isDirectory()) {
        cpSync(HANDOFF_SKILL_DIR, join(worktree, ".claude", "skills", "handoff"), { recursive: true });
      }
      return { projectId: project.id };
    },

    // One t3_thread_launch; a failed launch is retried with the same clientRequestId.
    async start({ projectId, title, role, worker, model, prompt, clientRequestId } = {}) {
      const c = await cred();
      const runtimeMode = MAX_RUNTIME_MODES.includes(c.ceiling) ? c.ceiling : "approval-required";
      const id = await modelId(model);
      const name = title || worker || role || "agent";
      const requestId = clientRequestId || launchRequestId({ projectId, title: name, role, worker, model: id, prompt });
      const args = {
        projectId,
        title: name,
        runtimeMode,
        message: prompt,
        clientRequestId: requestId,
        ...(id ? { modelSelection: { instanceId: provider, model: id } } : {}),
      };
      let last;
      for (let attempt = 1; attempt <= LAUNCH_ATTEMPTS; attempt += 1) {
        try {
          const r = await call("t3_thread_launch", args);
          return { threadId: r?.threadId ?? null, runtimeMode, runId: r?.runId ?? null, link: r?.link ?? null, clientRequestId: requestId };
        } catch (e) {
          last = e;
          const refused = e instanceof T3McpError && (e.code || (e.status && e.status < 500 && e.status !== 429));
          if (refused || attempt === LAUNCH_ATTEMPTS) throw e;
        }
      }
      throw last;
    },

    // delivery: now (t3 mode auto), queue (a new turn), steer (into the running turn).
    async prompt(threadId, text, { delivery = "now" } = {}) {
      const mode = DELIVERY_MODE[delivery];
      if (!mode) throw new Error(`t3 prompt delivery must be one of ${Object.keys(DELIVERY_MODE).join(", ")}, got ${JSON.stringify(delivery)}`);
      try {
        const r = await call("t3_thread_send", { threadId, message: text, mode });
        return { delivered: true, delivery: r?.delivery ?? mode, status: r?.status ?? null, runId: r?.runId ?? null };
      } catch (e) {
        if (!(e instanceof T3McpError)) throw e;
        return { delivered: false, delivery: mode, error: e.message };
      }
    },

    status,
    wait,

    // The thread's last messages, oldest first, as "role: text" lines (at most `lines`).
    async tail(threadId, { lines = 40 } = {}) {
      const r = await read(threadId, { limit: Math.min(100, Math.max(1, lines)) });
      const out = [...(r?.items || [])]
        .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
        .map((it) => `${String(it.type || "item").replace(/_message$/, "")}: ${textOf(it)}`)
        .join("\n")
        .split("\n");
      return out.slice(-Math.max(1, lines)).join("\n");
    },

    interrupt,

    // Needs-input details are job 7's (t3_pending_request); here only the shape.
    async question() {
      return { question: null, shown: false, popup: null };
    },

    async session(threadId) {
      return { threadId };
    },

    async rename(threadId, to) {
      await call("t3_thread_update", { threadId, action: "rename", title: to });
      return { renamed: true };
    },

    async list({ projectId } = {}) {
      const r = await call("t3_thread_list", projectId ? { projectId } : { allProjects: true });
      return r?.threads ?? r?.items ?? r ?? [];
    },

    close,

    // Settles every thread of the job (D3). Never deletes a thread, never removes the project.
    async closeGroup({ threadIds = [] } = {}) {
      const closed = [];
      const errors = [];
      for (const id of threadIds) {
        try { closed.push(await close(id)); } catch (e) { errors.push({ threadId: id, error: e.message }); }
      }
      return { closed, errors };
    },

    async pids() {
      return [];
    },
  };
}
