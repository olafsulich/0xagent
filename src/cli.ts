#!/usr/bin/env node
// 0xagent CLI (phase 1). See docs/design/phase-1.md.
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { routeEvent, routeQuestion } from "./attention.ts";
import { loadConfig, MODEL_CLASSES, repoRoot, resolveModel, stateDir } from "./config.ts";
import type { Config, ModelClass, Runtime } from "./config.ts";
import { appendJsonl } from "./fsx.ts";
import { answerAsk, emit, getAsk, getRun, listAsks, listRuns, newId, now, readEvents, saveAsk, TERMINAL, toolVersion } from "./store.ts";
import type { Ask, Starter } from "./store.ts";
import { assemble, lint, listTemplates, loadTemplate, PROJECT_DIR, renderMarked } from "./templates.ts";
import { defaultBranch, mainWorktree, taskSource } from "./tasks.ts";
import { execFileSync } from "node:child_process";
import { currentRunId, endWaitOnOlaf, ensureWatcher, finish, message, resume, revivable, revive, spawn, stop, sweep, waitOn, watchLoop } from "./runs.ts";
import type { Ctx } from "./runs.ts";
import { runtimeFor } from "./runtime.ts";
import { harnessFor } from "./runtimes.ts";
import type { Runtime as RuntimeImpl } from "./runtime.ts";
import { openWorkspace } from "./workspace.ts";
import { askText, deliver, doorFromCall, inbox, markDelivered, noteDoor } from "./delivery.ts";
import { forgeFor } from "./forge.ts";
import { escalate, startTask } from "./start.ts";
import { proposeRules, renderAudit, saveAudit } from "./audit.ts";
import { getSwarm, swarmAdd, swarmStop } from "./swarm.ts";
import { consultQuestion, deciderSettings, humanOptOut, PROVIDERS, setDecider, shadowEvent, shadowReport } from "./decider.ts";
import { availableMb } from "./resources.ts";
import { answerPage, isPageId, makePage, openAsksFor, parseBeforeAfter, renderPage } from "./pages.ts";
import type { Forge } from "./forge.ts";
import { heldPrs, holdLeadSummary, holdPr, mergeManually, openPr, TIERS, unholdPr } from "./pipeline.ts";
import type { Tier } from "./config.ts";

// Tests swap the runtime; the CLI uses the project's.
let runtimeOverride: RuntimeImpl | null = null;
let forgeOverride: Forge | null | undefined;
export const useRuntime = (r: RuntimeImpl | null, f?: Forge | null): void => { runtimeOverride = r; forgeOverride = f; };

interface Args { _: string[]; flags: Record<string, string[]> }

// Flags that are switches. They never take the next argument as their value, so a switch placed before
// the free text (`ask --human Should we drop it?`) cannot swallow it. `--name=value` still sets a value.
export const SWITCHES = new Set(["ack", "all", "batch", "changes-decided", "digest", "failed", "help", "human", "irreversible", "json", "needs-authority", "no-watch", "once", "one-way-door", "propose", "queue", "quiet", "ready", "team", "tell"]);

export function parseArgs(argv: string[]): Args {
  const out: Args = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    // `--` ends the flags: free text after it may start with dashes (the MCP server always sends it).
    if (a === "--") { out._.push(...argv.slice(i + 1)); break; }
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split(/=(.*)/s, 2);
      const val = v !== undefined ? v : !SWITCHES.has(k) && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : "true";
      (out.flags[k] ??= []).push(val);
    } else out._.push(a);
  }
  return out;
}

const flag = (a: Args, k: string): string | undefined => a.flags[k]?.at(-1);

// `--origin schedule:<name>` or `event:<name>`: who started a task that Olaf did not (§7c).
export function parseOrigin(v: string | undefined): Starter | null {
  if (!v) return null;
  const m = /^(schedule|event):(.+)$/.exec(v);
  if (!m) throw new Error(`--origin ${v}: use schedule:<name> or event:<name>`);
  return { kind: m[1] as "schedule" | "event", name: m[2] };
}
const bool = (a: Args, k: string): boolean => flag(a, k) === "true";

