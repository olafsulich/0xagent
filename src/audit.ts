// Self-improvement (docs/design/factory.md §10 phase 4). `0xagent audit` reports where the week's time
// and rounds went (S04E03 figure 12), from the runs and events 0xagent already keeps. Review findings
// that repeat across tasks are proposed as house rules or checks; nothing changes without Olaf's yes
// (S04E05 "two keys"): his answer files a task, and that task goes through the normal reviewed pipeline.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { stateDir } from "./config.ts";
import { readJson, writeAtomic, writeJson } from "./fsx.ts";
import { listAsks, listRuns, newId, now, readEvents, saveAsk, TERMINAL } from "./store.ts";
import type { Ask, Event, Run } from "./store.ts";

const DAY = 24 * 3600 * 1000;
const mins = (ms: number): string => (ms >= 3600000 ? `${(ms / 3600000).toFixed(1)} h` : `${Math.round(ms / 60000)} min`);
const t = (s: string): number => Date.parse(s);

export interface TaskAudit {
  taskRef: string;
  wall: number; // first run created → task closed (or now)
  closed: string | null; // done / failed / open
  runs: Record<string, number>; // per role
  verifierRounds: number;
  reviewRounds: number;
  ciRed: number;
  nudged: number;
  failedRuns: number;
  respawned: number; // builders started after the first verifier or reviewer: fix rounds in a fresh session
  resumed: number; // fix rounds a builder took in its own session instead of a fresh one
  asks: number;
  waitingOnOlaf: number; // ms between an ask and its answer
  merge: "auto" | "olaf" | null;
  models: string[];
}

export function auditTasks(main: string, sinceMs: number): TaskAudit[] {
  const since = Date.now() - sinceMs;
  const events = readEvents(main).filter((e) => t(e.ts) >= since);
  const runs = listRuns(main).filter((r) => t(r.created) >= since && r.taskRef);
  const asks = listAsks(main, {});
  const byTask = new Map<string, Run[]>();
  for (const r of runs) byTask.set(r.taskRef!, [...(byTask.get(r.taskRef!) ?? []), r]);
  const evOf = (ref: string): Event[] => events.filter((e) => e.taskRef === ref);
  return [...byTask].map(([ref, rs]) => {
    const ev = evOf(ref);
    const close = ev.find((e) => e.type === "task.done" || e.type === "task.failed");
    const start = Math.min(...rs.map((r) => t(r.created)));
    const roles: Record<string, number> = {};
    for (const r of rs) roles[r.role] = (roles[r.role] ?? 0) + 1;
    const taskAsks = asks.filter((q) => q.taskRef === ref && t(q.created) >= since);
    return {
      taskRef: ref,
      wall: (close ? t(close.ts) : Date.now()) - start,
      closed: close ? (close.type === "task.done" ? "done" : "failed") : rs.some((r) => !TERMINAL.includes(r.state)) ? "open" : "ended",
      runs: roles,
      verifierRounds: rs.filter((r) => r.role === "verifier").length,
      reviewRounds: rs.filter((r) => r.role === "reviewer").length,
      ciRed: ev.filter((e) => e.type === "pr.ci").length,
      nudged: ev.filter((e) => e.type === "run.nudged").length,
      failedRuns: rs.filter((r) => r.state === "failed").length,
      respawned: (() => { const first = rs.filter((r) => r.role === "verifier" || r.role === "reviewer").map((r) => r.created).sort()[0]; return first ? rs.filter((r) => r.role === "builder" && r.created > first).length : 0; })(),
      resumed: rs.reduce((n, r) => n + (r.resumes ?? 0), 0),
      asks: taskAsks.length,
      waitingOnOlaf: taskAsks.filter((q) => q.answeredAt && q.route === "now").reduce((n, q) => n + (t(q.answeredAt!) - t(q.created)), 0),
      merge: ev.some((e) => e.type === "merge.auto") ? "auto" : close?.type === "task.done" && ev.some((e) => e.type === "pr.opened") ? "olaf" : null,
      models: [...new Set(rs.map((r) => `${r.role}:${r.stamp.model}`))],
    };
  }).sort((a, b) => b.wall - a.wall);
}

