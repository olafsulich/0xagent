// The decision model (docs/design/factory.md §7, §7a): Jev (TypeSafe), OpenAI's Decisions API or
// Gemini's Decisions API answer closed questions with a choice and a confidence. Three modes:
// - off: never called;
// - shadow: called and recorded in .0xagent/decisions.jsonl; the rules decide (`0xagent decider` compares);
// - live: a confident answer (>= threshold) decides where the rules leave it open: who answers an
//   unmatched question, whether a message wakes Olaf, and the shape the lead is advised to use.
// Below the threshold, or on any error, the rules' route stands.
// APIs: Jev POST https://api.typesafe.ai/v1/systemone (checked live 2026-12-11); OpenAI POST
// /v1/decisions, model gpt-6-luna; Gemini POST /v1beta/decisions, model gemini-decision-1 (both from
// their docs, 2026-12-12, not called live yet).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { stateDir, userConfigDir } from "./config.ts";
import type { Config, DecisionMode, DecisionProvider } from "./config.ts";
import { appendJsonl, readJsonc, writeJson } from "./fsx.ts";
import { listAsks, now } from "./store.ts";
import type { Ask } from "./store.ts";
import type { Route } from "./attention.ts";

export const PROVIDERS: Record<DecisionProvider, { url: string; model: string; keyFile: string }> = {
  jev: { url: "https://api.typesafe.ai/v1/systemone", model: "jev-latest", keyFile: "jev.key" },
  openai: { url: "https://api.openai.com/v1/decisions", model: "gpt-6-luna", keyFile: "openai.key" },
  gemini: { url: "https://generativelanguage.googleapis.com/v1beta/decisions", model: "gemini-decision-1", keyFile: "gemini.key" },
};
const CAP = 3000; // characters per document in the state: enough to judge, cheap to send

export interface DecisionAnswer { choice: string; confidence: number; probabilities: Record<string, number> }
export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<any>; text(): Promise<string> }>;

export interface DecisionRecord {
  ts: string;
  kind: "question" | "event" | "shape";
  provider?: DecisionProvider;
  mode?: DecisionMode;
  id?: string;
  taskRef?: string;
  text: string;
  rules: string; // the route the rules took ("-" for shape advice, which has no rule)
  answer?: DecisionAnswer;
  would?: string; // the answer after the confidence threshold (the fallback below it)
  applied?: boolean; // live mode, and this answer changed what happened
  optOut?: string; // the model was not asked: why only a human answers this (marker, category, merge approval)
  error?: string;
}

const read = (file: string): string => { try { return readFileSync(file, "utf8").slice(0, CAP); } catch { return ""; } };

export interface DecisionSettings { provider: DecisionProvider; key: string | null; keyFile: string; model: string; mode: DecisionMode; threshold: number }

export function deciderSettings(cfg: Config): DecisionSettings {
  const j = cfg.user.decider ?? {};
  const provider: DecisionProvider = j.provider && j.provider in PROVIDERS ? j.provider : "jev";
  const p = PROVIDERS[provider];
  const keyFile = j.keyFile ?? join(userConfigDir(), p.keyFile);
  const key = existsSync(keyFile) ? readFileSync(keyFile, "utf8").trim() || null : null;
  return { provider, key, keyFile, model: j.model ?? p.model, mode: j.mode ?? "shadow", threshold: j.threshold ?? 0.7 };
}

// `0xagent decider on|shadow|off|provider <p>`: changes the user config, so it applies in every repo.
export function setDecider(cfg: Config, patch: Partial<NonNullable<Config["user"]["decider"]>>): DecisionSettings {
  const file = cfg.userFile;
  const user = readJsonc<Record<string, any>>(file, {});
  const next = { ...(user.decider ?? {}), ...patch };
  // A key file or model named for another provider does not carry over to a new provider.
  if (patch.provider && patch.provider !== (user.decider?.provider ?? "jev")) { if (!("model" in patch)) delete next.model; if (!("keyFile" in patch)) delete next.keyFile; }
  for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k];
  user.decider = next;
  writeJson(file, user);
  cfg.user.decider = next;
  return deciderSettings(cfg);
}