const USAGE = `0xagent ${toolVersion()}

  template list                      templates and where each one comes from
  template show <name> [--handoff t] the assembled prompt, layer by layer, with word counts and hashes
  template lint                      layers over their word cap
  template edit <name>               copy a template into this repo's ${PROJECT_DIR}/templates/ to change it
  config                             the resolved project config and the model for each role
  task get <ref> | task list [--status s] | task comment <ref> <text> | outbox
  task create <text> [--title t] [--body-file f]   file a ready-to-start task without starting it
  ask <question> --option a=... --option b=... [--recommend a] [--reason r] [--task ref] [--run id]
      [--irreversible] [--one-way-door] [--changes-decided] [--needs-authority]
      [--human: only a human answers, the decision model is not asked] [--category name: a merge approval is category "merge"]
      [--before-after "row|before|after"]... [--proof text] [--link url]... [--batch: hold it for the next page]
  answer <ask-id> <answer> | answer <page-id> "1b, 2a" [--door name]
  asks [--all]
  tell <text> [--task ref] [--quiet] [--before-after "row|before|after"]... [--proof text] [--link url]...
                                     an outcome; with open asks or these flags it is a decision page
  events [--last n]
  audit [--days 7] [--tell] [--propose]   where the time and rounds went; repeated review findings as proposals
  decider [on | shadow | off]        the decision model: its calls against the rules and Olaf's answers; switch it live, shadow or off
  decider provider jev|openai|gemini [--model m] [--key-file f] | decider threshold <0..1>
                                     which Decisions API answers (keys: ~/.config/0xagent/<provider>.key)
  guide                              how the front-door agent (T3 session, Grok Bot) drives 0xagent
  inbox [--all | --digest] [--ack]   what is waiting for Olaf (asks, outcomes) or the digest
  capabilities                       what this project can do now: runtime, models, memory, tools, merge rules
  merge <pr> --reviewed <sha> --reason "<why>"
                                     merge a PR yourself, pinned to the head you reviewed (<pr>: number, URL or task ref);
                                     CI must be green and the PR mergeable; a held PR is refused. Logged as merge.manual
  hold <pr|task> [--reason "<why>"] | unhold <pr|task>
                                     keep 0xagent from merging a PR (any rule) until it is unheld; status lists held PRs
  mcp                                the same calls as an MCP server on stdio (for T3 or Claude Code)
  t3 login [--url <t3 server>]       sign in at T3 for the 30-day full-access credential (Olaf approves in the browser)

  task start <ref> [--note text] [--origin schedule:<name>|event:<name>] [--kind build|plan] [--lane light|full]
                                     open the task's worktree and start its lead (or, for a light task, one light agent)
  task new <ref | "free text"> [--title t] [--origin ...]   file a draft when given text, then start it
  spawn <template> --handoff text|--handoff-file f [--claim glob]... [--class strong|fast|independent]
      [--budget n: a sub-lead's Worker count] [--team: may message its Team peers]
  resume <run-id> --handoff text|--handoff-file f   send a fix back to your Worker that ended, in its own session
  escalate <why>                     a light run hands its task to a full lead on the same branch
  finish <result> [--failed] [--file f] [--verdict pass|fail]   end the calling run with its result
  pr --title t --body-file f --tier composes|extends|oneWayDoor --why w [--result-file f]
                                     push and open (or update) the task's PR
  swarm [refs...] [--ready] [--max n] [--origin ...] | swarm status | swarm stop
                                     queue independent tasks; the watcher starts them a few at a time
  message <run-id> <text> | message --to-claim <path> <text>
                                     talk to your parent, a child, or a Team peer (the holder of that path)
  steer <run-id> <text> [--queue]    send Olaf's words into a live run's session (--queue: after its turn);
                                     a run the watcher marked failed for ending its turns is brought back
  wait <what for>                    the calling run waits on Olaf or his front door (a push turn, a go-ahead):
                                     its turns may end without finish until Olaf's words reach it
  stop <run-id> [--reason text]      stop a run and its Workers
  status [--task ref] [--all]        runs and their state
  sweep                              free what ended runs left running
  watch [--once]                     follow live runs (started for you by task start and spawn)`;

function out(v: unknown, json: boolean): void {
  if (json || typeof v !== "string") console.log(typeof v === "string" ? JSON.stringify(v) : JSON.stringify(v, null, 2));
  else console.log(v);
}

