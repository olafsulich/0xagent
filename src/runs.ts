// Runs: start, finish, stop and watch Worker sessions (docs/design/factory.md §3, §5).
// A run is one session from one template. 0xagent owns its lifecycle: it starts it when memory
// allows, notices when it ends without `finish`, tells its parent, and frees what it left running.
import { spawn as spawnProcess, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveModel, stateDir } from "./config.ts";
import type { Config, ModelClass, Runtime as RuntimeName } from "./config.ts";
import { appendJsonl, readJson, writeJson } from "./fsx.ts";
import { availableMb, cpuPressureSome60, kill, ownedBy, processes } from "./resources.ts";
import type { Proc } from "./resources.ts";
import type { InputKind, Runtime, SessionEvent, SessionStatus } from "./runtime.ts";
import { emit, getRun, listAsks, listRuns, newId, now, patchRun, runsDir, saveRun, setRunState, stamp, stampWait, TERMINAL } from "./store.ts";
import type { Run, Starter } from "./store.ts";
import { assemble, loadTemplate, narrow, render } from "./templates.ts";
import { getWorkspace, removeWorkspace } from "./workspace.ts";
import type { Forge } from "./forge.ts";
import { checkPrs, getPr, hasOpenPr } from "./pipeline.ts";
import { parseTaskPaths, taskSource } from "./tasks.ts";
import { deliver, stall, warnCredential } from "./delivery.ts";
import { swarmTick } from "./swarm.ts";
import { autoStartTick } from "./autostart.ts";

export interface Ctx {
  main: string; // the primary worktree; all state lives under its .0xagent/
  cfg: Config;
  runtime: Runtime;
  memMb?: () => number;
  cpuPct?: () => number | null; // CPU pressure some avg60; null = unknown (never blocks)
  procs?: () => Proc[];
  forge?: Forge | null;
}

const live = (r: Run): boolean => !TERMINAL.includes(r.state);
const command = (ctx: Ctx): string => ctx.cfg.user.command ?? "0xagent";
export const runDir = (main: string, id: string): string => join(runsDir(main), id);
const threadFile = (main: string, threadId: string): string => join(stateDir(main), "threads", `${threadId}.json`);

export function runForThread(main: string, threadId: string | undefined): string | null {
  if (!threadId) return null;
  return readJson<{ runId?: string }>(threadFile(main, threadId), {}).runId ?? null;
}

// The run the caller is: --run, then OXAGENT_RUN, then the T3 thread it runs in.
export function currentRunId(main: string, explicit?: string, source: NodeJS.ProcessEnv = process.env): string | null {
  return explicit ?? source.OXAGENT_RUN ?? runForThread(main, source.T3CODE_THREAD_ID);
}

// ---- claimed paths ----

export function globToRegExp(glob: string): RegExp {
  const g = glob.replace(/^\.\//, "");
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*" && g[i + 1] === "*") {
      // `**/` is zero or more whole directories; a trailing or inner `**` is anything.
      if (g[i + 2] === "/") { re += "(?:.*/)?"; i += 2; } else { re += ".*"; i++; }
    }
    else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  if (g.endsWith("/")) re += ".*";
  return new RegExp(`^${re}$`);
}

export const claimed = (claims: string[], relPath: string): boolean => claims.some((c) => globToRegExp(c).test(relPath));

