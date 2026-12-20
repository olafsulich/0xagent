// Starting a task: open its worktree from the freshest base, start its lead (or planner), mark it
// taken in the task source. Used by `task start/new` and by the swarm queue.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { runDir, spawn, stop } from "./runs.ts";
import type { Ctx } from "./runs.ts";
import { emit, getRun, listRuns, setRunState, TERMINAL } from "./store.ts";
import { chooseLane } from "./lane.ts";
import type { Run, Starter } from "./store.ts";
import { defaultBranch, taskSource } from "./tasks.ts";
import { getWorkspace, openWorkspace } from "./workspace.ts";
import { handOverPr } from "./pipeline.ts";
import { adviseShape } from "./decider.ts";

export interface StartOpts { note?: string; origin?: Starter | null; door?: string; kind?: string; lane?: string }

export async function startTask(c: Ctx, ref: string, o: StartOpts = {}): Promise<Run> {
  const { main: repo, cfg } = c;
  const src = taskSource(repo, cfg.project);
  const cmdName = cfg.user.command ?? "0xagent";
  const kind = o.kind ?? "build";
  if (!["build", "plan"].includes(kind)) throw new Error(`--kind ${kind}: use build or plan`);
  const task = src.get(ref);
  const lane = kind === "build" ? chooseLane(cfg.project, task.body ?? "", o.lane) : null;
  const live = listRuns(repo).find((r) => r.taskRef === task.ref && r.depth === 1 && !TERMINAL.includes(r.state));
  if (live) throw new Error(`task ${task.ref} already has a lead: run ${live.id} (${live.state})`);
  const reach = await c.runtime.reachable();
  if (!reach.ok) throw new Error(reach.why);
  // Branch from the freshest base: origin's default branch when there is a remote.
  const base = (() => {
    try {
      const b = defaultBranch(repo);
      execFileSync("git", ["fetch", "--quiet", "origin", b], { cwd: repo, stdio: "ignore", timeout: 60000 });
      return `origin/${b}`;
    } catch { return "HEAD"; }
  })();
  const ws = await openWorkspace(repo, task.ref, task.title, c.runtime, base);
  const origin = o.origin ?? null;
  // The decision model's advice on the shape; the lead still chooses (live mode only reaches the handoff).
  const shape = kind === "build" && lane?.lane !== "light" ? await adviseShape(repo, cfg, task.ref, `${task.title}\n\n${task.body ?? ""}`).catch(() => null) : null;
  const handoff = [
    `Task ${task.ref}: ${task.title}.`,
    `Read the whole task first: ${task.file ?? `${task.url} (\`${cmdName} task get ${task.ref}\`)`}. Its worktree is ${ws.worktree} on branch ${ws.branch}; Workers you start work there too.`,
    o.note ? `From Olaf: ${o.note}` : "",
    origin ? `This task was started by ${origin.kind} ${origin.name}, not by Olaf. If it ends with nothing worth his attention, report with \`${cmdName} tell --quiet --task ${task.ref} "<one line>"\`: it goes to the log, not to him.` : "",
    shape ? `Shape advice from the decision model: ${shape} You choose; log your shape and why.` : "",
    kind === "plan" ? "This is a plan task: turn it into an agreement and ready tasks, never build it." : "",
    lane?.lane === "light" ? `Light lane: ${lane.why}. You may change only these paths: ${lane.claims.join(", ")}.` : "",
  ].filter(Boolean).join("\n");
  const template = kind === "plan" ? "planner" : lane?.lane === "light" ? "light" : "lead";
  const run = await spawn(c, { template, handoff, taskRef: task.ref, workspace: ws.key, claims: template === "light" ? lane!.claims : undefined, startedBy: origin ?? { kind: "cli", name: o.door ?? "cli" } });
  if (lane) emit(repo, { type: "task.lane", runId: run.id, taskRef: task.ref, data: { lane: lane.lane, why: lane.why } });
  if (run.state !== "failed") src.start(task.ref, run.id);
  return run;
}

// A light run that finds its task is not light hands it to a full lead on the same branch and PR.
export async function escalate(c: Ctx, runId: string, why: string): Promise<Run> {
  const { main: repo, cfg } = c;
  const run = getRun(repo, runId);
  if (run.role !== "light" || run.depth !== 1) throw new Error("escalate is for a light run: a lead already has the full lane");
  if (TERMINAL.includes(run.state)) throw new Error(`run ${run.id} is already ${run.state}`);
  const ws = getWorkspace(repo, run.workspace ?? "");
  if (!ws || !run.taskRef) throw new Error(`run ${run.id} has no task workspace`);
  const src = taskSource(repo, cfg.project);
  const task = src.get(run.taskRef);
  const cmdName = cfg.user.command ?? "0xagent";
  for (const r of listRuns(repo).filter((r) => r.parentId === run.id && !TERMINAL.includes(r.state))) await stop(c, r.id, `the light run ${run.id} escalated`);
  const file = join(runDir(repo, run.id), "result.md");
  writeFileSync(file, `escalated to the full lane: ${why.trim()}\n`);
  setRunState(repo, run.id, "done", { result: file });
  const handoff = [
    `Task ${task.ref}: ${task.title}.`,
    `Read the whole task first: ${task.file ?? `${task.url} (\`${cmdName} task get ${task.ref}\`)`}. Its worktree is ${ws.worktree} on branch ${ws.branch}; Workers you start work there too.`,
    `The light run ${run.id} started it and handed it to you: ${why.trim()} Its commits are on the branch${run.claims.length ? ` (it could change only ${run.claims.join(", ")})` : ""}; keep what fits and have a builder revert what does not.`,
  ].join("\n");
  const lead = await spawn(c, { template: "lead", handoff, taskRef: task.ref, workspace: ws.key, startedBy: run.stamp.startedBy });
  handOverPr(repo, ws.key, lead.id);
  emit(repo, { type: "task.lane", runId: lead.id, taskRef: task.ref, data: { lane: "full", why: `escalated by ${run.id}: ${why.trim()}` } });
  try { src.comment(task.ref, `Escalated from the light lane to lead ${lead.id}: ${why.trim()}`); } catch (e) { emit(repo, { type: "task.comment-failed", taskRef: task.ref, data: { error: (e as Error).message } }); }
  return lead;
}
