// The runtimes besides T3 (docs/design/factory.md §4): hc panes and headless processes. Here the
// harness is bound to the runtime: Claude Code for Claude models, Pi for every other provider.
// A workspace is just its worktree: the projectId these runtimes hand back is the worktree path.
// Every session gets OXAGENT_RUN=<run id> in its environment, so the hook and the resource sweep
// (§3.4) find its run. Claude Code sessions also get a per-session settings file: 0xagent's hooks,
// built-in subagents denied (§3.2). Pi has no hooks, so Pi sessions run without the edit guard.
import { spawn } from "node:child_process";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { stateDir } from "./config.ts";
import { readJson, writeJson } from "./fsx.ts";
import type { Handle, Runtime, SessionEvent, SessionState } from "./runtime.ts";
import { hookSettings } from "./workspace.ts";

export type Harness = "claude" | "pi";
export const harnessFor = (provider: string): Harness => (provider === "claude-code" || provider === "claude" ? "claude" : "pi");

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const q = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

export function onPath(bin: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.PATH ?? "").split(delimiter).some((d) => { try { accessSync(join(d, bin), constants.X_OK); return true; } catch { return false; } });
}

function missing(bins: string[], env?: NodeJS.ProcessEnv): string {
  const gone = bins.filter((b) => !onPath(b, env));
  return gone.length ? `${gone.join(" and ")} not found on PATH (${gone.map((b) => INSTALL[b]).join("; ")})` : "";
}
const INSTALL: Record<string, string> = { hc: "hc is herdr-core, the Herdr terminal core", claude: "Claude Code runs every Claude model", pi: "Pi runs every other provider" };

// The settings a Claude Code session loads with --settings: the worktree's hooks, no built-in
// subagents, and the run id for its tools.
export function sessionSettings(main: string, runId: string): any {
  const s = hookSettings(main);
  return { ...s, permissions: { ...s.permissions, deny: ["Agent", "Task"] }, env: { OXAGENT_RUN: runId } };
}

function writeSettings(main: string, dir: string, runId: string): string {
  const file = join(stateDir(main), dir, `${runId}.settings.json`);
  writeJson(file, sessionSettings(main, runId));
  return file;
}

// The harness command line. Pi's model "default" means Pi's own default model.
export function harnessArgv(o: { harness: Harness; provider: string; model: string; prompt: string; settings?: string; headless?: boolean; sessionId?: string; resume?: boolean }): string[] {
  if (o.harness === "claude") {
    const session = o.sessionId ? [o.resume ? "--resume" : "--session-id", o.sessionId] : [];
    return ["claude", ...(o.headless ? ["-p", "--output-format", "stream-json", "--verbose"] : []), ...session, "--model", o.model, ...(o.settings ? ["--settings", o.settings] : []), "--", o.prompt];
  }
  const model = o.provider === "pi" ? (o.model === "default" ? [] : ["--model", o.model]) : ["--provider", o.provider, "--model", o.model];
  return ["pi", ...(o.headless ? ["--mode", "json", "-p"] : []), ...(o.sessionId ? ["--session-id", o.sessionId] : []), ...model, "--approve", "--", o.prompt];
}

// What the watcher sees: one event per change of state, like T3's fallback.
export function transition(seen: Record<string, SessionState>, threadId: string, s: SessionState): SessionEvent[] {
  if (seen[threadId] === s) return [];
  const prev = seen[threadId];
  seen[threadId] = s;
  const at = new Date().toISOString();
  if (s === "needs-input") return [{ name: "needs-input", threadId, at }];
  if (s === "working") return prev === "needs-input" ? [{ name: "input-resolved", threadId, at }] : [];
  return [{ name: "settled", threadId, outcome: s === "settled" ? "completed" : s === "error" ? "failed" : "interrupted", at }];
}

async function pollEvents(state: (id: string) => Promise<SessionState | null>, ids: string[], cursor: unknown, timeoutMs: number, everyMs: number) {
  const cur: { seen: Record<string, SessionState> } = (cursor as any) ?? { seen: {} };
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const out: SessionEvent[] = [];
    for (const id of ids) {
      const s = await state(id).catch(() => null);
      if (s) out.push(...transition(cur.seen, id, s));
    }
    if (out.length || Date.now() >= deadline) return { events: out, cursor: cur };
    await sleep(Math.min(everyMs, Math.max(1, deadline - Date.now())));
  }
}

// ---- hc: herdr-core terminals ----

export type HcCall = (method: string, params: Record<string, unknown>) => Promise<any>;

