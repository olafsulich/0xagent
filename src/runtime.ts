// Runtimes: where Worker sessions run (docs/design/factory.md §4): T3 here, hc and headless in
// runtimes.ts.
// A runtime knows nothing about templates or tasks: it opens a workspace, starts a session with a
// prompt and a model, sends it text, reports its state and stops it.
import { createHash } from "node:crypto";
// @ts-ignore -- plain JS modules carried over from the old runner's T3 client
import * as t3cli from "./t3/cli.mjs";
// @ts-ignore
import { createClient, T3McpError } from "./t3/mcp.mjs";
import { createHcRuntime, createHeadlessRuntime, transition } from "./runtimes.ts";

export type SessionState = "working" | "needs-input" | "settled" | "error" | "stopped";
// runtimeMode: the mode a T3 thread was started in; it keeps it for its whole life.
export interface Handle { runtime: string; threadId: string; projectId?: string; link?: string | null; runtimeMode?: string }
// backgroundAwaited: commands the session ended its turn to wait for; it wakes when they report. A
// runtime that cannot tell leaves it out.
// items: how long the session has grown, when the runtime knows.
export interface SessionStatus { state: SessionState; link: string | null; backgroundAwaited?: number; items?: number }
export interface SessionEvent { name: "settled" | "needs-input" | "input-resolved"; threadId: string; outcome?: string | null; at: string }
// The sign-in Workers start with. warning: why that is not (or soon will not be) full-access.
export interface CredentialInfo { ceiling: "full-access" | "approval-required"; expiresAt: string | null; warning: string | null }
// What a session that needs input waits on: a permission prompt nobody else can answer, or a question.
export type InputKind = "permission" | "user_input";

export interface Runtime {
  name: string;
  reachable(): Promise<{ ok: boolean; why: string }>;
  openWorkspace(opts: { worktree: string; title: string }): Promise<{ projectId: string }>;
  start(opts: { projectId: string; title: string; provider: string; model: string; prompt: string; requestKey: string }): Promise<Handle>;
  send(h: Handle, text: string, delivery: "steer" | "queue"): Promise<{ delivered: boolean; error?: string }>;
  unarchive?(h: Handle): Promise<void>; // bring an archived session back before it takes another turn
  status(h: Handle): Promise<SessionStatus>;
  events(threadIds: string[], cursor: unknown, timeoutMs: number): Promise<{ events: SessionEvent[]; cursor: unknown }>;
  stop(h: Handle): Promise<void>;
  archive(h: Handle): Promise<void>;
  closeWorkspace?(projectId: string): Promise<void>; // the task closed: hide its project, keep its threads
  credential?(): Promise<CredentialInfo>;
  inputKind?(h: Handle): Promise<InputKind | null>; // null: cannot tell
}

export const EXPIRY_WARN_MS = 5 * 24 * 3600 * 1000;

function credentialWarning(c: { ceiling: string; expiresAt?: string | null; warning?: string | null }): string | null {
  if (c.ceiling !== "full-access") return `${c.warning ?? "no full-access credential; Workers start in approval-required"}. Run \`0xagent t3 login\`.`;
  if (c.expiresAt && Date.parse(c.expiresAt) - Date.now() <= EXPIRY_WARN_MS) return `full-access credential expires at ${c.expiresAt}; after that Workers start in approval-required. Run \`0xagent t3 login\`.`;
  return null;
}

// Provider names in 0xagent config → T3 provider instance ids.
const T3_PROVIDERS: Record<string, string> = { claude: "claudeAgent", codex: "codex", pi: "pi", opencode: "opencode" };
export const t3Provider = (p: string): string => T3_PROVIDERS[p] ?? p;

const WORKING = new Set(["preparing", "queued", "starting", "running"]);

