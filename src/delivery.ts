// Delivery to Olaf (docs/design/factory.md §7b). Every item lands in .0xagent/inbox.jsonl first, so
// nothing is lost; asks and outcomes are then pushed to the front door used most recently. A door is
// "used" when Olaf's agent calls 0xagent from it: a T3 thread that is not a run, or `--door <name>`
// naming a webhook door. A webhook door is a `doors` entry in the user config, or a Grok Bot wake file
// `~/.config/<name>-finish-wake.env` (WEBHOOK_URL, WEBHOOK_KEY), read at send time so no secret is
// copied into state. The door that starts a task keeps that task's asks and outcomes, so two bots on
// one repo each hear about their own tasks. Digest items are never pushed; `inbox --digest` reads them.
import { routeEvent } from "./attention.ts";
import { consultEvent } from "./decider.ts";
import { loadConfig } from "./config.ts";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { stateDir } from "./config.ts";
import type { Config } from "./config.ts";
import { appendJsonl, readJson, readJsonl, writeJson } from "./fsx.ts";
import { createT3Runtime } from "./runtime.ts";
import type { Runtime } from "./runtime.ts";
import { emit, newId, now } from "./store.ts";

export type Door = { kind: "t3"; threadId: string } | { kind: "webhook"; name: string; url?: string; envFile?: string } | { kind: "cli" };
export interface InboxItem { id: string; ts: string; kind: "ask" | "tell" | "digest"; text: string; taskRef?: string; askId?: string; pageId?: string; runId?: string }

const inboxFile = (main: string): string => join(stateDir(main), "inbox.jsonl");
const deliveredFile = (main: string): string => join(stateDir(main), "delivered.json");
const doorsFile = (main: string): string => join(stateDir(main), "doors.json");

interface Doors { last?: Door; at?: string; tasks?: Record<string, Door> }

// The door used last; with a task ref, also the door that owns that task.
export function noteDoor(main: string, door: Door, taskRef?: string): void {
  const d = readJson<Doors>(doorsFile(main), {});
  const tasks = { ...(d.tasks ?? {}) };
  if (taskRef) tasks[taskRef] = door;
  writeJson(doorsFile(main), { last: door, at: now(), tasks });
}

export const lastDoor = (main: string): Door | null => readJson<Doors>(doorsFile(main), {}).last ?? null;
export const doorFor = (main: string, taskRef?: string): Door | null => {
  const d = readJson<Doors>(doorsFile(main), {});
  return (taskRef && d.tasks?.[taskRef]) || d.last || null;
};

export const wakeFile = (name: string, home = homedir()): string => join(home, ".config", `${name}-finish-wake.env`);

// KEY=value lines; `export` and quotes allowed, comments skipped.
export function readEnvFile(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const m = line.match(/^\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, "$2");
  }
  return out;
}

// Which door is calling: a webhook door by name, a T3 thread that is not one of our runs, else none.
export function doorFromCall(cfg: Config, opts: { door?: string; threadId?: string; isRun: boolean; home?: string }): Door | null {
  if (opts.door) {
    const d = (cfg.user.doors ?? []).find((x: any) => (typeof x === "string" ? x : x?.name) === opts.door) as any;
    if (d?.webhook || d?.envFile) return { kind: "webhook", name: opts.door, url: d.webhook, envFile: d.envFile };
    if (opts.door === "cli") return { kind: "cli" };
    if (!/^[a-z0-9-]+$/.test(opts.door)) return null;
    const f = wakeFile(opts.door, opts.home);
    if (existsSync(f)) return { kind: "webhook", name: opts.door, envFile: f };
    return null; // only a label (e.g. `answer --door t3`); `task start` refuses an unknown door
  }
  if (opts.threadId && !opts.isRun) return { kind: "t3", threadId: opts.threadId };
  return null;
}

export function inbox(main: string, opts: { undelivered?: boolean; kind?: InboxItem["kind"] } = {}): (InboxItem & { delivered?: { door: string; at: string } })[] {
  const done = readJson<Record<string, { door: string; at: string }>>(deliveredFile(main), {});
  return readJsonl<InboxItem>(inboxFile(main))
    .map((i) => ({ ...i, delivered: done[i.id] }))
    .filter((i) => (!opts.kind || i.kind === opts.kind) && (!opts.undelivered || (!i.delivered && i.kind !== "digest")));
}

export function markDelivered(main: string, ids: string[], door: string): void {
  const done = readJson<Record<string, { door: string; at: string }>>(deliveredFile(main), {});
  for (const id of ids) done[id] = { door, at: now() };
  writeJson(deliveredFile(main), done);
}