// The fixed part of a glob: what comes before its first wildcard.
const fixedPart = (g: string): string => g.replace(/^\.\//, "").split(/[*?]/)[0];

// Conservative: two claims overlap when the fixed part of one (before any wildcard) starts the other.
export function claimsOverlap(a: string, b: string): boolean {
  const fa = fixedPart(a), fb = fixedPart(b);
  return fa.startsWith(fb) || fb.startsWith(fa);
}

// A claim wholly inside `claimIgnorePaths` is noise: whatever it overlaps lies inside it, so it is ignored too.
// The claim is matched as written: a file claim by its path, a glob claim by its text.
export const claimIgnored = (ignore: string[], claim: string): boolean => ignore.length > 0 && claimed(ignore, claim.replace(/^\.\//, ""));

// What a claim means to collide on when its task declares `Paths:`: the part of the declared Paths it
// covers (the narrower glob of each pair). A claim that touches none of them is out of declaration and
// stays as written; so does every claim of a task that declares nothing.
export function effectiveClaims(claim: string, declared: string[]): string[] {
  const inside = declared.filter((p) => claimsOverlap(claim, p));
  if (!inside.length) return [claim];
  return inside.map((p) => (fixedPart(p).length >= fixedPart(claim).length ? p : claim));
}

// The claim pairs of two tasks that collide, after claimIgnorePaths and each task's declared Paths.
export function crossTaskHits(a: { claims: string[]; declared: string[] }, b: { claims: string[]; declared: string[] }, ignore: string[] = []): string[] {
  const hits: string[] = [];
  for (const c of a.claims.filter((c) => !claimIgnored(ignore, c))) {
    for (const x of b.claims.filter((x) => !claimIgnored(ignore, x))) {
      if (!claimsOverlap(c, x)) continue;
      if (effectiveClaims(c, a.declared).some((e) => effectiveClaims(x, b.declared).some((f) => claimsOverlap(e, f)))) hits.push(`${c} ~ ${x}`);
    }
  }
  return hits;
}

// ---- pushed awareness (§3.5): what else is running, pushed at start and when claims collide ----

const claimsOf = (r: Run): string => (r.claims.length ? r.claims.join(", ") : "no paths");

// A lead sees the other running tasks roughly; a Worker sees its peers in the same task in detail.
export function awareness(main: string, workspace: string, depth: number): string {
  const others = listRuns(main).filter((r) => live(r));
  if (depth === 1) {
    const tasks = new Map<string, Run[]>();
    for (const r of others.filter((r) => r.workspace !== workspace)) tasks.set(r.taskRef ?? r.workspace ?? "?", [...(tasks.get(r.taskRef ?? r.workspace ?? "?") ?? []), r]);
    if (!tasks.size) return "Other tasks running in this repo: none.";
    return `Other tasks running in this repo (keep your claims clear of theirs; 0xagent tells you if they collide): ${[...tasks].map(([t, rs]) => `${t} (${rs.length} run${rs.length > 1 ? "s" : ""}; claims ${[...new Set(rs.flatMap((r) => r.claims))].join(", ") || "none yet"})`).join("; ")}.`;
  }
  const peers = others.filter((r) => r.workspace === workspace && r.depth > 1);
  return peers.length ? `Peers in this task: ${peers.map((r) => `${r.role} ${r.id} (${r.state}; claims ${claimsOf(r)})`).join("; ")}. A path outside your claims belongs to its holder: ask your lead.` : "Peers in this task: none yet.";
}

// The Paths a task declares in its file; none when it declares none or its source cannot be read now.
function declaredPaths(ctx: Ctx, taskRef: string | undefined): string[] {
  if (!taskRef) return [];
  try { return parseTaskPaths(taskSource(ctx.main, ctx.cfg.project).get(taskRef).body); } catch { return []; }
}

// A new claim that overlaps another task's live claim: both leads hear about it once, by message. Claims
// inside claimIgnorePaths never count; a task that declares Paths collides only where its claims meet them.
async function warnOverlaps(ctx: Ctx, run: Run): Promise<void> {
  const { main } = ctx;
  if (!run.claims.length) return;
  const ignore = ctx.cfg.project.claimIgnorePaths;
  const leadOf = (ws?: string): Run | undefined => listRuns(main).find((r) => r.workspace === ws && r.depth === 1 && live(r));
  const declared = new Map<string, string[]>();
  const paths = (ref: string | undefined): string[] => { const k = ref ?? ""; if (!declared.has(k)) declared.set(k, declaredPaths(ctx, ref)); return declared.get(k)!; };
  for (const other of listRuns(main).filter((r) => live(r) && r.workspace !== run.workspace && r.claims.length)) {
    // The task files are read only when a raw overlap needs judging.
    const raw = crossTaskHits({ claims: run.claims, declared: [] }, { claims: other.claims, declared: [] }, ignore);
    if (!raw.length) continue;
    const hit = crossTaskHits({ claims: run.claims, declared: paths(run.taskRef) }, { claims: other.claims, declared: paths(other.taskRef) }, ignore);
    if (!hit.length) continue;
    emit(main, { type: "claims.overlap", runId: run.id, taskRef: run.taskRef, data: { other: other.id, otherTask: other.taskRef, hit } });
    const text = `[0xagent] Claims collide across tasks: ${run.taskRef}'s ${run.role} ${run.id} and ${other.taskRef}'s ${other.role} ${other.id} (${hit.join("; ")}). Agree who changes what before both edit those paths; the later PR merges the earlier one in.`;
    for (const l of [leadOf(run.workspace), leadOf(other.workspace)]) if (l?.handle) await ctx.runtime.send(l.handle, text, "queue").catch(() => {});
  }
}

// ---- channels (§3.1): parent and child always; Team peers in the same task when both were started --team ----

export async function message(ctx: Ctx, fromId: string, to: { runId?: string; path?: string }, text: string): Promise<Run> {
  const { main } = ctx;
  const from = getRun(main, fromId);
  let target: Run | undefined;
  if (to.runId) target = getRun(main, to.runId);
  else if (to.path) {
    target = listRuns(main).find((r) => live(r) && r.workspace === from.workspace && r.id !== from.id && claimed(r.claims, to.path!));
    if (!target) throw new Error(`no live run in this task claims ${to.path}; ask your lead`);
  }
  if (!target) throw new Error("message needs a run id or --to-claim <path>");
  const family = target.id === from.parentId || target.parentId === from.id;
  const peers = Boolean(from.team && target.team && from.workspace === target.workspace);
  if (!family && !peers) throw new Error(`run ${target.id} is not your parent, your child or a Team peer; go through your lead`);
  if (!live(target) || !target.handle) throw new Error(`run ${target.id} is ${target.state}`);
  const r = await ctx.runtime.send(target.handle, `[0xagent] From ${from.role} ${from.id}: ${text}\n(Reply with \`${command(ctx)} message ${from.id} "<text>"\`.)`, "queue");
  if (!r.delivered) throw new Error(`not delivered: ${r.error ?? "unknown"}`);
  saveRun(main, { ...getRun(main, target.id), resting: undefined, nudged: false }); // a fresh turn
  emit(main, { type: "run.message", runId: from.id, taskRef: from.taskRef, data: { to: target.id, peers } });
  return target;
}

// ---- spawn ----

export interface SpawnOpts {
  template: string;
  handoff: string;
  parentId?: string;
  taskRef?: string;
  workspace?: string;
  claims?: string[];
  modelClass?: ModelClass;
  budget?: number; // required for a lead under a lead (a sub-lead)
  team?: boolean; // may message the task's other Team members directly
  startedBy: Starter;
  byKernel?: boolean; // 0xagent itself starts it under this parent (a reviewer): the parent's Can does not apply
}

export async function spawn(ctx: Ctx, o: SpawnOpts): Promise<Run> {
  const { main, cfg } = ctx;
  const t = loadTemplate(main, o.template);
  const parent = o.parentId ? getRun(main, o.parentId) : undefined;
  if (parent) {
    if (!live(parent)) throw new Error(`run ${parent.id} is ${parent.state}; it cannot start Workers`);
  }
  if (parent && !o.byKernel) {
    const pt = loadTemplate(main, parent.template);
    if (!pt.can.includes("spawn")) throw new Error(`a ${pt.name} cannot start Workers`);
    const n = narrow(pt, t);
    if (!n.ok) throw new Error(`a ${pt.name} cannot start a ${t.name}: it would widen ${n.widened.join(", ")}`);
  }
  const depth = parent ? parent.depth + 1 : 1;
  // The light template is a whole task's only agent, started by `task start`; it never works under a lead.
  if (t.role === "light" && depth > 1) throw new Error(`a light run owns a whole light task and is never a Worker. To send a fix to a builder that ended, use \`${command(ctx)} resume <run-id> --handoff ...\`; otherwise spawn a builder`);
  if (depth > cfg.project.maxDepth) throw new Error(`depth ${depth} is over maxDepth ${cfg.project.maxDepth}`);
  // A sub-lead owns one area of the task with a fixed number of Workers (§3.2 spawn rules).
  if (t.can.includes("spawn") && t.role === "lead" && depth > 1 && !(o.budget && o.budget > 0)) throw new Error("a lead under a lead is a sub-lead: give it --budget <number of Workers it may start>");
  if (parent?.budget !== undefined) {
    const used = listRuns(main).filter((r) => r.parentId === parent.id).length;
    if (used >= parent.budget) {
      emit(main, { type: "budget.exhausted", runId: parent.id, taskRef: parent.taskRef, data: { budget: parent.budget } });
      const top = listRuns(main).find((r) => r.id === parent.parentId);
      if (top?.handle && live(top)) await ctx.runtime.send(top.handle, `[0xagent] Sub-lead ${parent.id} used its budget of ${parent.budget} Workers and asked for another.`, "queue").catch(() => {});
      throw new Error(`your budget of ${parent.budget} Workers is used up; finish with what you have, or tell your lead what more you need`);
    }
  }
  const taskRef = o.taskRef ?? parent?.taskRef;
  const wsKey = o.workspace ?? parent?.workspace;
  const ws = wsKey ? getWorkspace(main, wsKey) : null;
  if (!ws) throw new Error("a run needs a task workspace: start one with `task start <ref>`");

  const claims = o.claims ?? [];
  if (t.can.includes("write")) {
    if (!claims.length) throw new Error(`a ${t.name} edits files, so it needs at least one --claim path`);
    for (const other of listRuns(main).filter((r) => live(r) && r.workspace === ws.key)) {
      for (const c of claims) {
        const hit = other.claims.find((x) => claimsOverlap(c, x));
        if (hit) throw new Error(`claim ${c} overlaps ${hit}, held by run ${other.id} (${other.role})`);
      }
    }
  }

  const runtime = cfg.project.runtime as RuntimeName;
  const m = resolveModel(cfg.project, { runtime, role: t.role, templateClass: t.model, parentClass: o.modelClass });
  const id = newId("r");
  const tasks = cfg.project.tasks;
  const notes = tasks.source === "files" && tasks.writes === "branch"
    ? [`0xagent itself moves this task on the branch: the "active" commit, the task file's Status and Result, and the regenerated ${tasks.dir}/ index. They are intended, so leave them alone and do not count them against the change.`]
    : [];
  notes.push(awareness(main, ws.key, depth));
  if (o.team) notes.push(`You are in a Team: talk to a peer directly with \`${command(ctx)} message <run-id> "<text>"\`, or to whoever claims a path with \`--to-claim <path>\`. Agree on shared interfaces before you build on them.`);
  const layers = assemble(main, t, { runId: id, taskRef, parentRunId: parent?.id, depth, repo: main, worktree: ws.worktree, command: command(ctx), notes }, o.handoff);
  mkdirSync(runDir(main, id), { recursive: true });
  writeFileSync(join(runDir(main, id), "prompt.md"), render(layers));
  const run: Run = {
    id, template: t.name, role: t.role, modelClass: o.modelClass ?? t.model, taskRef, parentId: parent?.id, depth,
    state: "queued", stamp: stamp(layers, { runtime, provider: m.provider, model: m.model, source: m.source }, o.startedBy),
    claims, workspace: ws.key, created: now(), updated: now(),
    ...(o.budget ? { budget: o.budget } : {}), ...(o.team ? { team: true } : {}),
  };
  saveRun(main, run);
  emit(main, { type: "run.spawned", runId: id, taskRef, data: { template: t.name, parentId: parent?.id, depth, claims, model: `${m.provider}/${m.model}` } });
  await warnOverlaps(ctx, run);
  return tryStart(ctx, run);
}

// The CPU gate: the measured pressure and the ceiling when a start must wait, else null. It never fails anything.
export function cpuBlock(ctx: Ctx): { some60: number; max: number } | null {
  const max = ctx.cfg.project.maxCpuPressureSome60;
  if (!max) return null; // 0 or null: off
  const some60 = (ctx.cpuPct ?? cpuPressureSome60)();
  return some60 !== null && some60 >= max ? { some60, max } : null;
}

// Starts a queued run when there is memory (and, for a task's lead, CPU) for it; otherwise leaves it queued for `watch`.
// CPU pressure holds only new leads (depth 1): a Worker belongs to a lead already running, which may be waiting on it.
export async function tryStart(ctx: Ctx, run: Run): Promise<Run> {
  const { main } = ctx;
  const busy = run.depth === 1 ? cpuBlock(ctx) : null;
  if (!busy && run.cpuWait) run = patchRun(main, run.id, () => ({ cpuWait: undefined })); // the wait is over: the next one is told again
  const free = (ctx.memMb ?? availableMb)();
  if (free < ctx.cfg.project.minFreeMb) {
    emit(main, { type: "run.waiting-for-memory", runId: run.id, taskRef: run.taskRef, data: { freeMb: free, needMb: ctx.cfg.project.minFreeMb } });
    return run;
  }
  if (busy) {
    if (run.cpuWait) return run; // told already; the run waits for a later tick
    emit(main, { type: "run.waiting-for-cpu", runId: run.id, taskRef: run.taskRef, data: busy });
    return patchRun(main, run.id, () => ({ cpuWait: now() }));
  }
  const ws = getWorkspace(main, run.workspace ?? "");
  if (!ws?.projectId) return setRunState(main, run.id, "failed", { result: `workspace ${run.workspace} has no ${ctx.runtime.name} project` });
  setRunState(main, run.id, "starting", { cpuWait: undefined });
  try {
    const h = await ctx.runtime.start({
      projectId: ws.projectId,
      title: `${run.role}${run.taskRef ? ` · ${run.taskRef}` : ""}`,
      provider: run.stamp.provider,
      model: run.stamp.model,
      prompt: readFileSync(join(runDir(main, run.id), "prompt.md"), "utf8"),
      requestKey: run.id,
    });
    writeJson(threadFile(main, h.threadId), { runId: run.id });
    return setRunState(main, run.id, "working", { handle: h });
  } catch (e) {
    return setRunState(main, run.id, "failed", { result: `could not start: ${(e as Error).message}` });
  }
}

// ---- finish / stop ----

const BRIEF = 600;

export async function finish(ctx: Ctx, runId: string, status: "done" | "failed", summary: string, verdict?: "pass" | "fail"): Promise<Run> {
  const { main } = ctx;
  const before = getRun(main, runId);
  // A run 0xagent marked failed from its session's state (not from its own finish) may still finish:
  // the session may have been restarted and carried on.
  const revived = before.state === "failed" && !String(before.result ?? "").endsWith("result.md");
  if (!live(before) && !revived) throw new Error(`run ${runId} is already ${before.state}`);
  if (status === "done" && before.depth === 1 && hasOpenPr(main, before.workspace)) {
    throw new Error("your PR is open, so the task is not done yet: end your turn instead. 0xagent wakes you on red CI or a conflict and closes the task when the PR merges. Use `finish --failed` only to give the task up.");
  }
  const file = join(runDir(main, runId), "result.md");
  writeFileSync(file, `${summary.trim()}\n`);
  if ((before.role === "verifier" || before.role === "reviewer") && status === "done" && !verdict) throw new Error(`a ${before.role} finishes with --verdict pass or --verdict fail`);
  const run = setRunState(main, runId, status, { result: file, ...(verdict ? { verdict } : {}) });
  emit(main, { type: "worker.finished", runId, taskRef: run.taskRef, data: { status, role: run.role } });
  await report(ctx, run, summary);
  await wakePeers(ctx, run);
  if (run.depth === 1 && run.taskRef && !getPr(main, run.workspace ?? "")) await endTaskWithoutPr(ctx, run, status, summary);
  return run;
}

// A task whose lead (or planner) ends without a PR: a plan that became tasks, or work given up. The
// task source hears the outcome; a done task's worktree goes, a failed one stays for Olaf to read.
async function endTaskWithoutPr(ctx: Ctx, run: Run, status: "done" | "failed", summary: string): Promise<void> {
  const { main, cfg } = ctx;
  const others = listRuns(main).filter((r) => r.workspace === run.workspace && r.id !== run.id);
  // A lead 0xagent gave up on can still finish after another has taken the task over. The task, its
  // worktree and its runs are then the newer lead's: only what this one started is stopped.
  const newer = others.find((r) => r.depth === 1 && (live(r) || (r.handle && r.created > run.created)));
  if (newer) {
    for (const c of others.filter((r) => r.parentId === run.id)) await stop(ctx, c.id, `its ${run.role} finished`);
    emit(main, { type: "task.end-skipped", runId: run.id, taskRef: run.taskRef, data: { status, newer: newer.id } });
    return;
  }
  for (const r of others.filter(live)) await stop(ctx, r.id, `the task's ${run.role} finished`);
  try { taskSource(main, cfg.project).finish(run.taskRef!, { status, summary: summary.slice(0, 2000) }); }
  catch (e) { emit(main, { type: "task.finish-failed", taskRef: run.taskRef, data: { error: (e as Error).message } }); }
  emit(main, { type: status === "done" ? "task.done" : "task.failed", runId: run.id, taskRef: run.taskRef, data: { summary: summary.slice(0, 300), pr: null } });
  const ws = getWorkspace(main, run.workspace ?? "");
  if (status === "done" && ws) {
    try { removeWorkspace(main, ws); } catch (e) { emit(main, { type: "workspace.kept", taskRef: run.taskRef, data: { error: (e as Error).message } }); }
    if (ws.projectId && ctx.runtime.closeWorkspace) await ctx.runtime.closeWorkspace(ws.projectId).catch(() => {});
  }
}

// The live Team members working next to this run.
const teamPeers = (main: string, run: Run): Run[] => (run.team ? listRuns(main).filter((r) => r.team && r.id !== run.id && r.workspace === run.workspace && live(r)) : []);

// A Team member that rests while it waits for a peer hears when that peer ends.
async function wakePeers(ctx: Ctx, run: Run): Promise<void> {
  for (const p of teamPeers(ctx.main, run).filter((r) => (r.resting || r.held) && r.handle)) {
    saveRun(ctx.main, { ...p, resting: undefined, nudged: false });
    await ctx.runtime.send(p.handle!, `[0xagent] Your Team peer ${run.id} (${run.claims.join(", ") || run.role}) is ${run.state}. Result: ${run.result ?? "none"}\nGo on with your part, then run \`${command(ctx)} finish\`.`, "queue").catch(() => null);
  }
}

// The parent hears about a child's end as a queued message: status, a short summary, the file.
async function report(ctx: Ctx, run: Run, summary: string): Promise<void> {
  const { main } = ctx;
  if (!run.parentId) {
    // A lead that ended well (split its task, filed a plan's tasks) needs nothing from Olaf: digest.
    await deliver(main, ctx.runtime, { kind: run.state === "done" ? "digest" : "tell", taskRef: run.taskRef, runId: run.id, text: `${run.taskRef ?? run.id}: the ${run.role} ${run.state === "done" ? "finished" : run.state}. ${summary.slice(0, BRIEF)}` });
    return;
  }
  const parent = getRun(main, run.parentId);
  if (!parent.handle || !live(parent)) return;
  const brief = summary.length > BRIEF ? `${summary.slice(0, BRIEF)}…` : summary;
  const text = `[0xagent] Run ${run.id} (${run.role}) ${run.state}.\n${brief}\nFull result: ${run.result ?? "none"}`;
  const r = await ctx.runtime.send(parent.handle, text, "queue");
  if (!r.delivered) emit(main, { type: "report.undelivered", runId: parent.id, data: { child: run.id, error: r.error } });
}

// Interrupts a run's session: an ended run must not go on changing its worktree.
async function halt(ctx: Ctx, run: Run): Promise<boolean> {
  if (!run.handle) return false;
  try { await ctx.runtime.stop(run.handle); return true; }
  catch (e) { emit(ctx.main, { type: "run.stop-failed", runId: run.id, taskRef: run.taskRef, data: { error: (e as Error).message } }); return false; }
}

// Also reaches runs that have ended while their session goes on (T3 resumes it); their end stands.
export async function stop(ctx: Ctx, runId: string, reason: string): Promise<Run[]> {
  const { main } = ctx;
  const stopped: Run[] = [];
  for (const child of listRuns(main).filter((r) => r.parentId === runId)) stopped.push(...(await stop(ctx, child.id, `parent ${runId} stopped`)));
  const run = getRun(main, runId);
  if (!live(run)) {
    if (!run.handle) return stopped;
    const s = await ctx.runtime.status(run.handle).catch(() => null);
    if (s && s.state !== "working" && s.state !== "needs-input" && !s.backgroundAwaited) return stopped;
    if (await halt(ctx, run)) { freeResources(ctx, [run]); stopped.push(run); }
    return stopped;
  }
  await halt(ctx, run);
  freeResources(ctx, [run]);
  writeFileSync(join(runDir(main, runId), "result.md"), `stopped: ${reason}\n`);
  const ended = setRunState(main, runId, "stopped", { result: join(runDir(main, runId), "result.md") });
  stopped.push(ended);
  await wakePeers(ctx, ended);
  return stopped;
}

// ---- resume: a fix goes back to the Worker that made the change ----

// A builder sent back for a fix keeps its session, so it starts warm instead of rereading the task.
// Past this many fix rounds, or this long a session, a fresh Worker with a short handoff costs less.
export const MAX_RESUMES = 3;
export const MAX_RESUME_ITEMS = 400;

export async function resume(ctx: Ctx, leadId: string, runId: string, handoff: string): Promise<Run> {
  const { main } = ctx;
  const lead = getRun(main, leadId);
  const run = getRun(main, runId);
  const fresh = `start a fresh one with \`${command(ctx)} spawn ${run.template} --claim ...\` and a handoff that carries the fix`;
  if (run.parentId !== lead.id) throw new Error(`run ${run.id} is not your Worker; resume only your own`);
  if (!live(lead)) throw new Error(`run ${lead.id} is ${lead.state}; it cannot resume Workers`);
  if (live(run)) throw new Error(`run ${run.id} is still ${run.state}: send it the fix with \`${command(ctx)} message ${run.id} "<fix>"\``);
  if (!loadTemplate(main, run.template).can.includes("write")) throw new Error(`a ${run.role} does not change files; ${fresh}`);
  if (!run.handle) throw new Error(`run ${run.id} never had a session; ${fresh}`);
  const rounds = run.resumes ?? 0;
  if (rounds >= MAX_RESUMES) throw new Error(`run ${run.id} has had ${rounds} fix rounds, so its context is long; ${fresh}`);
  for (const other of listRuns(main).filter((r) => live(r) && r.workspace === run.workspace)) {
    const hit = run.claims.flatMap((c) => other.claims.filter((x) => claimsOverlap(c, x)));
    if (hit.length) throw new Error(`run ${run.id}'s claims overlap ${hit.join(", ")}, now held by run ${other.id} (${other.role})`);
  }
  const s = await ctx.runtime.status(run.handle).catch(() => null);
  if (!s) throw new Error(`run ${run.id}'s session cannot be read, so it may be gone; ${fresh}`);
  // A session that works on takes the fix as its next message; only one stopped at a question or prompt is refused.
  if (s.state === "needs-input") throw new Error(`run ${run.id}'s session is waiting for input; wait for it to go on`);
  if ((s.items ?? 0) > MAX_RESUME_ITEMS) throw new Error(`run ${run.id}'s session has ${s.items} items, past the context limit; ${fresh}`);
  if (run.swept) await ctx.runtime.unarchive?.(run.handle).catch(() => {});
  const text = `[0xagent] Your lead ${lead.id} sends your change back for a fix (round ${rounds + 1}). Your claims are still ${claimsOf(run)}.\n${handoff.trim()}\nFix it, prove it with the project's tools, commit, then run \`${command(ctx)} finish\` with your result again.`;
  const back = setRunState(main, run.id, "working", { resumes: rounds + 1, nudged: false, resting: undefined, swept: undefined, verdict: undefined });
  const r = await ctx.runtime.send(run.handle, text, "queue");
  if (!r.delivered) {
    setRunState(main, run.id, run.state, { resumes: rounds, swept: run.swept }, "working");
    throw new Error(`run ${run.id}'s session did not take the fix (${r.error ?? "not delivered"}); ${fresh}`);
  }
  emit(main, { type: "run.resumed", runId: run.id, taskRef: run.taskRef, data: { lead: lead.id, round: rounds + 1, items: s.items ?? null } });
  return back;
}

// ---- resources ----

// A session that is not at rest: a turn runs, it waits for input, or it ended its turn to await a command.
const busy = (s: SessionStatus | null): boolean => Boolean(s && (s.state === "working" || s.state === "needs-input" || s.backgroundAwaited));

const descendants = (main: string, id: string): Run[] => {
  const all = listRuns(main);
  const out: Run[] = [];
  for (let frontier = [id]; frontier.length;) {
    const kids = all.filter((r) => r.parentId && frontier.includes(r.parentId));
    out.push(...kids);
    frontier = kids.map((r) => r.id);
  }
  return out;
};

// Why a run's children keep it from ending or being cleaned up: one is live, or one that ended (with
// `finish`) was taken up again by its session. Null when nothing below it works.
async function workingBelow(ctx: Ctx, run: Run): Promise<string | null> {
  for (const c of descendants(ctx.main, run.id)) {
    if (live(c)) return `its ${c.role} ${c.id} is ${c.state}`;
    if (!c.handle || c.swept) continue;
    if (busy(await ctx.runtime.status(c.handle).catch(() => null))) return `the session of its ended ${c.role} ${c.id} is still working`;
  }
  return null;
}

// Kills the processes the runs started, and says whose they were and what they ran.
function freeResources(ctx: Ctx, runs: Run[]): number[] {
  const procs = (ctx.procs ?? processes)();
  const freed: number[] = [];
  for (const run of runs) {
    const mine = ownedBy(procs, { threadIds: run.handle ? [run.handle.threadId] : [], runIds: [run.id] });
    const killed = kill(mine);
    const gone = mine.filter((p) => killed.includes(p.pid));
    if (gone.length) emit(ctx.main, { type: "resources.freed", runId: run.id, taskRef: run.taskRef, data: { task: run.taskRef ?? null, pids: gone.length, commands: gone.map((p) => p.cmdline.slice(0, 200)) } });
    freed.push(...killed);
  }
  return freed;
}

// A session that cannot be read this long after its run ended is treated as gone.
const UNREADABLE_SWEEP_MS = 10 * 60 * 1000;

// Frees what ended runs left running, and archives their sessions once they are idle. A lead's
// session stays until its task closes, so Olaf can read it. The session is read first: a run whose
// session works (it took up more work after `finish`, or keeps testing), or whose Workers do, keeps
// its processes and is looked at again on the next pass. `stop` frees at once and does not come here.
export async function sweep(ctx: Ctx): Promise<{ runs: number; killed: number }> {
  const { main } = ctx;
  let n = 0, killed = 0;
  for (const run of listRuns(main).filter((r) => !live(r) && !r.swept)) {
    const s = run.handle ? await ctx.runtime.status(run.handle).catch(() => null) : null;
    if (run.handle && !s && Date.now() - Date.parse(run.updated) < UNREADABLE_SWEEP_MS) continue; // cannot tell: not now
    if (busy(s) || await workingBelow(ctx, run)) continue;
    killed += freeResources(ctx, [run]).length;
    if (run.handle && run.depth > 1) await ctx.runtime.archive(run.handle).catch(() => {});
    saveRun(main, { ...getRun(main, run.id), swept: now() });
    n++;
  }
  return { runs: n, killed };
}

// ---- watch ----

export const NUDGE = (cmd: string): string =>
  `[0xagent] Your turn ended but this run is not finished. If you are done, stop any browsers or dev servers you started and run \`${cmd} finish\` with your result. If you are waiting on another Worker or on an answer, say so in one line and end your turn. If you are waiting on Olaf or the Chief of Staff (a push turn, a go-ahead), run \`${cmd} wait "<what for>"\` and end your turn. If you are waiting on a background command, register it as awaited (T3: t3_background_wait) and end your turn.`;

export interface WatchState { cursor: unknown; reconciled: boolean; prsChecked?: number; openPrs?: number }

const OUTCOME = { settled: "completed", error: "failed", stopped: "interrupted" } as const;

// The session works again: only a run that still waits goes back to working.
const endWait = (main: string, id: string): Run => setRunState(main, id, "working", {}, "needs-input");

async function onSettled(ctx: Ctx, run: Run, outcome: string | null | undefined): Promise<void> {
  const { main } = ctx;
  if (!live(run) || !run.handle) return;
  const session = await ctx.runtime.status(run.handle).catch(() => null);
  run = getRun(main, run.id);
  if (!live(run)) return; // it finished while the status was read
  // A turn that ended waits for no input, even when input-resolved never came.
  if (run.state === "needs-input" && session && session.state !== "needs-input") run = endWait(main, run.id);
  // Not judged now: the session awaits a background command, or it works again (an interrupted turn is
  // often restarted at once), or it cannot be read and failing it could kill what it waits for.
  const awaited = Boolean(session?.backgroundAwaited);
  if (!session || awaited || session.state === "working" || session.state === "needs-input") {
    if (awaited && !run.held) emit(main, { type: "run.awaiting-background", runId: run.id, taskRef: run.taskRef });
    // A real wait earns a fresh nudge after it.
    patchRun(main, run.id, (r) => ({ held: { ...r.held, since: r.held?.since ?? now(), idle: undefined }, ...(awaited ? { resting: undefined, nudged: false } : {}) }));
    return;
  }
  // Work goes on below it: a live Worker, or an ended one whose session took up more. The run is not
  // failed or nudged now, whatever its own turn did; it is judged again while the work lasts.
  const below = await workingBelow(ctx, run);
  if (below) {
    if (!run.held && (outcome === "failed" || outcome === "interrupted")) emit(main, { type: "run.kept", runId: run.id, taskRef: run.taskRef, data: { outcome, why: below } });
    patchRun(main, run.id, (r) => ({ held: { ...r.held, since: r.held?.since ?? now(), idle: undefined, below: true } }));
    return;
  }
  if (run.held) run = patchRun(main, run.id, () => ({ held: undefined }));
  if (outcome === "failed" || outcome === "interrupted") {
    const r = setRunState(main, run.id, "failed", { result: `session ${outcome} without finish` });
    await halt(ctx, r);
    await report(ctx, r, `The session ${outcome} before the run finished.`);
    await wakePeers(ctx, r);
    return;
  }
  // A run waiting on an open ask is allowed to rest.
  if (listAsks(main, { status: "open" }).some((q) => q.runId === run.id)) return;
  if (run.depth === 1 && hasOpenPr(main, run.workspace)) return; // a lead waits for CI and the merge
  if (run.waiting) return; // it waits on Olaf; checkWaiting reports a wait that goes on too long
  // A Team member may wait for a peer that is still working. When every peer rests too, nobody would wake
  // anybody, so this one is nudged.
  if (teamPeers(main, run).some((p) => !p.resting)) { saveRun(main, { ...run, resting: now() }); return; }
  if (!run.nudged) {
    saveRun(main, { ...run, nudged: true });
    await ctx.runtime.send(run.handle, NUDGE(command(ctx)), "queue");
    emit(main, { type: "run.nudged", runId: run.id, taskRef: run.taskRef });
    return;
  }
  const r = setRunState(main, run.id, "failed", { result: "ended without finish" });
  await halt(ctx, r);
  await report(ctx, r, "The session ended twice without `finish`; 0xagent marked it failed.");
  await wakePeers(ctx, r);
}

// ---- waiting on Olaf ----

// A push turn on a shared CI runner can take hours; past this, Olaf hears once that the run still waits.
export const WAIT_STALL_MS = 4 * 60 * 60 * 1000;

export function waitOn(ctx: Ctx, runId: string, on: string): Run {
  const run = getRun(ctx.main, runId);
  if (!live(run)) throw new Error(`run ${run.id} is ${run.state}`);
  const r = patchRun(ctx.main, run.id, () => ({ waiting: { on: on.trim(), since: now() }, nudged: false }));
  emit(ctx.main, { type: "run.waiting", runId: run.id, taskRef: run.taskRef, data: { on: on.trim() } });
  return r;
}

// Olaf's words reached the run: it no longer waits, and its next idle turn is judged as usual.
export const endWaitOnOlaf = (main: string, runId: string): void => { patchRun(main, runId, () => ({ waiting: undefined, nudged: false })); };

async function checkWaiting(ctx: Ctx): Promise<void> {
  const { main } = ctx;
  for (const r of listRuns(main).filter((r) => live(r) && r.waiting && !r.waiting.told)) {
    const waited = Date.now() - Date.parse(r.waiting!.since);
    if (waited <= WAIT_STALL_MS) continue;
    const cur = patchRun(main, r.id, (x) => (x.waiting ? { waiting: { ...x.waiting, told: now() } } : {})); // before sending: never twice
    if (!cur.waiting?.told) continue;
    await stall(main, ctx.runtime, { taskRef: r.taskRef, runId: r.id, text: `${r.taskRef ?? r.id}: the ${r.role} ${r.id} has been waiting ${Math.floor(waited / 3600000)} h on: ${r.waiting!.on}. Steer it (\`${command(ctx)} steer ${r.id} "<go-ahead>"\`) or stop it.${r.handle?.link ? ` Thread: ${r.handle.link}` : ""}` }, { since: r.waiting!.since, kind: "waiting" });
  }
}

// A run the watcher marked failed (its turns ended without finish) whose session is still there can be
// brought back by Olaf's words, unless a newer lead has taken its task over.
export function revivable(main: string, run: Run): string | null {
  if (run.state !== "failed") return `run ${run.id} has ended (${run.state})`;
  if (!run.handle) return `run ${run.id} never had a session`;
  if (!/without finish/.test(String(run.result ?? ""))) return `run ${run.id} failed by its own finish`;
  const newer = listRuns(main).find((r) => r.id !== run.id && r.workspace === run.workspace && r.depth === run.depth && r.created > run.created && (live(r) || r.state === "done"));
  if (run.depth === 1 && newer) return `run ${newer.id} has taken the task over`;
  return null;
}

export function revive(ctx: Ctx, run: Run, why: string): Run {
  const r = setRunState(ctx.main, run.id, "working", { nudged: false, held: undefined, waiting: undefined, swept: undefined, result: undefined }, "failed");
  emit(ctx.main, { type: "run.revived", runId: run.id, taskRef: run.taskRef, data: { why } });
  return r;
}

// A run that has waited for input this long is a stall: Olaf hears of it once per wait. A permission
// prompt comes sooner: a headless run cannot get past it on its own.
export const STALL_MS = 15 * 60 * 1000;
export const PROMPT_STALL_MS = 2 * 60 * 1000;

// What the wait is on, kept on the run for `status`. Null when the runtime cannot tell right now.
async function classifyWait(ctx: Ctx, r: Run, was: InputKind | undefined): Promise<InputKind | null> {
  const kind = (await ctx.runtime.inputKind?.(r.handle!).catch(() => null)) ?? null;
  if (kind && kind !== was && stampWait(ctx.main, r.id, { kind }) && kind === "permission") emit(ctx.main, { type: "run.permission-prompt", runId: r.id, taskRef: r.taskRef, data: { runtimeMode: r.handle!.runtimeMode } });
  return kind;
}

async function stallText(ctx: Ctx, r: Run, kind: InputKind | null, minutes: number, link: string | null | undefined): Promise<string> {
  const who = `${r.taskRef ?? r.id}: the ${r.role} ${r.id}`;
  const thread = link ? ` Thread: ${link}` : "";
  if (kind !== "permission") return `${who} has been waiting for input for ${minutes} minutes.${thread}`;
  const mode = r.handle!.runtimeMode ?? (await ctx.runtime.credential?.().catch(() => null))?.ceiling;
  const hint = mode === "approval-required" ? ` It runs in approval-required: run \`${command(ctx)} t3 login\`, then stop it and start it again.` : "";
  return `${who} has been stopped at a T3 permission prompt for ${minutes} minutes. Approve it in T3 Code.${hint}${thread}`;
}

async function checkStalls(ctx: Ctx): Promise<void> {
  const { main } = ctx;
  for (const r of listRuns(main).filter((r) => r.state === "needs-input" && r.handle)) {
    const wait = r.inputWait ?? stampWait(main, r.id)?.inputWait;
    if (!wait) continue; // it ended since it was listed
    const waited = Date.now() - Date.parse(wait.since);
    const kind = wait.told ? null : await classifyWait(ctx, r, wait.kind);
    if (!wait.told && waited <= (kind === "permission" ? PROMPT_STALL_MS : STALL_MS)) continue;
    // input-resolved can be missed, also after the alert: only a session that still waits is a stall.
    // An unreadable one counts, and leaves a told wait as it is.
    const s = await ctx.runtime.status(r.handle!).catch(() => null);
    if (s && s.state !== "needs-input") {
      const back = endWait(main, r.id);
      if (s.state !== "working") await onSettled(ctx, back, OUTCOME[s.state]);
      continue;
    }
    if (wait.told) continue;
    const cur = stampWait(main, r.id, { told: now() }); // before sending: never twice
    if (!cur) continue; // it finished while the status was read
    const link = s?.link ?? cur.handle?.link;
    const text = await stallText(ctx, cur, kind, Math.floor(waited / 60000), link);
    await stall(main, ctx.runtime, { taskRef: r.taskRef, runId: r.id, text }, { since: wait.since, ...(kind ? { kind } : {}) });
  }
}

// A pre-push gate takes about 18 minutes. 45 leaves room for a slow or repeated one; a command awaited
// longer than that, counted from when the run came to rest, has probably hung.
export const BACKGROUND_STALL_MS = 45 * 60 * 1000;
// Between a command's end and the turn T3 starts for it, the session reads as idle with nothing awaited.
const WAKE_GRACE_MS = 60 * 1000;

// Runs that onSettled did not judge. No further event may come for them, so they are read every tick.
async function checkHeld(ctx: Ctx): Promise<void> {
  const { main } = ctx;
  for (const r of listRuns(main).filter((r) => r.state === "working" && r.held && r.handle)) {
    const s = await ctx.runtime.status(r.handle!).catch(() => null);
    const cur = getRun(main, r.id); // it may have changed while the status was read
    if (cur.state !== "working" || !cur.held) continue;
    if (s?.state === "needs-input") setRunState(main, r.id, "needs-input", {}, "working"); // checkStalls takes it from here
    else if (!s || s.backgroundAwaited) {
      const waited = Date.now() - Date.parse(cur.held.since);
      const due = !cur.held.told && waited > BACKGROUND_STALL_MS;
      patchRun(main, r.id, (x) => ({ held: { ...x.held!, idle: undefined, ...(due ? { told: now() } : {}) } })); // before sending: never twice
      if (!due) continue;
      const link = s?.link ?? cur.handle?.link;
      const what = s ? "has been waiting on a background command for" : "ended its turn and its session has not been readable for";
      const text = `${r.taskRef ?? r.id}: the ${r.role} ${r.id} ${what} ${Math.floor(waited / 60000)} minutes.${link ? ` Thread: ${link}` : ""}`;
      await stall(main, ctx.runtime, { taskRef: r.taskRef, runId: r.id, text }, { since: cur.held.since, kind: "background" });
    } else if (s.state === "working") patchRun(main, r.id, () => ({ held: undefined }));
    else if (cur.held.below) {
      // Held for work below it: the grace for its own session to wake starts when the last Worker rests,
      // not while the Worker still works (a report sent at the Worker's end needs time to start a turn).
      const still = await workingBelow(ctx, cur);
      patchRun(main, r.id, (x) => (x.held ? { held: { ...x.held, ...(still ? { idle: undefined } : { below: undefined, idle: now() }) } } : {}));
    }
    else if (!cur.held.idle) patchRun(main, r.id, (x) => ({ held: { ...x.held!, idle: now() } }));
    else if (Date.now() - Date.parse(cur.held.idle) >= WAKE_GRACE_MS) await onSettled(ctx, cur, OUTCOME[s.state]);
  }
}

export async function watchOnce(ctx: Ctx, w: WatchState, timeoutMs = 20000): Promise<{ live: number; queued: number }> {
  const { main } = ctx;
  const active = (): Run[] => listRuns(main).filter((r) => live(r) && r.handle && r.state !== "queued");
  const byThread = (id: string): Run | undefined => active().find((r) => r.handle?.threadId === id);

  await warnCredential(main, ctx.runtime).catch(() => {});

  // On the first tick, catch up on sessions that settled while nothing was watching.
  if (!w.reconciled) {
    w.reconciled = true;
    for (const r of active()) {
      const s = await ctx.runtime.status(r.handle!).catch(() => null);
      const cur = getRun(main, r.id); // it may have finished while the status was read
      if (!s || !live(cur)) continue;
      if (s.state === "needs-input") setRunState(main, r.id, "needs-input");
      else if (s.state === "working") endWait(main, r.id);
      else if (!cur.held) await onSettled(ctx, cur, OUTCOME[s.state]); // checkHeld judges a held run
    }
  }

  const threads = active().map((r) => r.handle!.threadId);
  if (threads.length) {
    // With the runtime down the tick ends here, and a wait must still be told.
    const { events, cursor } = await ctx.runtime.events(threads, w.cursor, timeoutMs).catch(async (e) => { await checkStalls(ctx); throw e; });
    w.cursor = cursor;
    for (const e of events as SessionEvent[]) {
      const r = byThread(e.threadId);
      if (!r) continue;
      if (e.name === "needs-input") setRunState(main, r.id, "needs-input");
      else if (e.name === "input-resolved" && r.state === "needs-input") setRunState(main, r.id, "working");
      else if (e.name === "settled") await onSettled(ctx, getRun(main, r.id), e.outcome);
    }
  }

  await checkStalls(ctx); // after the events, so a turn they settle is not handled twice
  await checkHeld(ctx);
  await checkWaiting(ctx);

  for (const q of listRuns(main).filter((r) => r.state === "queued")) {
    const r = await tryStart(ctx, q);
    // No memory is global, so the order is kept: nothing behind it can start either. A lead held by CPU
    // alone is skipped: a Worker behind it is not CPU-gated, and later leads read the same pressure.
    if (r.state === "queued" && (ctx.memMb ?? availableMb)() < ctx.cfg.project.minFreeMb) break;
  }
  await sweep(ctx);
  const swarmWaiting = await swarmTick(ctx).catch((e) => { emit(main, { type: "swarm.error", data: { error: (e as Error).message } }); return 0; });
  const openPrs = ctx.forge && Date.now() - (w.prsChecked ?? 0) > 45000 ? ((w.prsChecked = Date.now()), (w.openPrs = await checkPrs(ctx, ctx.forge))) : w.openPrs ?? 0;
  // After checkPrs: a merge is what makes a prerequisite done, and the watcher may exit right after the last one.
  const autoWaiting = await autoStartTick(ctx).catch((e) => { emit(main, { type: "autostart.error", data: { error: (e as Error).message } }); return 0; });
  const all = listRuns(main);
  return { live: all.filter((r) => live(r) && r.state !== "queued").length + openPrs, queued: all.filter((r) => r.state === "queued").length + swarmWaiting + autoWaiting };
}

// ---- the background watcher ----

const pidFile = (main: string): string => join(stateDir(main), "watch.pid");

export function watcherAlive(main: string): number | null {
  const pid = Number(readJson<{ pid?: number }>(pidFile(main), {}).pid);
  if (!pid) return null;
  try { process.kill(pid, 0); return pid; } catch { return null; }
}

// T3 runs each agent session in its own systemd scope and kills everything in it when the session ends,
// detached or not. The watcher outlives the session that started it, so it gets a scope of its own.
// Without a systemd user manager (macOS, a container) it is only detached.
export function ownScope(probe: (cmd: string, args: string[]) => boolean = (c, a) => spawnSync(c, a, { stdio: "ignore", timeout: 5000 }).status === 0): string[] {
  const scope = ["systemd-run", "--user", "--scope", "--collect", "--quiet"];
  return probe(scope[0], [...scope.slice(1), "true"]) ? [...scope, "--"] : [];
}

// One watcher per repo, logging to .0xagent/watch.log. It exits when nothing is live.
export function ensureWatcher(main: string): number {
  const alive = watcherAlive(main);
  if (alive) return alive;
  mkdirSync(stateDir(main), { recursive: true });
  const log = openSync(join(stateDir(main), "watch.log"), "a");
  const cli = join(dirname(fileURLToPath(import.meta.url)), "cli.ts");
  const [command, ...args] = [...ownScope(), process.execPath, cli, "watch", "--cwd", main];
  const child = spawnProcess(command, args, { detached: true, stdio: ["ignore", log, log], env: process.env });
  child.unref();
  closeSync(log);
  return child.pid ?? 0;
}

export async function watchLoop(ctx: Ctx, opts: { idleTicks?: number; timeoutMs?: number; extra?: () => void } = {}): Promise<void> {
  const { main } = ctx;
  const other = watcherAlive(main);
  if (other && other !== process.pid) { console.log(`a watcher is already running (pid ${other})`); return; }
  writeJson(pidFile(main), { pid: process.pid, started: now() });
  const w: WatchState = { cursor: null, reconciled: false };
  let idle = 0;
  try {
    while (idle < (opts.idleTicks ?? 3)) {
      try {
        const s = await watchOnce(ctx, w, opts.timeoutMs);
        opts.extra?.();
        idle = s.live || s.queued ? 0 : idle + 1;
      } catch (e) {
        console.error(`${now()} watch: ${(e as Error).message}`);
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
  } finally {
    if (watcherAlive(main) === process.pid && existsSync(pidFile(main))) unlinkSync(pidFile(main));
  }
}

// Inside the worktree, a path is checked against the run's claims; its own run dir is always writable.
export function pathVerdict(main: string, run: Run, worktree: string, file: string, canWrite: boolean): { ok: boolean; why: string } {
  const abs = isAbsolute(file) ? resolve(file) : resolve(worktree, file);
  const own = runDir(main, run.id);
  if (abs === own || abs.startsWith(`${own}/`)) return { ok: true, why: "own run dir" };
  if (!canWrite) return { ok: false, why: `a ${run.role} does not edit files; write notes to ${own}/ or start a builder with \`spawn\`` };
  const rel = relative(worktree, abs);
  if (rel.startsWith("..") || isAbsolute(rel)) return { ok: false, why: `${abs} is outside this task's worktree ${worktree}` };
  if (!claimed(run.claims, rel)) return { ok: false, why: `${rel} is outside your claimed paths (${run.claims.join(", ") || "none"}); ${run.team ? `ask its holder with \`message --to-claim ${rel} "<what you need>"\`` : "report it to your parent"} instead of editing it` };
  return { ok: true, why: "claimed" };
}
