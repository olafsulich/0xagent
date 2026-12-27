// Local runtime state under .0xagent/: runs, the event log and asks. Tasks are never stored here
// (docs/design/factory.md §4a): deleting .0xagent/ loses run history, never a task or a decision.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stateDir } from "./config.ts";
import type { ModelClass, Runtime, Tier } from "./config.ts";
import { appendJsonl, readJson, readJsonl, withLock, writeJson } from "./fsx.ts";
import type { Layer } from "./templates.ts";
import type { InputKind } from "./runtime.ts";

export const now = (): string => new Date().toISOString();

export function newId(prefix: string): string {
  const d = new Date();
  const stamp = d.toISOString().replace(/[-:TZ.]/g, "").slice(0, 17);
  return `${prefix}${stamp}${Math.random().toString(36).slice(2, 6)}`;
}

// ---- version stamp (§3.6) ----

const TOOL_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export function toolVersion(): string {
  const pkg = readJson<{ version?: string }>(join(TOOL_ROOT, "package.json"), {});
  let sha = "";
  try { sha = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: TOOL_ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch {}
  return [pkg.version ?? "0", sha].filter(Boolean).join("+");
}

export interface Starter { kind: "door" | "run" | "schedule" | "event" | "cli"; name: string }

export interface Stamp { layers: { name: string; sha: string }[]; runtime: Runtime; provider: string; model: string; modelSource: string; tool: string; startedBy: Starter }

export function stamp(layers: Layer[], m: { runtime: Runtime; provider: string; model: string; source: string }, startedBy: Starter): Stamp {
  return { layers: layers.map((l) => ({ name: l.name, sha: l.sha })), runtime: m.runtime, provider: m.provider, model: m.model, modelSource: m.source, tool: toolVersion(), startedBy };
}

// ---- events ----

export interface Event { ts: string; type: string; runId?: string; taskRef?: string; data?: Record<string, unknown> }

export const eventsFile = (repo: string): string => join(stateDir(repo), "events.jsonl");

export function emit(repo: string, e: Omit<Event, "ts">): Event {
  const ev = { ts: now(), ...e };
  appendJsonl(eventsFile(repo), ev);
  return ev;
}

export const readEvents = (repo: string): Event[] => readJsonl<Event>(eventsFile(repo));

// ---- runs ----

export type RunState = "queued" | "starting" | "working" | "needs-input" | "done" | "failed" | "stopped";
export const TERMINAL: RunState[] = ["done", "failed", "stopped"];

export interface Run {
  id: string;
  template: string;
  role: string;
  modelClass: ModelClass;
  taskRef?: string;
  parentId?: string;
  depth: number;
  state: RunState;
  stamp: Stamp;
  tier?: Tier;
  claims: string[];
  budget?: number; // a sub-lead: how many Workers it may start
  team?: boolean; // a Team member: may message its peers in the task (§3.3)
  workspace?: string; // workspace key (one per task)
  handle?: { runtime: string; threadId: string; projectId?: string; link?: string | null; runtimeMode?: string };
  inputWait?: { since: string; told?: string; kind?: InputKind }; // while needs-input: since when, on what, and when Olaf heard of it
  result?: string;
  verdict?: "pass" | "fail"; // a verifier's or reviewer's call
  resting?: string; // a Team member that ended its turn to wait for a peer; a message or the peer's end wakes it
  // A turn ended and the run is not judged yet: its session awaits a background command (or could not be
  // read). The watcher looks again each tick. idle: since when nothing is awaited but no turn has started.
  held?: { since: string; idle?: string; told?: string; below?: boolean }; // below: held because work below the run goes on
  // The run said it waits on Olaf or his front door (`0xagent wait`): a push turn, a go-ahead. Its turns
  // may end without finish until Olaf's next words (steer, answer) reach it.
  waiting?: { on: string; since: string; told?: string };
  cpuWait?: string; // since when the start waits for CPU pressure to drop (the event is told once per wait)
  nudged?: boolean; // reminded once to run `finish` after ending a turn without it
  swept?: string; // when its resources were freed and its session archived
  resumes?: number; // how many times its lead sent it back for a fix in the same session
  created: string;
  updated: string;
}

export const runsDir = (repo: string): string => join(stateDir(repo), "runs");
export const runFile = (repo: string, id: string): string => join(runsDir(repo), id, "run.json");

export function saveRun(repo: string, run: Run): Run {
  run.updated = now();
  writeJson(runFile(repo, run.id), run);
  return run;
}

export function getRun(repo: string, id: string): Run {
  const r = readJson<Run | null>(runFile(repo, id), null);
  if (!r) throw new Error(`no run ${id}`);
  return r;
}

export function listRuns(repo: string): Run[] {
  const dir = runsDir(repo);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((id) => existsSync(runFile(repo, id))).map((id) => getRun(repo, id)).sort((a, b) => a.created.localeCompare(b.created));
}

const withRunLock = <T>(repo: string, id: string, fn: () => T): T => withLock(join(runsDir(repo), id, ".lock"), fn);

// `from`: change the state only if the run is still in that one, so an end written meanwhile stands.
export function setRunState(repo: string, id: string, state: RunState, extra: Partial<Run> = {}, from?: RunState): Run {
  return withRunLock(repo, id, () => {
    const prev = getRun(repo, id);
    if (from && prev.state !== from) return prev;
    // `updated` moves on every save, so the start of a wait is stamped on its own and kept until it ends.
    const inputWait = state === "needs-input" ? prev.inputWait ?? { since: now() } : undefined;
    const run = { ...prev, ...extra, state, inputWait };
    saveRun(repo, run);
    emit(repo, { type: `run.${state}`, runId: id, taskRef: run.taskRef });
    return run;
  });
}

// Changes fields of a live run as it is on disk now; an end written meanwhile stands.
export function patchRun(repo: string, id: string, patch: (run: Run) => Partial<Run>): Run {
  return withRunLock(repo, id, () => {
    const run = getRun(repo, id);
    return TERMINAL.includes(run.state) ? run : saveRun(repo, { ...run, ...patch(run) });
  });
}

// Stamps a wait on the run as it is on disk now; a listed copy may be stale. Null when it no longer waits.
export function stampWait(repo: string, id: string, stamp: { told?: string; kind?: InputKind } = {}): Run | null {
  return withRunLock(repo, id, () => {
    const run = getRun(repo, id);
    // A run file from before the stamp: `updated` is the latest the wait can have begun.
    return run.state === "needs-input" ? saveRun(repo, { ...run, inputWait: { since: run.updated, ...run.inputWait, ...stamp } }) : null;
  });
}

// ---- asks ----

export interface AskOption { key: string; label: string }

export interface Ask {
  id: string;
  taskRef?: string;
  runId?: string;
  question: string;
  options: AskOption[];
  recommended?: string;
  reason: string;
  reversible: boolean;
  category?: string; // what the asker says the question is about (`ask --category`); a repo may list some as human-only
  human?: boolean; // `ask --human`: only a human answers; the decision model is never asked
  optOut?: string; // why the decision model was kept out (marker, category or merge approval); set when it was
  route: "now" | "digest" | "log";
  routeWhy: string;
  actions?: Record<string, { createTask?: { title: string; body: string } }>; // what an option does once chosen
  status: "open" | "answered";
  answer?: string;
  answeredBy?: string;
  answeredAt?: string;
  created: string;
}

export const asksDir = (repo: string): string => join(stateDir(repo), "asks");
const askFile = (repo: string, id: string): string => join(asksDir(repo), `${id}.json`);

export function saveAsk(repo: string, ask: Ask): Ask {
  writeJson(askFile(repo, ask.id), ask);
  return ask;
}

export function getAsk(repo: string, id: string): Ask {
  const a = readJson<Ask | null>(askFile(repo, id), null);
  if (!a) throw new Error(`no ask ${id}`);
  return a;
}

export function listAsks(repo: string, filter: { status?: Ask["status"]; taskRef?: string } = {}): Ask[] {
  const dir = asksDir(repo);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as Ask)
    .filter((a) => (!filter.status || a.status === filter.status) && (!filter.taskRef || a.taskRef === filter.taskRef))
    .sort((a, b) => a.created.localeCompare(b.created));
}

// The first answer wins, from any door; a second one is refused with who answered and when.
export function answerAsk(repo: string, id: string, answer: string, door: string): Ask {
  return withLock(join(asksDir(repo), `.${id}.lock`), () => {
    const a = getAsk(repo, id);
    if (a.status === "answered") throw new Error(`ask ${id} was already answered by ${a.answeredBy} at ${a.answeredAt}: ${a.answer}`);
    const done: Ask = { ...a, status: "answered", answer, answeredBy: door, answeredAt: now() };
    saveAsk(repo, done);
    emit(repo, { type: "ask.answered", runId: a.runId, taskRef: a.taskRef, data: { askId: id, door } });
    return done;
  });
}