// One JSON-RPC request through `hc connect`.
export function hcConnect(env: NodeJS.ProcessEnv = process.env, timeoutMs = 60000): HcCall {
  return (method, params) => new Promise((resolve, reject) => {
    const p = spawn("hc", ["connect"], { env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => p.kill(), timeoutMs);
    p.stdout!.on("data", (d) => { out += d; });
    p.stderr!.on("data", (d) => { err += d; });
    p.on("error", (e) => { clearTimeout(timer); reject(e); });
    p.on("close", (code) => {
      clearTimeout(timer);
      for (const line of out.split("\n")) {
        let msg: any;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg?.id !== 1) continue;
        if (msg.error) return reject(Object.assign(new Error(`hc ${method}: ${msg.error.message}`), { kind: msg.error.data?.kind }));
        return resolve(msg.result);
      }
      reject(new Error(err.trim() || `hc connect gave no answer (exit ${code})`));
    });
    p.stdin!.end(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })}\n`);
  });
}

// hc's terminal → a session state. Status words are the program's own (OSC 7501): idle, working,
// done, blocked, error. `turn` goes up each time the status leaves working, so idle at turn 0 is a
// session that has not started its first turn yet.
export function hcState(t: any): SessionState {
  if (!t) return "stopped";
  if (t.state !== "live") return t.reason === "killed" ? "stopped" : t.exit_code === 0 ? "settled" : "error";
  const s = t.status?.state;
  if (s === "blocked") return "needs-input";
  if (s === "error") return "error";
  if ((s === "idle" || s === "done") && Number(t.turn) > 0) return "settled";
  return "working";
}

const hcName = (runId: string): string => `oxa-${runId.toLowerCase().replace(/[^a-z0-9_-]+/g, "-")}`.slice(0, 32);

export function createHcRuntime(opts: { main: string; env?: NodeJS.ProcessEnv; call?: HcCall; pollMs?: number }): Runtime {
  const call = opts.call ?? hcConnect(opts.env);
  const get = async (address: string): Promise<any> => call("terminal.get", { terminal: address }).catch((e) => { if (e.kind === "not_found") return null; throw e; });
  return {
    name: "hc",

    async reachable() {
      const why = missing(["hc", "claude", "pi"], opts.env);
      if (why) return { ok: false, why };
      try { await call("server.status", {}); return { ok: true, why: "" }; }
      catch (e) { return { ok: false, why: `herdr-core is not running (${(e as Error).message}); start it with \`hc server start\` or the Herdr app; 0xagent never starts it` }; }
    },

    async openWorkspace({ worktree }) { return { projectId: worktree }; },

    async start({ projectId, title, provider, model, prompt, requestKey }) {
      // The same run never gets a second pane.
      const live = (await call("terminal.list", { labels: { oxagent_run: requestKey } }))?.terminals?.find((t: any) => t.state === "live");
      if (live) return { runtime: "hc", threadId: live.address, projectId, link: null };
      const harness = harnessFor(provider);
      const settings = harness === "claude" ? writeSettings(opts.main, "hc", requestKey) : undefined;
      const params: Record<string, unknown> = {
        argv: harnessArgv({ harness, provider, model, prompt, settings }),
        cwd: projectId,
        // The pane starts with the core's environment, not ours: the run id goes in here.
        env: { OXAGENT_RUN: requestKey, ...(harness === "pi" ? { PI_PROGRAM_STATUS: "1" } : {}) },
        labels: { oxagent_run: requestKey, oxagent_title: title.slice(0, 64) },
        name: hcName(requestKey),
        no_parent: true, no_notify: true, outlive_parent: true,
      };
      const r = await call("terminal.run", params).catch((e) => { if (e.kind !== "name_taken") throw e; delete params.name; return call("terminal.run", params); });
      if (!r?.address) throw new Error(`hc did not return a terminal for ${title}`);
      return { runtime: "hc", threadId: r.address, projectId, link: null };
    },

    // hc types the text in and presses Enter; it has no steer/queue split. Claude Code and Pi both
    // take text typed during a turn as the next message, so queue and steer behave the same here.
    async send(h, text) {
      try {
        await call("terminal.send", { terminal: h.threadId, text });
        return { delivered: true };
      } catch (e) { return { delivered: false, error: (e as Error).message }; }
    },

    async status(h) { return { state: hcState(await get(h.threadId)), link: null }; },

    async events(threadIds, cursor, timeoutMs) {
      return pollEvents(async (id) => hcState(await get(id)), threadIds, cursor, timeoutMs, opts.pollMs ?? 1500);
    },

    // The pane stays (finished, readable) until archive removes it.
    async stop(h) {
      const t = await get(h.threadId);
      if (t?.state === "live") await call("terminal.kill", { terminal: h.threadId });
    },

    async archive(h) {
      await this.stop(h);
      for (let i = 0; i < 20; i++) {
        try { await call("terminal.rm", { terminal: h.threadId }); return; }
        catch (e) { if ((e as any).kind === "not_found") return; await sleep(250); }
      }
    },
  };
}

// ---- headless: one process per turn ----
// State lives in .0xagent/headless/<id>.json, so the next CLI call or the watcher sees what an earlier
// one started. Each turn is a detached `sh` that runs the harness with output appended to <id>.log and
// writes the exit code to <id>.<turn>.exit. A later turn resumes the same session id.

