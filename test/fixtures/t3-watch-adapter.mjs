// A fake T3 adapter for the OXAGENT_T3_ADAPTER seam, scripted through files so a test can change T3's answers while a
// detached `0xagent watch` runs. Nothing here talks to a server. Env:
//   T3W_DIR   a directory holding (all optional, re-read on every call):
//     events.jsonl   one event per line; bk.events hands each line out once (filtered by threadIds)
//     status.json    { "<threadId>": { state, t3Status, pendingRequestCount, link } }
//     question.json  { "<threadId>": <bk.question shape> }
//     respond.json   { ok, error } the answer bk.respond gives (default { ok: true })
//   every call is appended to T3W_DIR/calls.jsonl as { method, args }.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dir = () => process.env.T3W_DIR;
const note = (method, args) => appendFileSync(join(dir(), "calls.jsonl"), `${JSON.stringify({ method, args })}\n`);
const readJson = (name, fallback) => {
  try {
    return JSON.parse(readFileSync(join(dir(), name), "utf8"));
  } catch {
    return fallback;
  }
};
const lines = () => {
  const file = join(dir(), "events.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
};
const NONE = { question: null, shown: false, popup: null, kind: null, requestId: null, options: [], link: null };

export function createT3Backend() {
  let taken = 0;
  return {
    caps: { screen: false, keys: false, pinSessionId: false, perAgentEnv: false, structuredQuestions: true, events: true },
    kind: "t3",
    async reachable() {
      return { ok: true, why: "" };
    },
    async events({ threadIds = [], cursor = null, timeoutMs = 1000 } = {}) {
      note("events", { threadIds, cursor });
      const all = lines();
      const fresh = all.slice(taken);
      taken = all.length;
      const events = fresh.filter((e) => threadIds.includes(e.threadId)).map((e) => ({ runId: null, outcome: null, at: "2026-12-06T00:00:00Z", ...e }));
      if (!events.length) await new Promise((r) => setTimeout(r, Math.min(timeoutMs, 60)));
      return { events, cursor: String(taken), source: "poll" };
    },
    async status(threadId) {
      note("status", { threadId });
      const s = readJson("status.json", {})[threadId] || {};
      return { state: "working", t3Status: "running", pendingRequestCount: 0, threadId, link: null, archived: false, ...s };
    },
    async question(threadId) {
      note("question", { threadId });
      return { ...NONE, ...(readJson("question.json", {})[threadId] || {}) };
    },
    async respond(threadId, requestId, answer) {
      note("respond", { threadId, requestId, answer });
      return readJson("respond.json", { ok: true });
    },
    async prompt(threadId, text, opts = {}) {
      note("prompt", { threadId, text, delivery: opts.delivery });
      return { delivered: true, delivery: opts.delivery, status: null, runId: null };
    },
    async wait() {
      return { state: "working" };
    },
    async interrupt() {
      return { interrupted: true };
    },
    async close() {
      return {};
    },
    async closeGroup() {
      return { closed: [], errors: [] };
    },
    async openGroup() {
      return { projectId: "proj-1" };
    },
    async start(spec) {
      const n = existsSync(join(dir(), "calls.jsonl")) ? readFileSync(join(dir(), "calls.jsonl"), "utf8").split("\n").filter((l) => l.includes('"method":"start"')).length : 0;
      note("start", { title: spec?.title });
      return { threadId: `th-${n + 1}`, runtimeMode: "approval-required" };
    },
    async tail() {
      throw new Error("the watcher must never read thread text");
    },
    async session() {
      return {};
    },
    async rename() {
      return {};
    },
    async list() {
      return [];
    },
    async pids() {
      return [];
    },
  };
}