// ---- repeated review findings ----

export interface Finding { taskRef: string; runId: string; text: string; blocking: boolean }

const STOP = new Set(["that", "this", "with", "from", "have", "there", "which", "when", "will", "would", "should", "does", "into", "than", "then", "they", "them", "their", "file", "line", "blocking", "finding", "non-blocking"]);
export const keywords = (s: string): Set<string> => new Set(s.toLowerCase().replace(/`[^`]*`|\S+\.(ts|tsx|js|md|json|sql)(:\d+)?|\b[0-9a-f]{7,40}\b/g, " ").match(/[a-z][a-z-]{3,}/g)?.filter((w) => !STOP.has(w)) ?? []);
const jaccard = (a: Set<string>, b: Set<string>): number => { const i = [...a].filter((x) => b.has(x)).length; return i / (a.size + b.size - i || 1); };

// A finding is a bullet or numbered line of a reviewer's result; "blocking" unless it says it is not.
export function findingsOf(text: string): { text: string; blocking: boolean }[] {
  return text.split("\n").map((l) => l.trim()).filter((l) => /^([-*]|\d+[.)])\s+\S/.test(l) && l.length > 20)
    .map((l) => ({ text: l.replace(/^([-*]|\d+[.)])\s+/, ""), blocking: !/non-blocking|not blocking|\bnit\b|minor/i.test(l) }));
}

export function reviewFindings(main: string, sinceMs: number): Finding[] {
  const since = Date.now() - sinceMs;
  return listRuns(main).filter((r) => r.role === "reviewer" && r.verdict && t(r.updated) >= since && r.result).flatMap((r) => {
    let text = "";
    try { text = readFileSync(r.result!, "utf8"); } catch { return []; }
    return findingsOf(text).map((f) => ({ ...f, taskRef: r.taskRef ?? "?", runId: r.id }));
  });
}

// Findings that come back in at least `minTasks` different tasks: candidates for a house rule or check.
export function repeated(findings: Finding[], minTasks = 2, similarity = 0.4): Finding[][] {
  const groups: Finding[][] = [];
  for (const f of findings) {
    const k = keywords(f.text);
    const g = groups.find((g) => jaccard(keywords(g[0].text), k) >= similarity);
    if (g) g.push(f); else groups.push([f]);
  }
  return groups.filter((g) => new Set(g.map((f) => f.taskRef)).size >= minTasks);
}

export function renderAudit(main: string, sinceMs: number): string {
  const tasks = auditTasks(main, sinceMs);
  const days = Math.round(sinceMs / DAY);
  const out = [`# 0xagent audit: last ${days} days`, ""];
  if (!tasks.length) return [...out, "No task ran in this period."].join("\n");
  const done = tasks.filter((x) => x.closed === "done");
  const sum = (f: (x: TaskAudit) => number): number => tasks.reduce((n, x) => n + f(x), 0);
  out.push(`${tasks.length} tasks: ${done.length} done, ${tasks.filter((x) => x.closed === "failed").length} failed, ${tasks.filter((x) => x.closed === "open").length} still open. Merged by 0xagent: ${tasks.filter((x) => x.merge === "auto").length}; by Olaf: ${tasks.filter((x) => x.merge === "olaf").length}.`);
  out.push(`Rounds: ${sum((x) => x.verifierRounds)} verifier, ${sum((x) => x.reviewRounds)} review, ${sum((x) => x.ciRed)} red CI, ${sum((x) => x.nudged)} nudges, ${sum((x) => x.failedRuns)} failed runs. Asks: ${sum((x) => x.asks)}, waiting on Olaf ${mins(sum((x) => x.waitingOnOlaf))} in total.`);
  const built = tasks.filter((x) => x.runs.builder);
  if (built.length) out.push(`Builders: ${sum((x) => x.runs.builder ?? 0)} sessions for ${built.length} tasks (${(sum((x) => x.runs.builder ?? 0) / built.length).toFixed(1)} per task); fix rounds in a fresh builder: ${sum((x) => x.respawned)}, resumed in the same session: ${sum((x) => x.resumed)}.`);
  out.push("", "| Task | Wall | Result | Runs | Verify | Review | Red CI | Nudges | Asks (wait) | Merge |", "|---|---|---|---|---|---|---|---|---|---|");
  for (const x of tasks) out.push(`| ${x.taskRef} | ${mins(x.wall)} | ${x.closed} | ${Object.entries(x.runs).map(([k, v]) => `${v} ${k}`).join(", ")} | ${x.verifierRounds} | ${x.reviewRounds} | ${x.ciRed} | ${x.nudged} | ${x.asks}${x.waitingOnOlaf ? ` (${mins(x.waitingOnOlaf)})` : ""} | ${x.merge ?? "-"} |`);
  const slow = tasks.filter((x) => x.verifierRounds + x.reviewRounds + x.ciRed >= 4);
  if (slow.length) out.push("", `Where rounds piled up: ${slow.map((x) => `${x.taskRef} (${x.verifierRounds} verify, ${x.reviewRounds} review, ${x.ciRed} red CI)`).join("; ")}.`);
  const rep = repeated(reviewFindings(main, sinceMs));
  out.push("", rep.length ? `Review findings that repeat across tasks (\`audit --propose\` asks Olaf whether to make each a house rule or a check):` : "No review finding repeated across tasks.");
  for (const g of rep) out.push(`- ${g[0].text.slice(0, 160)} (${new Set(g.map((f) => f.taskRef)).size} tasks: ${[...new Set(g.map((f) => f.taskRef))].join(", ")})`);
  return out.join("\n");
}