export async function main(argv: string[]): Promise<number> {
  const a = parseArgs(argv);
  const json = bool(a, "json");
  const [cmd, sub, ...rest] = a._;
  if (!cmd || cmd === "help" || bool(a, "help")) { console.log(USAGE); return 0; }
  if (cmd === "version") { console.log(toolVersion()); return 0; }
  if (cmd === "guide") {
    const guide = readFileSync(join(import.meta.dirname, "..", "docs", "front-door.md"), "utf8");
    console.log(guide);
    return 0;
  }
  if (cmd === "t3" && sub === "login") {
    // OAuth sign-in at the T3 server for the full-access credential: Workers start in full-access and
    // the watcher may archive a closed task's project. Olaf approves it in the browser; it lasts 30 days.
    const { login } = await import("./t3/oauth.mjs");
    const base = (flag(a, "url") ?? "http://127.0.0.1:3773").replace(/\/mcp\/?$/, "");
    const { createInterface } = await import("node:readline");
    const rl = process.stdin.isTTY ? createInterface({ input: process.stdin }) : null;
    const lines = rl?.[Symbol.asyncIterator]();
    try {
      const got = await login({ base, callbackPort: flag(a, "callback-port") ? Number(flag(a, "callback-port")) : 0, readPasted: lines ? async () => (await lines.next()).value ?? null : null });
      console.log(`full-access credential stored at ${got.file} (expires ${got.expiresAt}). New T3 threads launch in full-access.`);
    } finally { rl?.close(); }
    return 0;
  }
  if (cmd === "mcp") {
    // Before config and door handling: the server only relays, each tool call runs this CLI afresh.
    const { serve } = await import("./mcp.ts");
    await serve(mainWorktree(repoRoot(flag(a, "cwd") ?? process.cwd())));
    return 0;
  }

  // State and config always come from the primary worktree, also when a Worker calls from a task worktree.
  const repo = mainWorktree(repoRoot(flag(a, "cwd") ?? process.cwd()));
  const cfg = loadConfig(repo);
  const ctx = (): Ctx => ({ main: repo, cfg, runtime: runtimeOverride ?? runtimeFor(cfg.project.runtime, { main: repo }), forge: forgeOverride !== undefined ? forgeOverride : forgeFor(cfg.project.forge) });
  const me = (): string => {
    const id = currentRunId(repo, flag(a, "run"));
    if (!id) throw new Error("not inside a 0xagent run: pass --run <id>");
    return id;
  };
  // The door Olaf's agent called from becomes the delivery target (docs/design/factory.md §7b).
  // The door that starts a task keeps that task's asks and outcomes.
  // Delivery follows the door Olaf used last; plumbing and read-only lookups do not move it.
  const QUIET = new Set(["watch", "sweep", "capabilities", "config", "template", "events", "show-run", "show-ask", "decider", "outbox", "audit"]);
  const quiet = QUIET.has(cmd ?? "") || (cmd === "task" && (sub === "get" || sub === "list")) || (cmd === "swarm" && sub === "status");
  const callDoor = !quiet ? doorFromCall(cfg, { door: flag(a, "door"), threadId: process.env.T3CODE_THREAD_ID, isRun: Boolean(currentRunId(repo, flag(a, "run"))) }) : null;
  if (callDoor) noteDoor(repo, callDoor);
  const cmdName = cfg.user.command ?? "0xagent";
  // The task of the run that is calling (by --run, OXAGENT_RUN or its T3 thread), when it did not name one.
  const callerTask = (): string | undefined => { const id = currentRunId(repo, flag(a, "run")); try { return id ? getRun(repo, id).taskRef : undefined; } catch { return undefined; } };
  const watch = (): void => { if (!runtimeOverride && !bool(a, "no-watch")) ensureWatcher(repo); };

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
    const models = listTemplates(repo).map((t) => {
      const m = resolveModel(cfg.project, { runtime, role: t.role, templateClass: t.model });
      return { template: t.name, class: t.model, ...m, ...(runtime === "t3" ? {} : { harness: harnessFor(m.provider) }) };
    });
    out({ projectFile: cfg.projectFile, userFile: cfg.userFile, runtime, project: cfg.project, classes: MODEL_CLASSES, models }, true);
    return 0;
  }

  if (cmd === "capabilities") {
    const caps = await capabilities(repo, cfg, () => ctx().runtime);
    if (json) { out(caps, true); return 0; }
    const t = caps.tasks;
    console.log([
      `0xagent ${caps.version} in ${caps.repo}`,
      `runtime   ${caps.runtime.name}: ${caps.runtime.reachable ? "reachable" : `not reachable (${caps.runtime.why})`}`,
      `models    ${caps.models.map((m) => `${m.template} ${m.model}`).join(", ")}`,
      `memory    ${caps.memory.freeMb} MB free, a run starts above ${caps.memory.minFreeMb} MB; ${caps.runs.live} live, ${caps.runs.queued} queued`,
      `depth     Workers nest up to ${caps.maxDepth} levels`,
      `tools     ${caps.tools.length ? caps.tools.join(", ") : "none configured"}`,
      `tasks     ${t.source === "command" ? `command: ${t.command}` : `files in ${t.dir}/${t.writes ? ` (writes: ${t.writes})` : ""}`}`,
      `forge     ${caps.forge}`,
      `merge     ${Object.entries(caps.merge).map(([k, v]) => `${k}: ${v}`).join(", ")}`,
      ...(caps.mergeRules.length ? [`rules     ${caps.mergeRules.map((r) => `${[r.branch && `branch ${r.branch}`, r.tier && `tier ${r.tier}`, r.paths && `paths ${r.paths.join(" ")}`].filter(Boolean).join(", ") || "any PR"} -> ${r.rule}`).join("; ")} (last match per file wins, the strictest file decides)`] : []),
      `decider   ${caps.decider.provider}, ${caps.decider.keyConfigured ? `${caps.decider.mode} mode` : "no key"}`,
    ].join("\n"));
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
    // File a task without starting it: a planner turns Olaf's answers into ready tasks this way.
    if (sub === "create") {
      const bodyFile = flag(a, "body-file");
      const body = bodyFile ? readFileSync(bodyFile, "utf8") : rest.join(" ");
      if (!body.trim()) throw new Error("task create needs the task text or --body-file f");
      const title = flag(a, "title") ?? body.replace(/^#.*\n/, "").trim().split(/[.\n]/)[0].slice(0, 80);
      const ref = src.create({ title, body });
      emit(repo, { type: "task.created", taskRef: ref, runId: currentRunId(repo, flag(a, "run")) ?? undefined, data: { title } });
      out(json ? { ref } : ref, json);
      return 0;
    }
    if (sub === "start" || sub === "new") {
      const doorName = flag(a, "door");
      const origin = parseOrigin(flag(a, "origin"));
      if (doorName && !callDoor && doorName !== "cli") throw new Error(`--door ${doorName}: no such door: add it to "doors" in the user config, or create ~/.config/${doorName}-finish-wake.env (WEBHOOK_URL, WEBHOOK_KEY)`);
      // `task new "<free text>"` files a draft first; `task new tasks/0062` (or gh:o/r#12, lin:ENG-12) is the same
      // as start. A ref has no spaces, so free text such as "fix: the quiz" is still free text.
      let ref = rest[0] ?? "";
      const text = rest.join(" ");
      if (sub === "new" && !/^(tasks\/)?\d{3,}\b/.test(ref) && !/^[a-z]+:\S+$/.test(ref)) {
        if (!text.trim()) throw new Error('task new needs a ref or the text of the task');
        const title = flag(a, "title") ?? text.split(/[.\n]/)[0].slice(0, 80);
        ref = src.create({ title, body: `## What\n\n${text}\n\n## Done when\n\n- (the lead turns this into an agreement first)\n` });
      }
      if (callDoor) noteDoor(repo, callDoor, src.get(ref).ref);
      const run = await startTask(ctx(), ref, { note: flag(a, "note"), origin, door: flag(a, "door"), kind: flag(a, "kind"), lane: flag(a, "lane") });
      watch();
      out(json ? run : `${run.id} ${run.state}${run.handle?.link ? ` ${run.handle.link}` : ""}`, json);
      return run.state === "failed" ? 1 : 0;
    }
  }

  if (cmd === "spawn") {
    const handoffFile = flag(a, "handoff-file");
    const handoff = handoffFile ? readFileSync(handoffFile, "utf8") : flag(a, "handoff") ?? "";
    if (!handoff.trim()) throw new Error("spawn needs --handoff or --handoff-file");
    const parentId = flag(a, "parent") ?? currentRunId(repo, undefined) ?? undefined;
    const run = await spawn(ctx(), {
      template: sub ?? "", handoff, parentId, taskRef: flag(a, "task"), claims: a.flags.claim ?? [],
      modelClass: flag(a, "class") as ModelClass | undefined,
      budget: flag(a, "budget") ? Number(flag(a, "budget")) : undefined,
      team: bool(a, "team"),
      startedBy: parentId ? { kind: "run", name: parentId } : { kind: "cli", name: "cli" },
    });
    watch();
    out(json ? run : `${run.id} ${run.state}${run.state === "queued" ? " (waiting for memory)" : ""}`, json);
    return run.state === "failed" ? 1 : 0;
  }

  if (cmd === "wait") {
    const on = [sub, ...rest].filter(Boolean).join(" ");
    if (!on.trim()) throw new Error('wait needs what the run waits for: wait "<push turn from the Chief of Staff>"');
    const run = waitOn(ctx(), me(), on);
    out(json ? run : `${run.id} waits on: ${run.waiting!.on}. End your turn; Olaf's next words wake you.`, json);
    return 0;
  }

  if (cmd === "resume") {
    const handoffFile = flag(a, "handoff-file");
    const handoff = handoffFile ? readFileSync(handoffFile, "utf8") : flag(a, "handoff") ?? rest.join(" ");
    if (!sub || !handoff.trim()) throw new Error("resume needs the run id and the fix: resume <run-id> --handoff text|--handoff-file f");
    const run = await resume(ctx(), me(), sub, handoff);
    watch();
    out(json ? run : `${run.id} ${run.state} (fix round ${run.resumes})`, json);
    return 0;
  }

  if (cmd === "escalate") {
    const why = [sub, ...rest].filter(Boolean).join(" ");
    if (!why.trim()) throw new Error("escalate needs the reason: escalate \"<why this is not light>\"");
    const lead = await escalate(ctx(), me(), why);
    watch();
    out(json ? lead : `escalated: lead ${lead.id} ${lead.state} takes the task over. End your turn now.`, json);
    return 0;
  }

  if (cmd === "finish") {
    const file = flag(a, "file");
    const summary = file ? readFileSync(file, "utf8") : [sub, ...rest].filter(Boolean).join(" ");
    if (!summary.trim()) throw new Error("finish needs the result: finish \"<result>\" or --file f");
    const v = flag(a, "verdict");
    if (v && v !== "pass" && v !== "fail") throw new Error("--verdict is pass or fail");
    const run = await finish(ctx(), me(), bool(a, "failed") ? "failed" : "done", summary, v as "pass" | "fail" | undefined);
    out(json ? run : `${run.id} ${run.state}`, json);
    return 0;
  }

  if (cmd === "pr") {
    const c = ctx();
    if (!c.forge) throw new Error(`forge is "${cfg.project.forge}" in ${cfg.projectFile}; there is no forge to open a PR on`);
    const title = flag(a, "title");
    const body = flag(a, "body-file") ? readFileSync(flag(a, "body-file")!, "utf8") : flag(a, "body") ?? "";
    const tier = flag(a, "tier") as Tier;
    if (!title || !body.trim() || !tier || !flag(a, "why")) throw new Error(`pr needs --title, --body or --body-file, --tier (${TIERS.join("|")}) and --why`);
    const result = flag(a, "result-file") ? readFileSync(flag(a, "result-file")!, "utf8") : flag(a, "result");
    const pr = await openPr(c, c.forge, me(), { title, body, tier, why: flag(a, "why")!, result });
    watch();
    out(json ? pr : `${pr.url} tier ${pr.tier}${pr.tier !== tier ? ` (raised by the path floor from ${tier})` : ""}, merge: ${pr.rule ?? cfg.project.merge[pr.tier]}`, json);
    return 0;
  }

  if (cmd === "merge" || cmd === "hold" || cmd === "unhold") {
    // Who is calling, for the audit trail: a run, a door (T3 thread or webhook), or the plain CLI.
    const runId = currentRunId(repo, flag(a, "run"));
    const by: Starter = runId ? { kind: "run", name: runId } : callDoor ? { kind: "door", name: callDoor.kind === "webhook" ? callDoor.name : callDoor.kind === "t3" ? `t3:${callDoor.threadId}` : "cli" } : { kind: "cli", name: "cli" };
    // Merging past the policy and releasing a hold are Olaf's: a run (a Worker or a lead) is what the hold and the policy hold back.
    if (by.kind === "run" && cmd !== "hold") throw new Error(`${cmd} is for Olaf, from his door or the CLI, not for a run (${by.name}): ${cmd === "merge" ? "the merge policy decides what a run can merge" : "a hold is lifted by Olaf"}. Ask Olaf with \`${cmdName} ask\` instead.`);
    const ref = sub ?? "";
    if (!ref) throw new Error(`${cmd} needs a PR (number, URL or task ref)`);
    if (cmd === "merge") {
      const c = ctx();
      if (!c.forge) throw new Error(`forge is "${cfg.project.forge}" in ${cfg.projectFile}; there is no forge to merge on`);
      const r = mergeManually(c, c.forge, ref, { reviewed: flag(a, "reviewed") ?? "", reason: flag(a, "reason") ?? "", by });
      watch(); // the watcher closes the task once it sees the PR merged
      out(json ? { url: r.pr.url, sha: r.sha, by } : `merged ${r.pr.url} at ${r.sha.slice(0, 7)} (logged as merge.manual)`, json);
      return 0;
    }
    if (cmd === "hold") {
      const pr = holdPr(repo, ref, { reason: flag(a, "reason"), by });
      out(json ? pr : `held ${pr.url}: ${pr.hold!.reason}. 0xagent will not merge it until \`${cmdName} unhold ${ref}\`.`, json);
      return 0;
    }
    const { pr, was } = unholdPr(repo, ref, { by });
    out(json ? { url: pr.url, was } : was ? `released ${pr.url}; its merge rule applies again` : `${pr.url} was not held`, json);
    return 0;
  }

  if (cmd === "stop") {
    const stopped = await stop(ctx(), sub ?? "", flag(a, "reason") ?? "stopped from the CLI");
    out(json ? stopped : stopped.map((r) => `${r.id} stopped`).join("\n") || "nothing to stop", json);
    return 0;
  }

  if (cmd === "steer") {
    const text = rest.join(" ");
    if (!sub || !text.trim()) throw new Error("steer needs a run id and the text: steer <run-id> <text> [--queue]");
    let run = getRun(repo, sub);
    if (TERMINAL.includes(run.state)) {
      const why = revivable(repo, run);
      if (why) throw new Error(`${why}; there is no session to steer. Start the task again or comment on its PR.`);
      run = revive(ctx(), run, "steered by Olaf");
    }
    if (!run.handle) throw new Error(`run ${run.id} is ${run.state} and has no session yet; steer it once it starts`);
    // steer lands in the current turn; --queue waits until the turn ends.
    const delivery = bool(a, "queue") ? "queue" : "steer";
    const r = await ctx().runtime.send(run.handle, `[0xagent] From Olaf: ${text}`, delivery);
    if (!r.delivered) throw new Error(`could not reach run ${run.id}: ${r.error ?? "not delivered"}`);
    endWaitOnOlaf(repo, run.id);
    watch();
    emit(repo, { type: "run.steered", runId: run.id, taskRef: run.taskRef, data: { delivery, text } });
    out(json ? { runId: run.id, delivery } : `${delivery === "steer" ? "steered" : "queued for"} ${run.id}`, json);
    return 0;
  }

  if (cmd === "status") {
    const task = flag(a, "task");
    const runs = listRuns(repo).filter((r) => (!task || r.taskRef === task) && (bool(a, "all") || !TERMINAL.includes(r.state) || Date.now() - Date.parse(r.updated) < 86400000));
    const credential = (await ctx().runtime.credential?.().catch(() => null)) ?? null;
    const held = heldPrs(repo).filter((h) => !task || h.taskRef === task);
    if (json) { out({ credential, runs, held: held.map((h) => ({ taskRef: h.taskRef, url: h.pr.url, ...h.pr.hold })) }, true); return 0; }
    if (credential) console.log(`t3 sign-in: ${credential.ceiling}${credential.expiresAt ? `, expires ${credential.expiresAt}` : ""}`);
    if (credential?.warning) console.log(`warning: ${credential.warning}`);
    const on = { permission: " [T3 permission prompt]", user_input: " [question]" };
    for (const r of runs) console.log(`${"  ".repeat(r.depth - 1)}${r.id} ${r.role.padEnd(10)} ${r.state.padEnd(11)} ${r.taskRef ?? ""} ${r.stamp.model}${r.inputWait?.kind ? on[r.inputWait.kind] : ""}${r.handle?.link ? ` ${r.handle.link}` : ""}`);
    for (const h of held) console.log(`HELD ${h.taskRef} ${h.pr.url}: ${h.pr.hold!.reason} (${h.pr.hold!.by.kind} ${h.pr.hold!.by.name}, ${h.pr.hold!.at})`);
    return 0;
  }

  if (cmd === "sweep") { out(await sweep(ctx()), true); return 0; }

  if (cmd === "watch") {
    const c = ctx();
    const src = taskSource(repo, cfg.project).local;
    const flushOutbox = (): void => { if (src?.pending().length) src.flush(); };
    await watchLoop(c, { idleTicks: bool(a, "once") ? 1 : 3, timeoutMs: bool(a, "once") ? 1000 : 20000, extra: flushOutbox });
    return 0;
  }

  if (cmd === "show-run") { out(getRun(repo, sub ?? ""), true); return 0; }

  if (cmd === "outbox") {
    const src = taskSource(repo, cfg.project).local;
    if (!src) { console.log("this task source has no outbox"); return 0; }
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
    const category = flag(a, "category")?.trim() || undefined;
    // A human-only ask is never open to the decision model, whatever the rules left unsettled.
    const optOut = humanOptOut(cfg, { human: bool(a, "human"), category, question });
    const ask: Ask = {
      id: newId("q"), taskRef: flag(a, "task") ?? callerTask(), runId: currentRunId(repo, flag(a, "run")) ?? undefined, question, options,
      recommended: flag(a, "recommend"), reason: flag(a, "reason") ?? "", reversible: !bool(a, "irreversible"),
      ...(category ? { category } : {}), ...(bool(a, "human") ? { human: true } : {}), ...(optOut ? { optOut } : {}),
      route: routed.route, routeWhy: optOut && routed.open ? `${optOut}; only a human answers` : routed.why, status: "open", created: now(),
    };
    saveAsk(repo, ask);
    emit(repo, { type: "ask.raised", runId: ask.runId, taskRef: ask.taskRef, data: { askId: ask.id, route: ask.route, ...(optOut ? { optOut } : {}) } });
    if (ask.taskRef) {
      const opts = ask.options.map((o) => `${o.key}) ${o.label}${o.key === ask.recommended ? " (recommended)" : ""}`).join("; ");
      taskSource(repo, cfg.project).comment(ask.taskRef, `Q (${ask.id}): ${ask.question} Options: ${opts}.${ask.reason ? ` Why: ${ask.reason}` : ""}`);
    }
    // The decision model settles what no rule did, in live mode, with the recommended option.
    const { decided, rec } = await consultQuestion(repo, cfg, ask, Boolean(routed.open) && !optOut).catch(() => ({ decided: undefined, rec: null }));
    if (decided && rec) {
      const done = answerAsk(repo, ask.id, decided, `decision-model:${rec.provider}`);
      if (done.taskRef) taskSource(repo, cfg.project).comment(done.taskRef, `A (${done.id}, ${done.answeredBy}, confidence ${rec.answer?.confidence.toFixed(2)}): ${decided}`);
      emit(repo, { type: "decided.for.you", runId: ask.runId, taskRef: ask.taskRef, data: { askId: ask.id, answer: decided, by: rec.provider, why: rec.would } });
      await deliver(repo, ctx().runtime, { kind: "digest", askId: ask.id, taskRef: ask.taskRef, runId: ask.runId, text: `${rec.provider} decided ${ask.id} for you ("${ask.question}"): ${decided}) ${ask.options.find((o) => o.key === decided)?.label ?? ""}, ${rec.would === "lead" ? "already decided by the project or cheap to undo" : "cheap to undo"} (confidence ${rec.answer?.confidence.toFixed(2)}). To overrule: \`${cmdName} steer ${ask.runId ?? "<run>"} "<your answer>"\`.` });
      out(json ? { ...done, decidedBy: rec.provider } : `${ask.id} decided by ${rec.provider}: ${decided}) ${ask.options.find((o) => o.key === decided)?.label ?? ""}. Go on with it; Olaf sees it in his digest and may overrule.`, json);
      return 0;
    }
    if (ask.route === "now" && bool(a, "batch")) {
      // Held for the next page about this task (a planner's one ask: the lab link and its decisions).
      emit(repo, { type: "ask.batched", runId: ask.runId, taskRef: ask.taskRef, data: { askId: ask.id } });
    } else if (ask.route === "now") {
      const page = makePage(repo, { taskRef: ask.taskRef, answer: `Decision needed (${ask.id}).`, decisions: [ask.id], beforeAfter: (a.flags["before-after"] ?? []).map(parseBeforeAfter), proof: flag(a, "proof"), links: a.flags.link ?? [] });
      await deliver(repo, ctx().runtime, { kind: "ask", askId: ask.id, pageId: page.id, taskRef: ask.taskRef, runId: ask.runId, text: renderPage(repo, page, cmdName) });
    } else if (ask.route === "digest") await deliver(repo, ctx().runtime, { kind: "digest", askId: ask.id, taskRef: ask.taskRef, runId: ask.runId, text: askText(ask, cmdName) });
    out(json ? ask : `${ask.id} (${ask.route}: ${ask.routeWhy})`, json);
    return 0;
  }

  if (cmd === "answer") {
    // `answer <page-id> "1b, 2a"` settles several decisions of a page; `answer <ask-id> <text>` one ask.
    const door = flag(a, "door") ?? "cli";
    const settled = isPageId(sub ?? "") ? answerPage(repo, sub ?? "", rest.join(" "), door) : [answerAsk(repo, sub ?? "", rest.join(" "), door)];
    for (const ask of settled) {
      if (ask.taskRef) taskSource(repo, cfg.project).comment(ask.taskRef, `A (${ask.id}, ${ask.answeredBy}): ${ask.answer}`);
      // An option with an action (an audit proposal) does it now: Olaf's answer is the second key.
      const chosen = /^\s*([a-z0-9]+)\b/i.exec(ask.answer ?? "")?.[1]?.toLowerCase();
      const act = chosen ? ask.actions?.[chosen] : undefined;
      if (act?.createTask) {
        const ref = taskSource(repo, cfg.project).create(act.createTask);
        emit(repo, { type: "task.created", taskRef: ref, data: { from: ask.id, title: act.createTask.title } });
        console.log(`${ask.id}: filed ${ref} (${act.createTask.title})`);
      }
      // The run that asked hears the answer in its own session.
      if (ask.runId) {
        try {
          const r = getRun(repo, ask.runId);
          if (r.handle && !TERMINAL.includes(r.state)) endWaitOnOlaf(repo, r.id);
          if (r.handle && !TERMINAL.includes(r.state)) await ctx().runtime.send(r.handle, `[0xagent] Olaf answered ${ask.id} ("${ask.question}"): ${ask.answer}`, "queue");
        } catch { /* the run is gone; the answer is on the task */ }
      }
    }
    out(json ? settled : settled.map((q) => `answered ${q.id}: ${q.answer}`).join("\n"), json);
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
    const taskRef = flag(a, "task") ?? callerTask();
    // A lead whose PR is open reports through the pipeline's page about that PR, not separately.
    const caller = (() => { const id = currentRunId(repo, flag(a, "run")); try { return id ? getRun(repo, id) : null; } catch { return null; } })();
    // Only the lead (and a planner, for its one decision page) talks to Olaf; another Worker's tell goes to its parent.
    if (caller && caller.depth > 1 && caller.parentId && caller.role !== "planner") {
      const parent = await message(ctx(), caller.id, { runId: caller.parentId }, text);
      emit(repo, { type: "task.outcome", taskRef, data: { text, route: `to lead ${parent.id}` } });
      out(json ? { route: "lead", to: parent.id } : `to your lead ${parent.id}: only the lead tells Olaf`, json);
      return 0;
    }
    if (caller?.depth === 1 && !bool(a, "quiet")) {
      const held = holdLeadSummary(repo, caller.workspace, text);
      if (held === "held") { emit(repo, { type: "task.outcome", taskRef, data: { text, route: "held for the PR page" } }); out(json ? { route: "held" } : "held: it opens the page about your PR", json); return 0; }
      if (held === "late") { await deliver(repo, ctx().runtime, { kind: "digest", taskRef, runId: caller.id, text }); out(json ? { route: "digest" } : "digest: the page about your PR already went out", json); return 0; }
    }
    // Only a task a schedule or an event started may end quietly; a task Olaf started always reports.
    const started = taskRef ? listRuns(repo).filter((r) => r.taskRef === taskRef && r.depth === 1).at(-1)?.stamp.startedBy : undefined;
    const quiet = bool(a, "quiet") && (started?.kind === "schedule" || started?.kind === "event");
    const routed = routeEvent("task.outcome", { quiet });
    emit(repo, { type: "task.outcome", taskRef, data: { text, route: routed.route } });
    // A message that carries decisions, rows that changed or proof is a decision page.
    const decisions = openAsksFor(repo, taskRef);
    const beforeAfter = (a.flags["before-after"] ?? []).map(parseBeforeAfter);
    const page = routed.route === "now" && (decisions.length || beforeAfter.length || flag(a, "proof") || a.flags.link?.length)
      ? makePage(repo, { taskRef, answer: text, decisions, beforeAfter, proof: flag(a, "proof"), links: a.flags.link ?? [] }) : null;
    if (routed.route !== "log") await deliver(repo, ctx().runtime, { kind: routed.route === "now" ? "tell" : "digest", taskRef, pageId: page?.id, runId: currentRunId(repo, flag(a, "run")) ?? undefined, text: page ? renderPage(repo, page, cmdName) : text });
    else await shadowEvent(repo, cfg, { type: "task.outcome", text, taskRef }, "log").catch(() => null);
    out(json ? routed : `${routed.route}: ${routed.why}`, json);
    return 0;
  }

  if (cmd === "events") {
    const n = Number(flag(a, "last") ?? 20);
    for (const e of readEvents(repo).slice(-n)) console.log(JSON.stringify(e));
    return 0;
  }

  if (cmd === "inbox") {
    const items = inbox(repo, bool(a, "all") ? {} : bool(a, "digest") ? { kind: "digest" } : { undelivered: true });
    if (json) out(items, true);
    else if (!items.length) console.log("nothing waiting");
    else for (const i of items) console.log(`${i.ts.slice(0, 16)} ${i.kind}${i.taskRef ? ` ${i.taskRef}` : ""}: ${i.text}${i.delivered ? ` [delivered ${i.delivered.door}]` : ""}\n`);
    if (bool(a, "ack")) markDelivered(repo, items.map((i) => i.id), flag(a, "door") ?? "cli");
    return 0;
  }

  if (cmd === "message") {
    const from = currentRunId(repo, flag(a, "run"));
    if (!from) throw new Error("message is for Workers: run it from a 0xagent session (or pass --run)");
    const toPath = flag(a, "to-claim");
    const text = (toPath ? [sub, ...rest] : rest).filter(Boolean).join(" ");
    if (!text.trim()) throw new Error("message needs the text");
    const target = await message(ctx(), from, toPath ? { path: toPath } : { runId: sub }, text);
    out(json ? { to: target.id } : `sent to ${target.role} ${target.id}`, json);
    return 0;
  }

  if (cmd === "swarm") {
    // `swarm [refs...] [--ready] [--max n]` queues tasks; `swarm status`; `swarm stop` clears the queue.
    if (sub === "status") { out(getSwarm(repo) ?? "no swarm in this repo", true); return 0; }
    if (sub === "stop") { const s = swarmStop(repo); out(s ? `queue cleared; ${Object.keys(s.started).length} started tasks keep running` : "no swarm", json); return 0; }
    const refs = [sub, ...rest].filter(Boolean) as string[];
    if (bool(a, "ready")) refs.push(...taskSource(repo, cfg.project).list({ status: "ready" }).map((t) => t.ref));
    if (!refs.length) throw new Error("swarm needs task refs or --ready");
    const s = swarmAdd(repo, refs, { max: flag(a, "max") ? Number(flag(a, "max")) : undefined, origin: parseOrigin(flag(a, "origin")) });
    watch();
    out(json ? s : `${s.queue.length} queued, at most ${s.max} at a time: ${s.queue.join(", ")}`, json);
    return 0;
  }

  if (cmd === "audit") {
    // `audit [--days 7] [--tell] [--propose]`: where the time and rounds went; repeated review findings.
    const sinceMs = Number(flag(a, "days") ?? 7) * 24 * 3600 * 1000;
    const text = renderAudit(repo, sinceMs);
    const file = saveAudit(repo, text);
    const proposals = bool(a, "propose") ? proposeRules(repo, sinceMs) : [];
    if (bool(a, "tell") || proposals.length) {
      const summary = text.split("\n").slice(2, 4).join(" ");
      const page = makePage(repo, { answer: `Weekly audit: ${summary}`, decisions: proposals.map((q) => q.id), beforeAfter: [], links: [file] });
      await deliver(repo, ctx().runtime, { kind: proposals.length ? "tell" : "digest", pageId: page.id, text: renderPage(repo, page, cmdName) });
    }
    console.log(text);
    console.log(`\nSaved: ${file}${proposals.length ? `; ${proposals.length} proposal(s) sent as one page` : ""}`);
    return 0;
  }

  if (cmd === "decider") {
    // `decider` reports; `decider on|live|shadow|off` switches the mode; `decider provider jev|openai|gemini [--model m]`.
    const show = (j: ReturnType<typeof deciderSettings>): string => `decision model: ${j.provider} (${j.model}), mode ${j.mode}, threshold ${j.threshold}, key ${j.key ? "set" : `missing: put it in ${j.keyFile}`}`;
    const modes: Record<string, "live" | "shadow" | "off"> = { on: "live", live: "live", shadow: "shadow", off: "off" };
    if (sub && sub in modes) { out(show(setDecider(cfg, { mode: modes[sub] })), json); return 0; }
    if (sub === "provider") {
      const p = rest[0];
      if (!p || !(p in PROVIDERS)) throw new Error(`decider provider <${Object.keys(PROVIDERS).join("|")}> [--model m] [--key-file f]`);
      out(show(setDecider(cfg, { provider: p as keyof typeof PROVIDERS, model: flag(a, "model"), keyFile: flag(a, "key-file") })), json);
      return 0;
    }
    if (sub === "threshold") { const t = Number(rest[0]); if (!(t > 0 && t <= 1)) throw new Error("decider threshold <0..1>"); out(show(setDecider(cfg, { threshold: t })), json); return 0; }
    if (sub) throw new Error("decider [on|shadow|off | provider <p> | threshold <t>]");
    console.log(`${show(deciderSettings(cfg))}\n\n${shadowReport(repo)}`);
    return 0;
  }

  if (cmd === "show-ask") { out(getAsk(repo, sub ?? ""), true); return 0; }

  console.error(`unknown command: ${a._.join(" ")}\n\n${USAGE}`);
  return 2;
}