export function t3State(status: string | null | undefined, pending = 0): SessionState {
  // A pending request means input is needed whatever the turn says, as T3's own `thread wait` reads it.
  if (pending > 0 && status && (status === "waiting" || WORKING.has(status))) return "needs-input";
  if (status && (status === "waiting" || WORKING.has(status))) return "working";
  if (status === "completed" || status === "idle") return "settled";
  if (status === "failed") return "error";
  if (status === "interrupted" || status === "cancelled" || status === "rolled_back") return "stopped";
  return "working";
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export function createT3Runtime(opts: { url?: string; env?: NodeJS.ProcessEnv; call?: (name: string, args: unknown) => Promise<any>; poll?: (name: string, cursor: unknown) => Promise<any>; cli?: any } = {}): Runtime {
  const url = opts.url ?? "http://127.0.0.1:3773";
  const cli = opts.cli ?? t3cli;
  let credential: any = null;
  let client: any = null;

  // Read every time: the watcher outlives a sign-in and an expiry.
  async function cred(): Promise<any> {
    const next = await cli.pickCredential({ env: opts.env ?? process.env });
    if (credential && (credential.ceiling !== next.ceiling || credential.expiresAt !== next.expiresAt)) client = null;
    credential = next;
    return credential;
  }
  async function mcp(): Promise<any> {
    const c = await cred();
    if (client) return client;
    client = createClient({ url, getToken: (o: unknown) => c.getToken(o) });
    return client;
  }
  const call = opts.call ?? (async (name: string, args: unknown) => (await mcp()).callTool(name, args));
  const poll = opts.poll ?? (async (name: string, cursor: unknown) => (await mcp()).pollEvents({ name, cursor }));

  async function read(threadId: string): Promise<any> {
    return call("t3_thread_read", { threadId, view: "messages", limit: 1 });
  }

  return {
    name: "t3",

    async reachable() {
      const r = await cli.reachable({ url });
      return { ok: Boolean(r?.ok), why: r?.ok ? "" : `the T3 server at ${url} is not reachable${r?.error ? ` (${r.error})` : ""}; 0xagent never starts it` };
    },

    async openWorkspace({ worktree, title }) {
      const p = await cli.projectAdd(worktree, { title, env: opts.env ?? process.env });
      return { projectId: p.id };
    },

    async start({ projectId, title, provider, model, prompt, requestKey }) {
      const c = await cred();
      const runtimeMode = c.ceiling === "full-access" ? "full-access" : "approval-required";
      // The same request key on a retry never creates a second thread.
      const clientRequestId = `0xagent-${createHash("sha256").update(requestKey).digest("hex").slice(0, 32)}`;
      const r = await call("t3_thread_launch", { projectId, title, runtimeMode, message: prompt, clientRequestId, modelSelection: { instanceId: t3Provider(provider), model } });
      if (!r?.threadId) throw new Error(`t3 did not return a thread for ${title}`);
      return { runtime: "t3", threadId: r.threadId, projectId, link: r.link ?? null, runtimeMode };
    },

    async send(h, text, delivery) {
      try {
        await call("t3_thread_send", { threadId: h.threadId, message: text, mode: delivery });
        return { delivered: true };
      } catch (e) {
        if (!(e instanceof T3McpError)) throw e;
        // steer needs a running turn; an idle session takes the same words as its next turn.
        if (delivery === "steer" && (e as Error).message.includes("no running turn")) return this.send(h, text, "queue");
        return { delivered: false, error: (e as Error).message };
      }
    },

    async status(h) {
      const t = (await read(h.threadId))?.thread;
      const items = Number(t?.itemCount);
      // T3 lists these only while no turn runs.
      const backgroundAwaited = (t?.pendingBackgroundTasks ?? []).filter((x: any) => x?.awaited).length;
      return { state: t3State(t?.status, Number(t?.pendingRequestCount) || 0), link: t?.link ?? null, backgroundAwaited, ...(Number.isFinite(items) && t?.itemCount != null ? { items } : {}) };
    },

    async credential() {
      const c = await cred();
      return { ceiling: c.ceiling, expiresAt: c.expiresAt ?? null, warning: credentialWarning(c) };
    },

    // T3 lists questions but not approvals: a pending request that is not in the list is a permission prompt.
    async inputKind(h) {
      const ids = (await call("t3_pending_request", { action: "list", threadId: h.threadId }))?.requestIds;
      if (!Array.isArray(ids)) return null;
      if (ids.length) return "user_input";
      // Read after the list: one answered in between is no longer counted.
      return Number((await read(h.threadId))?.thread?.pendingRequestCount) > 0 ? "permission" : null;
    },

    // Events for these threads only: settled, needs-input, input-resolved. Falls back to reading
    // each thread's status when the server's event poll is not available.
    async events(threadIds, cursor, timeoutMs) {
      const ids = new Set(threadIds);
      const cur: { poll: Record<string, unknown>; seen: Record<string, SessionState> } = (cursor as any) ?? { poll: {}, seen: {} };
      const deadline = Date.now() + timeoutMs;
      const names: [string, SessionEvent["name"]][] = [["thread.run_settled", "settled"], ["thread.needs_input", "needs-input"], ["thread.input_resolved", "input-resolved"]];
      try {
        for (;;) {
          const out: SessionEvent[] = [];
          for (const [wire, name] of names) {
            const r = await poll(wire, cur.poll[wire] ?? null);
            cur.poll[wire] = r?.cursor ?? cur.poll[wire] ?? null;
            for (const raw of r?.events ?? []) {
              const d = raw?.data ?? raw ?? {};
              if (d.threadId && ids.has(d.threadId)) out.push({ name, threadId: d.threadId, outcome: d.outcome ?? null, at: d.occurredAt ?? new Date().toISOString() });
            }
          }
          // One type per poll: put them back in order, or a request made after an answer reads as answered.
          out.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
          if (out.length || Date.now() >= deadline) return { events: out, cursor: cur };
          await sleep(Math.min(1500, Math.max(1, deadline - Date.now())));
        }
      } catch (e) {
        if (!(e instanceof T3McpError)) throw e;
      }
      const out: SessionEvent[] = [];
      for (const threadId of threadIds) out.push(...transition(cur.seen, threadId, (await this.status({ runtime: "t3", threadId })).state));
      return { events: out, cursor: cur };
    },

    // An idle thread with background work is stopped too: T3 wakes it when the work reports.
    async stop(h) {
      const t = (await read(h.threadId))?.thread;
      const s = t3State(t?.status, Number(t?.pendingRequestCount) || 0);
      if (s === "working" || s === "needs-input" || t?.pendingBackgroundTasks?.length) await call("t3_thread_interrupt", { threadId: h.threadId, stop: true });
    },

    async archive(h) {
      await this.stop(h);
      await call("t3_thread_organize", { threadId: h.threadId, action: "archive" });
    },

    async unarchive(h) {
      await call("t3_thread_organize", { threadId: h.threadId, action: "unarchive" });
    },

    async closeWorkspace(projectId) {
      await call("t3_project_update", { projectId, archived: true });
    },
  };
}

// main: the repo whose .0xagent/ keeps the hc and headless session files.
export function runtimeFor(name: string, opts: { main: string; env?: NodeJS.ProcessEnv }): Runtime {
  if (name === "t3") return createT3Runtime({ env: opts.env });
  if (name === "hc") return createHcRuntime(opts);
  if (name === "headless") return createHeadlessRuntime(opts);
  throw new Error(`unknown runtime ${name}: t3, hc or headless`);
}
