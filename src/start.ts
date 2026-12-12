// Starting a task: open its worktree from the freshest base, start its lead (or planner), mark it
// taken in the task source. Used by `task start/new` and by the swarm queue.
import { execFileSync } from "node:child_process";
import { spawn } from "./runs.ts";
import type { Ctx } from "./runs.ts";
import { listRuns, TERMINAL } from "./store.ts";
import type { Run, Starter } from "./store.ts";
import { defaultBranch, taskSource } from "./tasks.ts";
import { openWorkspace } from "./workspace.ts";
import { adviseShape } from "./decider.ts";

export interface StartOpts { note?: string; origin?: Starter | null; door?: string; kind?: string }

export async function startTask(c: Ctx, ref: string, o: StartOpts = {}): Promise<Run> {
  const { main: repo, cfg } = c;
  const src = taskSource(repo, cfg.project);
  const cmdName = cfg.user.command ?? "0xagent";
  const kind = o.kind ?? "build";
  if (!["build", "plan"].includes(kind)) throw new Error(`--kind ${kind}: use build or plan`);
  const task = src.get(ref);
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
  const shape = kind === "build" ? await adviseShape(repo, cfg, task.ref, `${task.title}\n\n${task.body ?? ""}`).catch(() => null) : null;
  const handoff = [
    `Task ${task.ref}: ${task.title}.`,
    `Read the whole task first: ${task.file ?? `${task.url} (\`${cmdName} task get ${task.ref}\`)`}. Its worktree is ${ws.worktree} on branch ${ws.branch}; Workers you start work there too.`,
    o.note ? `From Olaf: ${o.note}` : "",
    origin ? `This task was started by ${origin.kind} ${origin.name}, not by Olaf. If it ends with nothing worth his attention, report with \`${cmdName} tell --quiet --task ${task.ref} "<one line>"\`: it goes to the log, not to him.` : "",
    shape ? `Shape advice from the decision model: ${shape} You choose; log your shape and why.` : "",
    kind === "plan" ? "This is a plan task: turn it into an agreement and ready tasks, never build it." : "",
  ].filter(Boolean).join("\n");
  const run = await spawn(c, { template: kind === "plan" ? "planner" : "lead", handoff, taskRef: task.ref, workspace: ws.key, startedBy: origin ?? { kind: "cli", name: o.door ?? "cli" } });
  if (run.state !== "failed") src.start(task.ref, run.id);
  return run;
}