// Static awareness (docs/design/factory.md §3.5): what is possible right now, fetched on demand.
// Never includes the decision model's key itself, only whether there is one.
export async function capabilities(repo: string, cfg: Config, runtime: () => RuntimeImpl) {
  const p = cfg.project;
  const reach = await (async () => { try { return await runtime().reachable(); } catch (e) { return { ok: false, why: (e as Error).message }; } })();
  const models = listTemplates(repo).map((t) => {
    try {
      const m = resolveModel(p, { runtime: p.runtime, role: t.role, templateClass: t.model });
      return { template: t.name, class: t.model, model: `${m.provider}/${m.model}`, source: m.source };
    } catch (e) { return { template: t.name, class: t.model, model: "none", source: (e as Error).message }; }
  });
  const runs = listRuns(repo);
  const freeMb = availableMb();
  const j = deciderSettings(cfg);
  return {
    version: toolVersion(),
    repo,
    runtime: { name: p.runtime, reachable: reach.ok, why: reach.why },
    models,
    memory: { freeMb, minFreeMb: p.minFreeMb, canStart: freeMb >= p.minFreeMb },
    runs: { live: runs.filter((r) => !TERMINAL.includes(r.state) && r.state !== "queued").length, queued: runs.filter((r) => r.state === "queued").length },
    maxDepth: p.maxDepth,
    tools: p.tools,
    tasks: p.tasks,
    forge: p.forge,
    merge: p.merge,
    mergeRules: p.mergeRules ?? [],
    decider: { provider: j.provider, keyConfigured: Boolean(j.key), mode: j.mode, model: j.model, threshold: j.threshold },
  };
}

const entry = (() => { try { return realpathSync(process.argv[1] ?? ""); } catch { return ""; } })();
if (entry && import.meta.url === `file://${entry}`) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (e) => { console.error(`0xagent: ${(e as Error).message}`); process.exitCode = 1; },
  );
}
