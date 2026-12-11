// Jev, TypeSafe's decision model, in shadow mode (docs/design/factory.md §7, §7a). The rules still
// decide; Jev only records what it would have done, in .0xagent/jev.jsonl, so `0xagent jev` can show
// whether its "wake Olaf" set is a subset of what he wanted before it is ever turned on.
// API: POST https://api.typesafe.ai/v1/systemone, Bearer key; checked live on 2026-12-11.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { stateDir, userConfigDir } from "./config.ts";
import type { Config } from "./config.ts";
import { appendJsonl } from "./fsx.ts";
import { listAsks, now } from "./store.ts";
import type { Ask } from "./store.ts";
import type { Route } from "./attention.ts";

export const JEV_URL = "https://api.typesafe.ai/v1/systemone";
const CAP = 3000; // characters per document in the state: enough to judge, cheap to send

export interface JevAnswer { choice: string; confidence: number; probabilities: Record<string, number> }
export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<any>; text(): Promise<string> }>;

export interface JevRecord {
  ts: string;
  kind: "question" | "event";
  id?: string;
  taskRef?: string;
  text: string;
  rules: string; // the route the rules took
  jev?: JevAnswer;
  would?: string; // what Jev would route, after the confidence threshold
  error?: string;
}

const read = (file: string): string => { try { return readFileSync(file, "utf8").slice(0, CAP); } catch { return ""; } };

export function jevSettings(cfg: Config): { key: string | null; model: string; mode: "off" | "shadow"; threshold: number } {
  const j = cfg.user.jev ?? {};
  const keyFile = j.keyFile ?? join(userConfigDir(), "jev.key");
  const key = existsSync(keyFile) ? readFileSync(keyFile, "utf8").trim() || null : null;
  return { key, model: j.model ?? "jev-latest", mode: j.mode ?? "shadow", threshold: j.threshold ?? 0.7 };
}