async function push(main: string, runtime: Runtime | null, door: Door, item: InboxItem): Promise<{ ok: boolean; why?: string; name: string }> {
  const text = `[0xagent] ${item.text}`;
  if (door.kind === "t3") {
    if (!runtime) return { ok: false, why: "no runtime", name: "t3" };
    // The front door is independent of the Workers' runtime (§4): a T3 door is reached through T3.
    const t3 = runtime.name === "t3" ? runtime : createT3Runtime();
    const r = await t3.send({ runtime: "t3", threadId: door.threadId }, text, "queue");
    return { ok: r.delivered, why: r.error, name: `t3:${door.threadId}` };
  }
  if (door.kind === "webhook") {
    try {
      const env = door.envFile ? readEnvFile(door.envFile) : {};
      const url = env.WEBHOOK_URL ?? door.url;
      if (!url) return { ok: false, why: `no WEBHOOK_URL in ${door.envFile}`, name: door.name };
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (env.WEBHOOK_KEY) { headers.authorization = `Bearer ${env.WEBHOOK_KEY}`; headers["x-automation-key"] = env.WEBHOOK_KEY; }
      const res = await fetch(url, { method: "POST", headers, body: JSON.stringify({ source: "0xagent", repo: main, ...item, text }), signal: AbortSignal.timeout(10000) });
      return { ok: res.ok, why: res.ok ? undefined : `HTTP ${res.status}`, name: door.name };
    } catch (e) {
      return { ok: false, why: (e as Error).message, name: door.name };
    }
  }
  return { ok: false, why: "the cli door reads `inbox`", name: "cli" };
}

// `ruled`: the rules settled the route (§7), so the decision model is not asked.
export async function deliver(main: string, runtime: Runtime | null, item: Omit<InboxItem, "id" | "ts">, opts: { ruled?: boolean } = {}): Promise<InboxItem> {
  const full: InboxItem = { id: newId("i"), ts: now(), ...item };
  // The decision model: shadow mode records what it would do; live mode decides now or digest. Asks and
  // pages (decisions, proof, links) always reach Olaf as the rules say.
  if (full.kind !== "ask" && !opts.ruled) {
    const rules = full.kind === "tell" ? "now" : "digest";
    const route = await consultEvent(main, loadConfig(main), { type: full.kind, text: full.text, taskRef: full.taskRef }, rules).catch(() => rules);
    if (!full.pageId && route !== rules) full.kind = route === "now" ? "tell" : "digest";
  }
  appendJsonl(inboxFile(main), full);
  if (full.kind === "digest") return full;
  const door = doorFor(main, full.taskRef);
  if (!door) return full;
  const r = await push(main, runtime, door, full).catch((e) => ({ ok: false, why: (e as Error).message, name: door.kind }));
  if (r.ok) markDelivered(main, [full.id], r.name);
  else emit(main, { type: "delivery.failed", taskRef: full.taskRef, data: { item: full.id, door: r.name, why: r.why } });
  return full;
}

// Something is stuck and nothing else will report it: a forge that keeps failing, a wait for input. The
// caller sends it once per incident.
export async function stall(main: string, runtime: Runtime | null, item: { text: string; taskRef?: string; runId?: string }, data: Record<string, unknown>): Promise<void> {
  emit(main, { type: "stall", runId: item.runId, taskRef: item.taskRef, data });
  const { route } = routeEvent("stall", data);
  if (route !== "log") await deliver(main, runtime, { kind: route === "now" ? "tell" : "digest", ...item }, { ruled: true });
}

// A missing, expired or nearly expired sign-in makes Workers stop at permission prompts: told once per
// condition (the warning names the expiry), and again if it comes back after a good sign-in.
export async function warnCredential(main: string, runtime: Runtime): Promise<void> {
  const c = await runtime.credential?.();
  if (!c) return;
  const file = join(stateDir(main), "credential-warned.json");
  const told = readJson<{ warning?: string }>(file, {}).warning ?? null;
  if (c.warning === told) return;
  writeJson(file, c.warning ? { warning: c.warning } : {}); // before sending: never twice
  if (!c.warning) return;
  emit(main, { type: "credential.warning", data: { ...c } });
  await deliver(main, runtime, { kind: "tell", text: `T3 sign-in: ${c.warning}` }, { ruled: true });
}

// The text of an ask as Olaf reads it: the question, numbered options, the recommendation, and how to answer.
export function askText(a: { id: string; taskRef?: string; question: string; options: { key: string; label: string }[]; recommended?: string; reason: string; reversible: boolean }, cmd = "0xagent"): string {
  return [
    `Decision needed${a.taskRef ? ` on ${a.taskRef}` : ""} (${a.id}): ${a.question}`,
    ...a.options.map((o) => `  ${o.key}) ${o.label}${o.key === a.recommended ? "  (recommended)" : ""}`),
    a.reason ? `Why it matters: ${a.reason}` : "",
    a.reversible ? "" : "This one is hard to undo.",
    `Answer: \`${cmd} answer ${a.id} <option or text>\``,
  ].filter(Boolean).join("\n");
}