export interface HeadlessSession {
  id: string; runId: string; cwd: string; harness: Harness; provider: string; model: string;
  sessionId: string; settings?: string; log: string; pid: number; turn: number; exitFile: string; stopped?: boolean;
}

export type Spawner = (cmd: string, args: string[], o: SpawnOptions) => Pick<ChildProcess, "pid" | "unref">;

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

export function headlessState(s: HeadlessSession | null, isAlive: (pid: number) => boolean = alive): SessionState {
  if (!s || s.stopped) return "stopped";
  if (isAlive(s.pid)) return "working";
  const code = existsSync(s.exitFile) ? Number(readFileSync(s.exitFile, "utf8").trim()) : null;
  return code === 0 ? "settled" : "error";
}

export function createHeadlessRuntime(opts: { main: string; env?: NodeJS.ProcessEnv; spawn?: Spawner; alive?: (pid: number) => boolean; kill?: (pid: number) => void; pollMs?: number }): Runtime {
  const dir = join(stateDir(opts.main), "headless");
  const file = (id: string): string => join(dir, `${id}.json`);
  const load = (id: string): HeadlessSession | null => readJson<HeadlessSession | null>(file(id), null);
  const isAlive = opts.alive ?? alive;
  // The whole process group: the sh wrapper and the harness under it.
  const kill = opts.kill ?? ((pid: number) => { try { process.kill(-pid, "SIGTERM"); } catch { /* gone */ } });

  // Runs one turn. `after`: wait for that turn's process to end first (a queued message).
  function turn(s: HeadlessSession, prompt: string, resume: boolean, after?: number): HeadlessSession {
    const n = s.turn + 1;
    const exitFile = join(dir, `${s.id}.${n}.exit`);
    const argv = harnessArgv({ harness: s.harness, provider: s.provider, model: s.model, prompt, settings: s.settings, headless: true, sessionId: s.sessionId, resume });
    const wait = after ? `while kill -0 ${after} 2>/dev/null; do sleep 1; done; ` : "";
    const script = `${wait}"$@" >> ${q(s.log)} 2>&1 < /dev/null; echo $? > ${q(exitFile)}`;
    const child = (opts.spawn ?? spawn)("sh", ["-c", script, "sh", ...argv], { cwd: s.cwd, env: { ...(opts.env ?? process.env), OXAGENT_RUN: s.runId }, detached: true, stdio: "ignore" });
    child.unref();
    if (!child.pid) throw new Error(`could not start ${s.harness} in ${s.cwd}`);
    const next = { ...s, pid: child.pid, turn: n, exitFile, stopped: false };
    writeJson(file(s.id), next);
    return next;
  }

  return {
    name: "headless",

    async reachable() {
      const why = missing(["claude", "pi"], opts.env);
      return { ok: !why, why };
    },

    async openWorkspace({ worktree }) { return { projectId: worktree }; },

    async start({ projectId, provider, model, prompt, requestKey }) {
      const id = `h-${createHash("sha256").update(requestKey).digest("hex").slice(0, 12)}`;
      const found = load(id);
      if (found) return { runtime: "headless", threadId: id, projectId: found.cwd, link: null }; // a retry
      const harness = harnessFor(provider);
      const s: HeadlessSession = {
        id, runId: requestKey, cwd: projectId, harness, provider, model, sessionId: randomUUID(),
        settings: harness === "claude" ? writeSettings(opts.main, "headless", requestKey) : undefined,
        log: join(dir, `${id}.log`), pid: 0, turn: 0, exitFile: "",
      };
      turn(s, prompt, false);
      return { runtime: "headless", threadId: id, projectId, link: null };
    },

    // A turn cannot take text mid-way. queue: a new turn that resumes the session once the current
    // one ends. steer: the current turn is killed and the session resumes at once with the text.
    async send(h, text, delivery) {
      const s = load(h.threadId);
      if (!s) return { delivered: false, error: `no headless session ${h.threadId}` };
      const running = !s.stopped && isAlive(s.pid);
      if (running && delivery === "steer") kill(s.pid);
      turn(s, text, true, running && delivery === "queue" ? s.pid : undefined);
      return { delivered: true };
    },

    async status(h) { return { state: headlessState(load(h.threadId), isAlive), link: null }; },

    async events(threadIds, cursor, timeoutMs) {
      return pollEvents(async (id) => headlessState(load(id), isAlive), threadIds, cursor, timeoutMs, opts.pollMs ?? 1000);
    },

    async stop(h) {
      const s = load(h.threadId);
      if (!s || s.stopped) return;
      if (isAlive(s.pid)) kill(s.pid);
      writeJson(file(s.id), { ...s, stopped: true });
    },

    // The log and state stay for reading; nothing else to put away.
    async archive(h) { await this.stop(h); },
  };
}
