#!/usr/bin/env node
// 0xagent CLI (phase 1, milestone 1: no agents yet). See docs/design/phase-1.md.
import { cpSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { routeEvent, routeQuestion } from "./attention.ts";
import { loadConfig, MODEL_CLASSES, repoRoot, resolveModel, stateDir } from "./config.ts";
import type { Runtime } from "./config.ts";
import { appendJsonl } from "./fsx.ts";
import { answerAsk, emit, getAsk, listAsks, newId, now, readEvents, saveAsk, toolVersion } from "./store.ts";
import type { Ask } from "./store.ts";
import { assemble, lint, listTemplates, loadTemplate, PROJECT_DIR, renderMarked } from "./templates.ts";
import { LocalTasks, taskSource } from "./tasks.ts";

interface Args { _: string[]; flags: Record<string, string[]> }

export function parseArgs(argv: string[]): Args {
  const out: Args = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split(/=(.*)/s, 2);
      const val = v !== undefined ? v : argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : "true";
      (out.flags[k] ??= []).push(val);
    } else out._.push(a);
  }
  return out;
}

const flag = (a: Args, k: string): string | undefined => a.flags[k]?.at(-1);
const bool = (a: Args, k: string): boolean => flag(a, k) === "true";

const USAGE = `0xagent ${toolVersion()}

  template list                      templates and where each one comes from
  template show <name> [--handoff t] the assembled prompt, layer by layer, with word counts and hashes
  template lint                      layers over their word cap
  template edit <name>               copy a template into this repo's ${PROJECT_DIR}/templates/ to change it
  config                             the resolved project config and the model for each role
  task get <ref> | task list [--status s] | task comment <ref> <text> | outbox
  ask <question> --option a=... --option b=... [--recommend a] [--reason r] [--task ref] [--run id]
      [--irreversible] [--one-way-door] [--changes-decided] [--needs-authority]
  answer <ask-id> <answer> [--door name]
  asks [--all]
  tell <text> [--task ref] [--quiet]
  events [--last n]`;

function out(v: unknown, json: boolean): void {
  if (json || typeof v !== "string") console.log(typeof v === "string" ? JSON.stringify(v) : JSON.stringify(v, null, 2));
  else console.log(v);
}