export async function decide(cfg: Config, state: unknown, instructions: string, criteria: Record<string, string>, fetchImpl: Fetch = fetch as unknown as Fetch, timeoutMs = 10000): Promise<JevAnswer> {
  const s = jevSettings(cfg);
  if (!s.key) throw new Error("no Jev key");
  const r = await fetchImpl(JEV_URL, {
    method: "POST",
    headers: { authorization: `Bearer ${s.key}`, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ model: s.model, state, questions: { q: { type: "choice", instructions, criteria } } }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw new Error(`Jev ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const a = (await r.json())?.answers?.q;
  if (!a || typeof a.choice !== "string") throw new Error("Jev answered without a choice");
  return { choice: a.choice, confidence: Number(a.confidence ?? 0), probabilities: a.probabilities ?? {} };
}

// What the project has already decided: the vision, the Accepted ADRs' titles, the task, earlier answers.
function projectState(main: string, cfg: Config, taskRef?: string): Record<string, unknown> {
  const adrDir = join(main, "docs", "adr");
  const adrs = existsSync(adrDir) ? readdirSync(adrDir).filter((f) => /^\d{4}.*\.md$/.test(f)).map((f) => read(join(adrDir, f))).filter((t) => /Status:\s*Accepted|## Status\s+Accepted/i.test(t)).map((t) => t.split("\n")[0].replace(/^#\s*/, "")) : [];
  const task = taskRef && existsSync(join(main, "tasks")) ? readdirSync(join(main, "tasks")).find((f) => f.startsWith(`${taskRef.replace(/^tasks\//, "")}-`)) : undefined;
  const answered = listAsks(main, {}).filter((q) => q.status === "answered" && (!taskRef || q.taskRef === taskRef)).slice(-10).map((q) => ({ question: q.question, answer: q.answer, by: q.answeredBy }));
  return {
    focus: cfg.user.focus ? read(cfg.user.focus) : read(join(userConfigDir(), "focus.md")),
    vision: read(join(main, "VISION.md")),
    acceptedAdrs: adrs,
    task: task ? read(join(main, "tasks", task)) : "",
    earlierAnswers: answered,
  };
}

const QUESTION = "An agent building this task raised the question in `question`. Who should answer it? Judge against what the project has already decided (`vision`, `acceptedAdrs`, `task`, `earlierAnswers`) and what Olaf cares about now (`focus`).";
const QUESTION_CRITERIA = {
  answered: "The project's documents or an earlier answer already decide it; the lead can answer and cite the source.",
  reversible: "Not decided yet, but cheap to undo: the lead can take the recommended option and Olaf can overrule it later.",
  olaf: "Anything else: a product or scope call, costly or slow to undo, or unclear. Olaf decides.",
};
const EVENT = "Something happened in Olaf's software factory, described in `event`. Should it interrupt him now? He wants only what needs his decision or action; mechanics (retries, a worker finishing, a check that passed on retry) never. Use `focus` for what he cares about this week.";
const EVENT_CRITERIA = {
  now: "Olaf must decide or act, or it is about what he said he cares about now.",
  digest: "Worth one line in his daily digest; nothing for him to do.",
  log: "Mechanics; only log it.",
};

async function shadow(main: string, cfg: Config, rec: Omit<JevRecord, "ts">, state: unknown, instructions: string, criteria: Record<string, string>, fallback: string, fetchImpl?: Fetch): Promise<JevRecord | null> {
  const s = jevSettings(cfg);
  if (s.mode === "off" || !s.key) return null;
  const out: JevRecord = { ts: now(), ...rec };
  try {
    out.jev = await decide(cfg, state, instructions, criteria, fetchImpl);
    out.would = out.jev.confidence >= s.threshold ? out.jev.choice : fallback;
  } catch (e) {
    out.error = (e as Error).message;
  }
  appendJsonl(join(stateDir(main), "jev.jsonl"), out);
  return out;
}

// Shadow call for a question; the rules' route is in `ask.route`. Below the threshold Jev's answer is "olaf".
export function shadowQuestion(main: string, cfg: Config, ask: Ask, fetchImpl?: Fetch): Promise<JevRecord | null> {
  const state = { ...projectState(main, cfg, ask.taskRef), question: { text: ask.question, options: ask.options, recommended: ask.recommended ?? null, reason: ask.reason, reversible: ask.reversible } };
  return shadow(main, cfg, { kind: "question", id: ask.id, taskRef: ask.taskRef, text: ask.question, rules: ask.route }, state, QUESTION, QUESTION_CRITERIA, "olaf", fetchImpl);
}

// Shadow call for an event the rules routed. Below the threshold Jev's answer is "digest", never "now".
export function shadowEvent(main: string, cfg: Config, e: { type: string; text: string; taskRef?: string }, rules: Route, fetchImpl?: Fetch): Promise<JevRecord | null> {
  const state = { focus: projectState(main, cfg).focus, event: { type: e.type, text: e.text.slice(0, CAP), task: e.taskRef ?? null } };
  return shadow(main, cfg, { kind: "event", taskRef: e.taskRef, text: e.text.slice(0, 300), rules }, state, EVENT, EVENT_CRITERIA, "digest", fetchImpl);
}

// How Jev's shadow calls compare with the rules, and with what Olaf answered.
export function shadowReport(main: string): string {
  let recs: JevRecord[] = [];
  try { recs = readFileSync(join(stateDir(main), "jev.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { /* none yet */ }
  if (!recs.length) return "Jev has made no shadow calls in this repo yet.";
  const asks = new Map(listAsks(main, {}).map((q) => [q.id, q]));
  const lines: string[] = [];
  const events = recs.filter((r) => r.kind === "event" && r.would);
  const questions = recs.filter((r) => r.kind === "question" && r.would);
  const errors = recs.filter((r) => r.error).length;
  const wakeRules = events.filter((r) => r.rules === "now").length;
  const wakeJev = events.filter((r) => r.would === "now").length;
  const extra = events.filter((r) => r.would === "now" && r.rules !== "now");
  lines.push(`Events: ${events.length}. The rules woke Olaf ${wakeRules} times; Jev would have ${wakeJev}.${extra.length ? ` Jev would have woken him ${extra.length} times the rules did not, so it is not a subset yet.` : ""}`);
  const toOlaf = questions.filter((r) => r.would === "olaf").length;
  lines.push(`Questions: ${questions.length}. Jev would have sent ${toOlaf} to Olaf and let the lead answer ${questions.length - toOlaf}.`);
  const settled = questions.filter((r) => r.would !== "olaf" && asks.get(r.id ?? "")?.status === "answered");
  const overruled = settled.filter((r) => { const q = asks.get(r.id ?? "")!; return q.recommended && !String(q.answer ?? "").trim().toLowerCase().startsWith(q.recommended.toLowerCase()); });
  if (settled.length) lines.push(`Of the ${settled.length} Jev would have left to the lead, Olaf answered against the recommendation ${overruled.length} times${overruled.length ? `: ${overruled.map((r) => r.id).join(", ")}` : ""}.`);
  if (errors) lines.push(`Errors: ${errors}.`);
  const recent = recs.slice(-8).map((r) => `  ${r.ts.slice(0, 16)} ${r.kind.padEnd(8)} rules ${r.rules.padEnd(6)} jev ${r.error ? `error: ${r.error}` : `${r.would} (${r.jev?.choice} ${r.jev?.confidence})`}  ${r.text.slice(0, 70)}`);
  return [...lines, "", "Latest:", ...recent].join("\n");
}
