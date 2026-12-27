// Resources a run started: browsers, dev servers, test runners. They are freed by 0xagent when the run
// ends for any reason, not by asking the agent (docs/design/factory.md §3.4). A process belongs to a
// run through the environment it inherited: T3CODE_THREAD_ID on T3, OXAGENT_RUN elsewhere. The tag
// survives a daemon detaching from the agent.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { freemem } from "node:os";
import { env } from "./config.ts";

const RESOURCE = /(^|[\/\s-])(chrome|chromium|chromium-browser|google-chrome|headless_shell|chrome-devtools-mcp|agent-browser)(\s|$|[-.])|ms-playwright|playwright[^\s]*\/(cli|driver)|playwright-mcp|next(-server| dev)|vite(\s|$)|wrangler(\s+dev|$)|webpack(-dev-server| serve)|(npm|pnpm|yarn|bun) (run )?(dev|start|preview)\b/i;

export const isResource = (cmdline: string): boolean => RESOURCE.test(cmdline);

export interface Proc { pid: number; cmdline: string; env: Record<string, string> }

export function processes(procRoot = "/proc"): Proc[] {
  if (!existsSync(procRoot)) return [];
  const out: Proc[] = [];
  for (const d of readdirSync(procRoot)) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const cmdline = readFileSync(`${procRoot}/${d}/cmdline`, "utf8").split("\0").join(" ").trim();
      const env: Record<string, string> = {};
      for (const kv of readFileSync(`${procRoot}/${d}/environ`, "utf8").split("\0")) {
        const i = kv.indexOf("=");
        if (i > 0 && (kv.startsWith("T3CODE_THREAD_ID=") || kv.startsWith("OXAGENT_RUN="))) env[kv.slice(0, i)] = kv.slice(i + 1);
      }
      out.push({ pid: Number(d), cmdline, env });
    } catch { /* gone, or not ours to read */ }
  }
  return out;
}

export function ownedBy(procs: Proc[], tags: { threadIds: string[]; runIds: string[] }): Proc[] {
  const threads = new Set(tags.threadIds);
  const runs = new Set(tags.runIds);
  return procs.filter((p) => p.pid !== process.pid && isResource(p.cmdline) && ((p.env.T3CODE_THREAD_ID && threads.has(p.env.T3CODE_THREAD_ID)) || (p.env.OXAGENT_RUN && runs.has(p.env.OXAGENT_RUN))));
}

export function kill(procs: Proc[], signal: NodeJS.Signals = "SIGTERM"): number[] {
  const killed: number[] = [];
  for (const p of procs) {
    try { process.kill(p.pid, signal); killed.push(p.pid); } catch { /* already gone */ }
  }
  return killed;
}

// MemAvailable from /proc/meminfo; os.freemem() where there is none.
export function availableMb(meminfo = "/proc/meminfo"): number {
  try {
    const m = /MemAvailable:\s+(\d+) kB/.exec(readFileSync(meminfo, "utf8"));
    if (m) return Math.floor(Number(m[1]) / 1024);
  } catch {}
  return Math.floor(freemem() / 1024 / 1024);
}

// The "some" avg60 percentage of CPU stall time from /proc/pressure/cpu (PSI): the share of the last
// 60 seconds in which at least one task waited for a CPU. null when there is no such file (non-Linux,
// a kernel without PSI), it cannot be read or it does not parse, so a missing signal never blocks a start.
// OXAGENT_CPU_PRESSURE_FILE points it at another file (tests).
export function cpuPressureSome60(file: string = env("CPU_PRESSURE_FILE") ?? "/proc/pressure/cpu"): number | null {
  try {
    const line = readFileSync(file, "utf8").split("\n").find((l) => /^some\s/.test(l));
    const m = line && /\bavg60=(\d+(?:\.\d+)?)(?=\s|$)/.exec(line);
    if (!m) return null;
    const v = Number(m[1]);
    return Number.isFinite(v) ? v : null;
  } catch { return null; }
}