export function main(argv: string[]): number {
  const a = parseArgs(argv);
  const json = bool(a, "json");
  const [cmd, sub, ...rest] = a._;
  if (!cmd || cmd === "help" || bool(a, "help")) { console.log(USAGE); return 0; }
  if (cmd === "version") { console.log(toolVersion()); return 0; }

  const repo = repoRoot(flag(a, "cwd") ?? process.cwd());
  const cfg = loadConfig(repo);

  if (cmd === "template") {
    if (sub === "list") {
      const rows = listTemplates(repo).map((t) => ({ name: t.name, role: t.role, model: t.model, can: t.can.join(","), origin: t.origin, file: t.file }));
      if (json) out(rows, true);
      else for (const r of rows) console.log(`${r.name.padEnd(11)} ${r.model.padEnd(11)} ${r.origin.padEnd(8)} ${r.can}`);
      return 0;
    }
    if (sub === "show") {
      const t = loadTemplate(repo, rest[0] ?? "");
      const layers = assemble(repo, t, { runId: "r-preview", depth: 1, repo, taskRef: flag(a, "task") }, flag(a, "handoff") ?? "");
      out(json ? layers : renderMarked(layers), json);
      return 0;
    }
    if (sub === "lint") {
      const issues = lint(repo);
      if (json) out(issues, true);
      else for (const i of issues) console.log(`${i.file}: ${i.layer} has ${i.words} words, cap ${i.cap}. Biggest paragraph: "${i.biggestParagraph}…"`);
      if (!issues.length && !json) console.log("all layers within their caps");
      return issues.length ? 1 : 0;
    }
    if (sub === "edit") {
      const t = loadTemplate(repo, rest[0] ?? "");
      const dest = join(repo, PROJECT_DIR, "templates", `${t.name}.md`);
      if (!existsSync(dest)) { mkdirSync(join(repo, PROJECT_DIR, "templates"), { recursive: true }); cpSync(t.file, dest); }
      console.log(dest);
      return 0;
    }
  }

  if (cmd === "config") {
    const runtime = cfg.project.runtime as Runtime;
    const models = listTemplates(repo).map((t) => ({ template: t.name, class: t.model, ...resolveModel(cfg.project, { runtime, role: t.role, templateClass: t.model }) }));
    out({ projectFile: cfg.projectFile, userFile: cfg.userFile, project: cfg.project, classes: MODEL_CLASSES, models }, true);
    return 0;
  }

  if (cmd === "task") {
    const src = taskSource(repo, cfg.project);
    if (sub === "get") { out(src.get(rest[0] ?? ""), true); return 0; }
    if (sub === "list") {
      const tasks = src.list({ status: flag(a, "status") });
      if (json) out(tasks, true);
      else for (const t of tasks) console.log(`${t.ref.padEnd(12)} ${t.status.padEnd(8)} ${t.title}`);
      return 0;
    }
    if (sub === "comment") { src.comment(rest[0] ?? "", rest.slice(1).join(" ")); return 0; }
  }

  if (cmd === "outbox") {
    const src = taskSource(repo, cfg.project);
    if (!(src instanceof LocalTasks)) { console.log("this task source has no outbox"); return 0; }
    const r = src.flush();
    console.log(`applied ${r.applied}, waiting ${r.waiting}${r.why ? `: ${r.why}` : ""}`);
    return 0;
  }

  if (cmd === "ask") {
    const question = [sub, ...rest].filter(Boolean).join(" ");
    if (!question) throw new Error("ask needs a question");
    const options = (a.flags.option ?? []).map((o) => { const [key, label] = o.split(/=(.*)/s, 2); return { key, label: label ?? key }; });
    if (options.length < 2) throw new Error("ask needs at least two --option key=label");
    const routed = routeQuestion({
      touchesOneWayDoorPaths: bool(a, "one-way-door"),
      changesDecided: bool(a, "changes-decided"),
      needsAuthority: bool(a, "needs-authority"),
      reversible: !bool(a, "irreversible"),
    });
    const ask: Ask = {
      id: newId("q"), taskRef: flag(a, "task"), runId: flag(a, "run") ?? process.env.OXAGENT_RUN, question, options,
      recommended: flag(a, "recommend"), reason: flag(a, "reason") ?? "", reversible: !bool(a, "irreversible"),
      route: routed.route, routeWhy: routed.why, status: "open", created: now(),
    };
    saveAsk(repo, ask);
    emit(repo, { type: "ask.raised", runId: ask.runId, taskRef: ask.taskRef, data: { askId: ask.id, route: ask.route } });
    if (ask.taskRef) {
      const opts = ask.options.map((o) => `${o.key}) ${o.label}${o.key === ask.recommended ? " (recommended)" : ""}`).join("; ");
      taskSource(repo, cfg.project).comment(ask.taskRef, `Q (${ask.id}): ${ask.question} Options: ${opts}.${ask.reason ? ` Why: ${ask.reason}` : ""}`);
    }
    if (ask.route === "now") deliver(repo, { kind: "ask", askId: ask.id, taskRef: ask.taskRef, text: ask.question });
    out(json ? ask : `${ask.id} (${ask.route}: ${ask.routeWhy})`, json);
    return 0;
  }

  if (cmd === "answer") {
    const ask = answerAsk(repo, sub ?? "", rest.join(" "), flag(a, "door") ?? "cli");
    if (ask.taskRef) taskSource(repo, cfg.project).comment(ask.taskRef, `A (${ask.id}, ${ask.answeredBy}): ${ask.answer}`);
    out(json ? ask : `answered ${ask.id}`, json);
    return 0;
  }

  if (cmd === "asks") {
    const asks = listAsks(repo, bool(a, "all") ? {} : { status: "open" });
    if (json) out(asks, true);
    else for (const q of asks) console.log(`${q.id} [${q.route}] ${q.question}\n   ${q.options.map((o) => `${o.key}) ${o.label}${o.key === q.recommended ? " *" : ""}`).join("  ")}`);
    return 0;
  }

  if (cmd === "tell") {
    const text = [sub, ...rest].filter(Boolean).join(" ");
    const taskRef = flag(a, "task");
    const routed = routeEvent("task.outcome", { quiet: bool(a, "quiet") });
    emit(repo, { type: "task.outcome", taskRef, data: { text, route: routed.route } });
    if (routed.route !== "log") deliver(repo, { kind: "tell", taskRef, text });
    out(json ? routed : `${routed.route}: ${routed.why}`, json);
    return 0;
  }

  if (cmd === "events") {
    const n = Number(flag(a, "last") ?? 20);
    for (const e of readEvents(repo).slice(-n)) console.log(JSON.stringify(e));
    return 0;
  }

  if (cmd === "show-ask") { out(getAsk(repo, sub ?? ""), true); return 0; }

  console.error(`unknown command: ${a._.join(" ")}\n\n${USAGE}`);
  return 2;
}

// Phase 1 delivery: the inbox file. Front-door adapters (T3, Grok Bot) read it in milestone 4.
function deliver(repo: string, item: { kind: "ask" | "tell"; askId?: string; taskRef?: string; text: string }): void {
  appendJsonl(join(stateDir(repo), "inbox.jsonl"), { ts: now(), ...item });
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("/src/cli.ts")) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(`0xagent: ${(e as Error).message}`);
    process.exitCode = 1;
  }
}
