// Auto-start (docs/design/phase-1.md): a ready task whose "Depends:" header names prerequisites starts by
// itself once every one of them is done (their PR merged). Who depends on what is written on the task by
// whoever planned it; 0xagent only reads it. A tick starts the task through `startTask`, like any other
// start, and only while memory, CPU and the optional maxLiveTasks limit allow.
import { join } from "node:path";
import { stateDir } from "./config.ts";
import { readJson, writeJson } from "./fsx.ts";
import { availableMb } from "./resources.ts";
import { cpuBlock } from "./runs.ts";
import type { Ctx } from "./runs.ts";
import { startTask } from "./start.ts";
import { emit, listRuns, TERMINAL } from "./store.ts";
import type { Starter } from "./store.ts";
import { taskSource } from "./tasks.ts";
import type { Task, TaskSource } from "./tasks.ts";

// Only a task that is plainly ready starts by itself: a draft is not agreed, active and done are taken or
// over, and blocked is a run that gave up (a person looks at it).
export const READY = "ready";
const BY: Starter = { kind: "event", name: "watcher" };

interface Memory { started: Record<string, string>; told: Record<string, string> }
const file = (main: string): string => join(stateDir(main), "autostart.json");
const load = (main: string): Memory => ({ started: {}, told: {}, ...readJson<Partial<Memory>>(file(main), {}) });

export type Dependency = "done" | "open" | "failed" | "unknown";

// What the task source says about each prerequisite: done, still open, given up (blocked), or no such task.
export function dependencyStates(src: TaskSource, task: Task): { ref: string; state: Dependency }[] {
  return (task.depends ?? []).map((ref) => {
    try {
      const status = src.get(ref).status;
      return { ref, state: status === "done" ? "done" : status === "blocked" ? "failed" : "open" } as const;
    } catch { return { ref, state: "unknown" } as const; }
  });
}

// One tick, after checkPrs (a merge is what makes a prerequisite done). Returns how many ready tasks are
// held back only by memory, CPU or the limit, so the watcher stays alive until they start.
export async function autoStartTick(ctx: Ctx): Promise<number> {
  const { main, cfg } = ctx;
  const src = taskSource(main, cfg.project);
  const local = src.local;
  if (!local) return 0; // Depends is a task-file header; other sources leave it empty
  const mem = load(main);
  const save = (): void => writeJson(file(main), mem);
  // An event told once: the key stays until the thing it tells of is over.
  const tell = (key: string, type: string, task: Task, data: Record<string, unknown>): void => {
    if (mem.told[key]) return;
    mem.told[key] = type;
    emit(main, { type, taskRef: task.ref, data });
  };
  let held = 0;
  for (const listed of local.list()) {
    if (listed.status !== READY || !listed.depends?.length) continue;
    const states = dependencyStates(src, listed);
    const bad = states.filter((d) => d.state === "failed" || d.state === "unknown");
    for (const d of bad) tell(`${d.state}:${listed.ref}:${d.ref}`, d.state === "failed" ? "task.dependency-failed" : "task.dependency-unknown", listed, { dependency: d.ref });
    if (states.some((d) => d.state !== "done")) continue; // an open, failed or unknown prerequisite: the task waits
    const gate = ((): { why: string; data: Record<string, unknown> } | null => {
      const free = (ctx.memMb ?? availableMb)();
      if (free < cfg.project.minFreeMb) return { why: "memory", data: { freeMb: free, needMb: cfg.project.minFreeMb } };
      const busy = cpuBlock(ctx);
      if (busy) return { why: "cpu", data: { ...busy } };
      const cap = cfg.project.maxLiveTasks;
      if (cap) {
        const tasks = new Set(listRuns(main).filter((r) => r.depth === 1 && r.taskRef && !TERMINAL.includes(r.state)).map((r) => r.taskRef));
        if (tasks.size >= cap) return { why: "limit", data: { live: tasks.size, max: cap } };
      }
      return null;
    })();
    if (gate) {
      held++;
      tell(`wait:${listed.ref}:${gate.why}`, gate.why === "cpu" ? "run.waiting-for-cpu" : "task.autostart-waiting", listed, { autostart: true, ...(gate.why === "cpu" ? {} : { reason: gate.why }), ...gate.data });
      for (const k of Object.keys(mem.told)) if (k.startsWith(`wait:${listed.ref}:`) && k !== `wait:${listed.ref}:${gate.why}`) delete mem.told[k];
      continue;
    }
    for (const k of Object.keys(mem.told)) if (k.startsWith(`wait:${listed.ref}:`)) delete mem.told[k];
    // Never twice: the task source may still read "ready" (a branch-mode project moves it on its own branch,
    // a busy main queues the update), so what this watcher or anyone started counts too.
    const fresh = local.get(listed.ref);
    if (fresh.status !== READY || mem.started[fresh.ref] || listRuns(main).some((r) => r.taskRef === fresh.ref && r.depth === 1)) continue;
    try {
      const run = await startTask(ctx, fresh.ref, { origin: BY });
      mem.started[fresh.ref] = run.id;
      save();
      emit(main, { type: "task.autostarted", runId: run.id, taskRef: fresh.ref, data: { depends: fresh.depends } });
      if (run.state === "queued") break; // the run queue takes it from here; start no more behind it
    } catch (e) {
      const msg = (e as Error).message.split("\n")[0];
      tell(`start:${fresh.ref}:${msg}`, "task.autostart-failed", fresh, { error: msg });
    }
  }
  save();
  return held;
}