export function saveAudit(main: string, text: string): string {
  const file = join(stateDir(main), "audits", `${new Date().toISOString().slice(0, 10)}.md`);
  writeAtomic(file, `${text}\n`);
  return file;
}

// One ask per repeated finding not proposed before; Olaf's "r" or "c" files a task (two keys).
export function proposeRules(main: string, sinceMs: number): Ask[] {
  const seenFile = join(stateDir(main), "audits", "proposed.json");
  const seen = readJson<string[]>(seenFile, []);
  const out: Ask[] = [];
  for (const g of repeated(reviewFindings(main, sinceMs))) {
    const sig = [...keywords(g[0].text)].sort().join(" ");
    if (seen.includes(sig)) continue;
    const tasks = [...new Set(g.map((f) => f.taskRef))];
    const text = g[0].text.slice(0, 300);
    const why = `Reviewers raised this in ${tasks.length} tasks (${tasks.join(", ")}): ${text}`;
    const ask: Ask = {
      id: newId("q"), question: `Make this repeated review finding a house rule or a check? "${text.slice(0, 140)}"`,
      options: [{ key: "r", label: "a house rule in AGENTS.md (a task proposes the wording)" }, { key: "c", label: "a deterministic check in the project (a task builds it)" }, { key: "n", label: "neither: it is not worth it" }],
      recommended: "c", reason: why, reversible: true, route: "now", routeWhy: "audit: a change to how the factory works needs Olaf", status: "open", created: now(),
      actions: {
        r: { createTask: { title: `House rule: ${text.slice(0, 60)}`, body: `## What\n\nAdd one short rule to AGENTS.md (with its reason) so agents stop repeating this review finding.\n\n${why}\n\n## Done when\n\n- AC-T1 AGENTS.md has the rule and its reason, in the project's style.\n` } },
        c: { createTask: { title: `Check: ${text.slice(0, 66)}`, body: `## What\n\nTurn this repeated review finding into a deterministic check the project runs (lint rule, test or script in its verify gate), so a reviewer no longer has to catch it.\n\n${why}\n\n## Done when\n\n- AC-T1 the check fails on an example of the finding and passes on the fixed code.\n- AC-T2 it runs in the project's gate (CI).\n` } },
      },
    };
    saveAsk(main, ask);
    out.push(ask);
    seen.push(sig);
  }
  writeJson(seenFile, seen);
  return out;
}
