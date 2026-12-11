// Swarm (docs/design/factory.md §3.3): a queue of independent low-risk tasks from the task source,
// started a few at a time as slots free up (today's `orka chain`). Each task still gets its own lead,
// because the lead owns the PR; the swarm only decides what starts next. The watcher drives it.
import { join } from "node:path";
import { stateDir } from "./config.ts";
import { readJson, writeJson } from "./fsx.ts";
import type { Ctx } from "./runs.ts";
import { startTask } from "./start.ts";
import { emit, getRun, now, TERMINAL } from "./store.ts";
import type { Starter } from "./store.ts";

export interface Swarm { max: number; queue: string[]; started: Record<string, string>; failed: Record<string, string>; origin?: Starter; created: string }

const file = (main: string): string => join(stateDir(main), "swarm.json");
export const getSwarm = (main: string): Swarm | null => readJson<Swarm | null>(file(main), null);
const save = (main: string, s: Swarm): void => writeJson(file(main), s);

export function swarmAdd(main: string, refs: string[], o: { max?: number; origin?: Starter | null }): Swarm {
  const s = getSwarm(main) ?? { max: 2, queue: [], started: {}, failed: {}, created: now() };
  if (o.max) s.max = o.max;
  if (o.origin) s.origin = o.origin;
  for (const r of refs) if (!s.queue.includes(r) && !s.started[r]) s.queue.push(r);
  save(main, s);
  emit(main, { type: "swarm.queued", data: { refs, max: s.max } });
  return s;
}

export function swarmStop(main: string): Swarm | null {
  const s = getSwarm(main);
  if (!s) return null;
  s.queue = [];
  save(main, s);
  return s;
}

const liveCount = (main: string, s: Swarm): number =>
  Object.values(s.started).filter((id) => { try { return !TERMINAL.includes(getRun(main, id).state); } catch { return false; } }).length;

// One tick: start queued tasks while fewer than `max` swarm leads are live. Returns how many wait.
export async function swarmTick(ctx: Ctx): Promise<number> {
  const { main } = ctx;
  const s = getSwarm(main);
  if (!s?.queue.length) return 0;
  while (s.queue.length && liveCount(main, s) < s.max) {
    const ref = s.queue.shift()!;
    try {
      const run = await startTask(ctx, ref, { origin: s.origin ?? { kind: "schedule", name: "swarm" } });
      s.started[ref] = run.id;
      emit(main, { type: "swarm.started", runId: run.id, taskRef: ref });
      if (run.state === "queued") break; // waiting for memory: the run queue takes it from here
    } catch (e) {
      s.failed[ref] = (e as Error).message.split("\n")[0];
      emit(main, { type: "swarm.failed", taskRef: ref, data: { error: s.failed[ref] } });
    }
    save(main, s);
  }
  save(main, s);
  return s.queue.length;
}
