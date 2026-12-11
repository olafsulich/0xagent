// The harness hooks every session in a task worktree runs (written by workspace.ts):
//   pre  <main>  before each tool call: no built-in subagents, edits only where the template allows
//   stop <main>  when the session wants to end its turn: finish first, unless it is waiting on someone
// A session that is not a 0xagent run (no run for its thread) gets the harness's default behaviour.
import { readFileSync } from "node:fs";
import { listAsks, getRun, TERMINAL, listRuns } from "./store.ts";
import type { Run } from "./store.ts";
import { loadTemplate } from "./templates.ts";
import { getWorkspace } from "./workspace.ts";
import { currentRunId, pathVerdict } from "./runs.ts";
import { hasOpenPr } from "./pipeline.ts";

const SUBAGENT_TOOLS = new Set(["Agent", "Task"]);
const EDIT_TOOLS: Record<string, string> = { Edit: "file_path", Write: "file_path", MultiEdit: "file_path", NotebookEdit: "notebook_path" };

export interface HookInput { tool_name?: string; tool_input?: Record<string, unknown>; stop_hook_active?: boolean }
export type HookOutput = Record<string, unknown> | null;

const pre = (decision: "allow" | "deny", reason: string): HookOutput => ({
  hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: decision, permissionDecisionReason: reason },
});

export function preToolUse(main: string, run: Run, input: HookInput, command = "0xagent"): HookOutput {
  const tool = input.tool_name ?? "";
  if (SUBAGENT_TOOLS.has(tool)) return pre("deny", `0xagent runs Workers as separate sessions. Use \`${command} spawn <template> --handoff "..."\` instead of ${tool}.`);
  const key = EDIT_TOOLS[tool];
  if (key) {
    const file = String(input.tool_input?.[key] ?? "");
    const ws = getWorkspace(main, run.workspace ?? "");
    if (!file || !ws) return pre("deny", "0xagent could not place this edit in a task worktree");
    const t = loadTemplate(main, run.template);
    const v = pathVerdict(main, run, ws.worktree, file, t.can.includes("write"));
    return pre(v.ok ? "allow" : "deny", v.why);
  }
  // Sessions launch approval-required; every other tool is allowed here. Shell commands are not
  // policed by path in phase 1: the template's Cannot lines and the verifier cover them.
  return pre("allow", "0xagent run");
}

export function stopCheck(main: string, run: Run, input: HookInput, command = "0xagent"): HookOutput {
  if (input.stop_hook_active || TERMINAL.includes(run.state)) return null;
  if (listRuns(main).some((r) => r.parentId === run.id && !TERMINAL.includes(r.state))) return null; // waiting on its Workers
  if (listAsks(main, { status: "open" }).some((a) => a.runId === run.id)) return null; // waiting on an answer
  if (run.depth === 1 && hasOpenPr(main, run.workspace)) return null; // waiting on CI and the merge
  return {
    decision: "block",
    reason: `This run is not finished. Close open points, stop any browsers or dev servers you started, then run \`${command} finish "<result>"\` (or \`--failed\`). If you are waiting on something, say what in one line and end your turn.`,
  };
}

export function handle(event: string, main: string, input: HookInput, source: NodeJS.ProcessEnv = process.env, command = "0xagent"): HookOutput {
  const id = currentRunId(main, undefined, source);
  if (!id) return null;
  let run: Run;
  try { run = getRun(main, id); } catch { return null; }
  if (event === "pre") return preToolUse(main, run, input, command);
  if (event === "stop") return stopCheck(main, run, input, command);
  return null;
}

if (process.argv[1]?.endsWith("/src/hook.ts")) {
  const [event, main] = process.argv.slice(2);
  let input: HookInput = {};
  try { input = JSON.parse(readFileSync(0, "utf8") || "{}"); } catch {}
  try {
    const { loadConfig } = await import("./config.ts");
    const out = handle(event, main, input, process.env, loadConfig(main).user.command ?? "0xagent");
    if (out) process.stdout.write(JSON.stringify(out));
  } catch (e) {
    // A broken hook must not wedge a session: report on stderr and fall back to the default.
    process.stderr.write(`0xagent hook: ${(e as Error).message}\n`);
  }
}
