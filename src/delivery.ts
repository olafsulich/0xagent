// Delivery to Olaf (docs/design/factory.md §7b). Every item lands in .0xagent/inbox.jsonl first, so
// nothing is lost; asks and outcomes are then pushed to the front door used most recently. A door is
// "used" when Olaf's agent calls 0xagent from it: a T3 thread that is not a run, or `--door <name>`
// naming a webhook door in the user config. Digest items are never pushed; `inbox --digest` reads them.
import { join } from "node:path";
import { stateDir } from "./config.ts";
import type { Config } from "./config.ts";
import { appendJsonl, readJson, readJsonl, writeJson } from "./fsx.ts";
import type { Runtime } from "./runtime.ts";
import { emit, newId, now } from "./store.ts";

export type Door = { kind: "t3"; threadId: string } | { kind: "webhook"; name: string; url: string } | { kind: "cli" };
export interface InboxItem { id: string; ts: string; kind: "ask" | "tell" | "digest"; text: string; taskRef?: string; askId?: string; runId?: string }

const inboxFile = (main: string): string => join(stateDir(main), "inbox.jsonl");
const deliveredFile = (main: string): string => join(stateDir(main), "delivered.json");
const doorsFile = (main: string): string => join(stateDir(main), "doors.json");

export function noteDoor(main: string, door: Door): void {
  writeJson(doorsFile(main), { last: door, at: now() });
}

export const lastDoor = (main: string): Door | null => readJson<{ last?: Door }>(doorsFile(main), {}).last ?? null;

// Which door is calling: a webhook door by name, a T3 thread that is not one of our runs, else none.
export function doorFromCall(cfg: Config, opts: { door?: string; threadId?: string; isRun: boolean }): Door | null {
  if (opts.door) {
    const d = (cfg.user.doors ?? []).find((x: any) => (typeof x === "string" ? x : x?.name) === opts.door) as any;
    if (d?.webhook) return { kind: "webhook", name: opts.door, url: d.webhook };
    if (opts.door === "cli") return { kind: "cli" };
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
    const r = await runtime.send({ runtime: "t3", threadId: door.threadId }, text, "queue");
    return { ok: r.delivered, why: r.error, name: `t3:${door.threadId}` };
  }
  if (door.kind === "webhook") {
    try {
      const res = await fetch(door.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ source: "0xagent", repo: main, ...item, text }), signal: AbortSignal.timeout(10000) });
      return { ok: res.ok, why: res.ok ? undefined : `HTTP ${res.status}`, name: door.name };
    } catch (e) {
      return { ok: false, why: (e as Error).message, name: door.name };
    }
  }
  return { ok: false, why: "the cli door reads `inbox`", name: "cli" };
}

export async function deliver(main: string, runtime: Runtime | null, item: Omit<InboxItem, "id" | "ts">): Promise<InboxItem> {
  const full: InboxItem = { id: newId("i"), ts: now(), ...item };
  appendJsonl(inboxFile(main), full);
  if (full.kind === "digest") return full;
  const door = lastDoor(main);
  if (!door) return full;
  const r = await push(main, runtime, door, full).catch((e) => ({ ok: false, why: (e as Error).message, name: door.kind }));
  if (r.ok) markDelivered(main, [full.id], r.name);
  else emit(main, { type: "delivery.failed", taskRef: full.taskRef, data: { item: full.id, door: r.name, why: r.why } });
  return full;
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