// One choice question to the configured provider. `state` is the evidence, sent as JSON text.
export async function decide(cfg: Config, state: unknown, instructions: string, criteria: Record<string, string>, fetchImpl: Fetch = fetch as unknown as Fetch, timeoutMs = 10000): Promise<DecisionAnswer> {
  const s = deciderSettings(cfg);
  if (!s.key) throw new Error(`no ${s.provider} key in ${s.keyFile}`);
  const url = PROVIDERS[s.provider].url;
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
  let body: unknown;
  if (s.provider === "jev") {
    headers.authorization = `Bearer ${s.key}`;
    body = { model: s.model, state, questions: { q: { type: "choice", instructions, criteria } } };
  } else if (s.provider === "openai") {
    headers.authorization = `Bearer ${s.key}`;
    body = { model: s.model, input: JSON.stringify(state), questions: [{ type: "choice", name: "q", instructions, choices: Object.entries(criteria).map(([value, description]) => ({ value, description })) }] };
  } else {
    headers["x-goog-api-key"] = s.key;
    body = { model: s.model, input: [{ type: "text", text: JSON.stringify(state) }], questions: { q: { type: "choice", instructions, criteria } } };
  }
  const r = await fetchImpl(url, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error(`${s.provider} ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const res = await r.json();
  const a = s.provider === "openai" ? (res?.answers ?? []).find((x: any) => x?.name === "q") ?? res?.answers?.[0] : res?.answers?.q;
  if (!a || a.type === "refusal") throw new Error(`${s.provider} refused the question`);
  if (typeof a.choice !== "string" || !(a.choice in criteria)) throw new Error(`${s.provider} answered without a known choice`);
  const probabilities: Record<string, number> = Array.isArray(a.probabilities) ? Object.fromEntries(a.probabilities.map((p: any) => [String(p.value), Number(p.probability)])) : a.probabilities ?? {};
  return { choice: a.choice, confidence: Number(a.confidence ?? probabilities[a.choice] ?? 0), probabilities };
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
  // One choice for the lead: splitting it into "answered" and "reversible" made Jev divide its
  // probability between two choices that do the same thing, so its confidence fell under the
  // threshold and questions went to Olaf although he got only 2-4% (ai-course, 2026-12-13).
  lead: "Already decided by the project's documents or an earlier answer, or not decided yet but small and cheap to undo: the lead can take the recommended option and Olaf can overrule it later.",
  olaf: "Anything else: a product, architecture or scope call, costly or slow to undo, or unclear. Olaf decides.",
};
const EVENT = "Something happened in Olaf's software factory, described in `event`. Should it interrupt him now? He wants only what needs his decision or action; mechanics (retries, a worker finishing, a check that passed on retry) never. Use `focus` for what he cares about this week.";
const EVENT_CRITERIA = {
  now: "Olaf must decide or act, or it is about what he said he cares about now.",
  digest: "Worth one line in his daily digest; nothing for him to do.",
  log: "Mechanics; only log it.",
};

// Size comes first: without it the model picks `team` for any small task that crosses the schema and the
// API (found on ai-course's real tasks, 2026-12-13), and one builder does those faster.
const SHAPE = "A lead is about to build the task in `task`. Which shape of agent team fits it best? First judge the size. One builder agent comfortably writes a change of up to about 1,000 lines, also across several layers (database, API, client, tests), so most tasks need one builder. Choose another shape only when the task is clearly larger than that or is a batch of separate items.";
const SHAPE_CRITERIA = {
  subagent: "The default. One coherent change that one builder can write from start to end, even when it touches several packages or layers.",
  hierarchy: "Too large for one builder, and it splits into parts with separate files whose interfaces already exist or that do not depend on each other.",
  team: "Too large for one builder, and the parts must be built at the same time against an interface that is not settled, so the builders must talk to each other.",
  swarm: "A batch of many small, independent, low-risk items of the same kind, where each can be reviewed and merged as its own pull request.",
};
// What the lead does with each shape: the commands, so the advice can be acted on.
const SHAPE_HOW: Record<string, string> = {
  subagent: "One builder, then a verifier.",
  hierarchy: "One builder per part with disjoint `--claim`s; a sub-lead (`--budget n`) for a part that is itself large.",
  team: "Builders with `--team` and disjoint `--claim`s; they settle the interface with `message`.",
  swarm: "File each item with `task create`, queue them with `swarm <refs> --max n`, then `finish` with the refs: each gets its own lead and PR.",
};

async function consult(main: string, cfg: Config, rec: Omit<DecisionRecord, "ts">, state: unknown, instructions: string, criteria: Record<string, string>, fallback: string, fetchImpl?: Fetch): Promise<DecisionRecord | null> {
  const s = deciderSettings(cfg);
  if (s.mode === "off" || !s.key) return null;
  const out: DecisionRecord = { ts: now(), provider: s.provider, mode: s.mode, ...rec };
  try {
    out.answer = await decide(cfg, state, instructions, criteria, fetchImpl);
    out.would = out.answer.confidence >= s.threshold ? out.answer.choice : fallback;
  } catch (e) {
    out.error = (e as Error).message;
  }
  return out;
}
const log = (main: string, rec: DecisionRecord): DecisionRecord => { appendJsonl(join(stateDir(main), "decisions.jsonl"), rec); return rec; };

// Does a question ask about a merge? Built to over-match, the other way round from a keyword list: any
// merge/merged/merging/mergeable is taken as an approval question UNLESS it is clearly technical. A false
// positive costs a person one question; a false negative lets the model approve a merge.
// Technical: a merge conflict, deep-merge, merge sort/strategy/driver/base, a three-way merge, a choice
// between squash and merge commit, or a technical object right after the word (merge the two helpers,
// merge state, merge the two loops) with no PR, a PR before that object. "Should I squash-merge?"
// is an approval: nothing technical follows.
const MERGE_TECH = /\b(merge[- ]conflicts?|deep[- ]?merge|three[- ]way merge|merge[- ](strateg(y|ies)|driver|key|sort|tool|base|queue|order)|merge commits?)\b/gi;
const MERGE_CHOICE = /\b(squash(?:[- ]and)?[- ]?merge|merge commit|rebase(?:[- ]and[- ]merge)?)\b[^?.!]{0,40}\b(or|vs\.?|versus)\b[^?.!]{0,40}\b(squash|merge commit|rebase)/i;
const MERGE_SQUASH = /\b(squash(?:[- ]and)?[- ]?merge|rebase(?:[- ]and[- ]merge)?)\b/gi;
const MERGE_INTO_MINE = /\bmerg(e|ing)\s+(main|master|trunk|develop)\s+into\s+(my|our|your)\s+(\w+\s+)?branch\b/gi;
const MERGE_OBJECT = /^(\W*(?:\w+\W+){0,4}?)(helpers?|modules?|functions?|files?|types?|components?|classes|tables?|schemas?|configs?|configuration|keys|objects|arrays?|dicts?|dictionaries|maps?|sets?|lists?|state|values?|utils?|handlers?|reducers?|loops?|caches|cache|tests?|docs?|sections?|duplicates?|methods?|interfaces|fields|columns|migrations?|dependencies|options|claims|workers?|steps|results|if[- ]branch(?:es)?|else[- ]branch(?:es)?)\b/i;
const MERGE_TARGET = /^[^?.!]{0,50}?\b(to|into|onto)\s+(the\s+)?(main|master|trunk|develop|production|prod|release|default|base|[\w./-]+\s+branch)\b/i;
const PR_WORDS = /\b(prs?|pull[ -]?requests?)\b/i;
export function mergeApproval(question: string): boolean {
  let q = question.replace(MERGE_INTO_MINE, " ");
  if (MERGE_CHOICE.test(q)) q = q.replace(MERGE_SQUASH, " ");
  q = q.replace(MERGE_TECH, " ");
  for (const m of q.matchAll(/\bmerg(?:e|es|ed|ing|eable)\b/gi)) {
    const after = q.slice(m.index! + m[0].length);
    if (MERGE_TARGET.test(after)) return true; // merge ... into main, whatever is merged
    const obj = MERGE_OBJECT.exec(after);
    if (obj && !PR_WORDS.test(obj[1])) continue; // merging helpers, state, loops...
    return true;
  }
  // "Can this PR land on main?" and "Can I land this?": the same question without the word.
  return /\b(prs?|pull[ -]?requests?)\b[^?.!]{0,30}\b(land|lands|landed|ship|ships|shipped)\b/i.test(q) || /\b(land|ship)\b[^?.!]{0,20}\b(on|to|into)\s+(the\s+)?(main|master|trunk|production|prod)\b/i.test(q) || /\b(land|ship)\s+(this|it|that|the\s+(prs?|pull[ -]?requests?|changes?|branch|fix))\b/i.test(q) || /\bapprove\b[^?.!]{0,20}\b(prs?|pull[ -]?requests?)\b/i.test(q);
}

// Why the decision model must not answer this ask, or null. Only a human answers: an ask the asker
// marked `--human`, one in a category the repo lists in `humanCategories`, and every merge approval
// (category "merge", or a question that asks to merge a PR). Over-matching is safe: it only sends the ask to a person.
export function humanOptOut(cfg: Config, a: { human?: boolean; category?: string; question: string }): string | null {
  if (a.human) return "marked human-only (--human)";
  const category = a.category?.trim().toLowerCase();
  if (category === "merge") return "merge approval (category merge)";
  if (category && cfg.project.humanCategories.some((c) => c.toLowerCase() === category)) return `human-only category ${category}`;
  if (mergeApproval(a.question)) return "merge approval (the question asks for a merge)";
  return null;
}

// A question the agent raised. `open` means no rule settled it (the rules' last line sends it to Olaf).
// Live: a confident "lead" settles it with the recommended option, so `decided`
// is that option; otherwise the rules' route stands. Below the threshold the answer is "olaf".
export async function consultQuestion(main: string, cfg: Config, ask: Ask, open: boolean, fetchImpl?: Fetch): Promise<{ decided?: string; rec: DecisionRecord | null }> {
  // A human-only ask goes to the human door as the rules route it: the model is not called, and the
  // record says so. With the decision model off there is no record to keep (the ask holds its optOut).
  const optOut = ask.optOut ?? humanOptOut(cfg, ask);
  if (optOut) {
    const s = deciderSettings(cfg);
    if (s.mode === "off") return { rec: null };
    return { rec: log(main, { ts: now(), kind: "question", provider: s.provider, mode: s.mode, id: ask.id, taskRef: ask.taskRef, text: ask.question, rules: ask.route, would: "olaf", applied: false, optOut }) };
  }
  const state = { ...projectState(main, cfg, ask.taskRef), question: { text: ask.question, options: ask.options, recommended: ask.recommended ?? null, reason: ask.reason, reversible: ask.reversible } };
  const rec = await consult(main, cfg, { kind: "question", id: ask.id, taskRef: ask.taskRef, text: ask.question, rules: ask.route }, state, QUESTION, QUESTION_CRITERIA, "olaf", fetchImpl);
  if (!rec) return { rec };
  const decided = rec.mode === "live" && open && ask.recommended && rec.would === "lead" ? ask.recommended : undefined;
  rec.applied = Boolean(decided);
  return { decided, rec: log(main, rec) };
}
export const shadowQuestion = (main: string, cfg: Config, ask: Ask, fetchImpl?: Fetch): Promise<DecisionRecord | null> => consultQuestion(main, cfg, ask, false, fetchImpl).then((r) => r.rec);

// A message on its way to Olaf. Returns the route to use: in live mode a confident answer (log counts
// as digest: nothing is hidden from him), otherwise the rules' route.
export async function consultEvent(main: string, cfg: Config, e: { type: string; text: string; taskRef?: string }, rules: Route, fetchImpl?: Fetch): Promise<Route> {
  const state = { focus: projectState(main, cfg).focus, event: { type: e.type, text: e.text.slice(0, CAP), task: e.taskRef ?? null } };
  const rec = await consult(main, cfg, { kind: "event", taskRef: e.taskRef, text: e.text.slice(0, 300), rules }, state, EVENT, EVENT_CRITERIA, rules, fetchImpl);
  if (!rec) return rules;
  const live: Route | undefined = rec.mode === "live" && rec.would ? (rec.would === "now" ? "now" : rec.would === "log" && rules === "log" ? "log" : "digest") : undefined;
  rec.applied = Boolean(live && live !== rules);
  log(main, rec);
  return live ?? rules;
}
export const shadowEvent = (main: string, cfg: Config, e: { type: string; text: string; taskRef?: string }, rules: Route, fetchImpl?: Fetch): Promise<Route> => consultEvent(main, cfg, e, rules, fetchImpl);

// Advice for the lead on the shape (§3.3). The lead still chooses; live mode puts the advice in its handoff.
export async function adviseShape(main: string, cfg: Config, taskRef: string, taskText: string, fetchImpl?: Fetch): Promise<string | null> {
  const state = { focus: projectState(main, cfg).focus, task: taskText.slice(0, CAP * 2) };
  const rec = await consult(main, cfg, { kind: "shape", taskRef, text: taskText.split("\n")[0].slice(0, 120), rules: "-" }, state, SHAPE, SHAPE_CRITERIA, "-", fetchImpl);
  if (!rec) return null;
  const advise = rec.mode === "live" && rec.would && rec.would !== "-";
  rec.applied = Boolean(advise);
  log(main, rec);
  return advise ? `${rec.would} (${rec.provider}, confidence ${rec.answer!.confidence.toFixed(2)}): ${SHAPE_CRITERIA[rec.would as keyof typeof SHAPE_CRITERIA]} How: ${rec.would === "subagent" && cfg.project.verify === "ci-and-review" ? "One builder; a verifier only for the checks CI and the review cannot see." : SHAPE_HOW[rec.would!]}` : null;
}

// How the model's shadow calls compare with the rules, and with what Olaf answered.
export function shadowReport(main: string): string {
  let recs: DecisionRecord[] = [];
  try { recs = readFileSync(join(stateDir(main), "decisions.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { /* none yet */ }
  if (!recs.length) return "The decision model has made no calls in this repo yet.";
  const asks = new Map(listAsks(main, {}).map((q) => [q.id, q]));
  const lines: string[] = [];
  const events = recs.filter((r) => r.kind === "event" && r.would);
  const questions = recs.filter((r) => r.kind === "question" && r.would && !r.optOut);
  const optedOut = recs.filter((r) => r.kind === "question" && r.optOut).length;
  const errors = recs.filter((r) => r.error).length;
  const wakeRules = events.filter((r) => r.rules === "now").length;
  const wakeModel = events.filter((r) => r.would === "now").length;
  const extra = events.filter((r) => r.would === "now" && r.rules !== "now");
  lines.push(`Events: ${events.length}. The rules woke Olaf ${wakeRules} times; the model would have ${wakeModel}.${extra.length ? ` The model would have woken him ${extra.length} times the rules did not, so it is not a subset yet.` : ""}`);
  const toOlaf = questions.filter((r) => r.would === "olaf").length;
  lines.push(`Questions: ${questions.length}. The model would have sent ${toOlaf} to Olaf and let the lead answer ${questions.length - toOlaf}.`);
  // Older records say "answered" or "reversible" where new ones say "lead"; all mean the lead.
  const settled = questions.filter((r) => r.would !== "olaf" && asks.get(r.id ?? "")?.status === "answered");
  const overruled = settled.filter((r) => { const q = asks.get(r.id ?? "")!; return q.recommended && !String(q.answer ?? "").trim().toLowerCase().startsWith(q.recommended.toLowerCase()); });
  if (settled.length) lines.push(`Of the ${settled.length} the model would have left to the lead, Olaf answered against the recommendation ${overruled.length} times${overruled.length ? `: ${overruled.map((r) => r.id).join(", ")}` : ""}.`);
  if (optedOut) lines.push(`Human-only: ${optedOut} asks went to Olaf without the model being asked.`);
  const shapes = recs.filter((r) => r.kind === "shape" && r.would && r.would !== "-");
  if (shapes.length) lines.push(`Shape advice: ${shapes.length} (${[...new Set(shapes.map((r) => r.would))].map((w) => `${w} ${shapes.filter((r) => r.would === w).length}`).join(", ")}).`);
  const applied = recs.filter((r) => r.applied).length;
  if (applied) lines.push(`Live: ${applied} answers changed what happened.`);
  if (errors) lines.push(`Errors: ${errors}.`);
  const recent = recs.slice(-8).map((r) => `  ${r.ts.slice(0, 16)} ${r.kind.padEnd(8)} rules ${r.rules.padEnd(6)} ${r.provider ?? "jev"}${r.applied ? "*" : ""} ${r.error ? `error: ${r.error}` : `${r.would} (${r.answer?.choice} ${r.answer?.confidence})`}  ${r.text.slice(0, 70)}`);
  return [...lines, "", "Latest:", ...recent].join("\n");
}
