// A task's workspace: one git worktree on branch 0xagent/<task>, its hooks, and the runtime's group
// (a T3 project). Workspaces belong to the task, not to a run: a run ending never removes one.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stateDir } from "./config.ts";
import { readJson, writeJson } from "./fsx.ts";
import type { Runtime } from "./runtime.ts";
import { now } from "./store.ts";
// @ts-ignore -- plain JS module carried over from the old runner's T3 client
import { projectRemove } from "./t3/cli.mjs";
import { kill, processes } from "./resources.ts";
import type { Proc } from "./resources.ts";

export interface Workspace { key: string; taskRef: string; branch: string; worktree: string; base: string; runtime: string; projectId?: string; created: string }

const HOOK = join(dirname(fileURLToPath(import.meta.url)), "hook.ts");
const git = (cwd: string, args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

export const workspaceKey = (taskRef: string): string => taskRef.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "");
const wsFile = (main: string, key: string): string => join(stateDir(main), "workspaces", `${key}.json`);

export function getWorkspace(main: string, key: string): Workspace | null {
  return readJson<Workspace | null>(wsFile(main, key), null);
}

export function listWorkspaces(main: string): Workspace[] {
  const dir = join(stateDir(main), "workspaces");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => readJson<Workspace>(join(dir, f), null as unknown as Workspace));
}

const ALLOW = ["Bash", "Read", "Glob", "Grep", "Edit", "Write", "MultiEdit", "NotebookEdit", "WebFetch", "WebSearch", "TodoWrite", "BashOutput", "KillShell", "Skill"];

const q = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

// The hooks every session in this worktree runs: one gate before each tool call, one check when a
// session wants to stop. The hook finds its run from the T3 thread id, so one file serves every role.
export function hookSettings(main: string, existing: any = {}): any {
  const node = process.execPath;
  const cmd = (event: string): string => [node, HOOK, event, main].map(q).join(" ");
  const ours = (e: any): boolean => (e?.hooks ?? []).some((h: any) => String(h?.command ?? "").includes(HOOK));
  const hooks = { ...(existing.hooks ?? {}) };
  const put = (event: string, entry: unknown): void => { hooks[event] = [...(hooks[event] ?? []).filter((e: unknown) => !ours(e)), entry]; };
  // A loaded machine (parallel verify runs) once made the hook miss a 10 s timeout.
  put("PreToolUse", { matcher: "*", hooks: [{ type: "command", command: cmd("pre"), timeout: 120 }] });
  put("Stop", { hooks: [{ type: "command", command: cmd("stop"), timeout: 120 }] });
  // Sessions launch approval-required. These rules let a session go on if the hook ever misses; the
  // hook's deny still wins over them. Agent and Task are left out: they should never run.
  const allow = [...new Set([...(existing.permissions?.allow ?? []), ...ALLOW])];
  return { ...existing, hooks, permissions: { ...(existing.permissions ?? {}), allow } };
}

export function writeHooks(main: string, worktree: string): void {
  const file = join(worktree, ".claude", "settings.local.json");
  let existing = {};
  try { existing = JSON.parse(readFileSync(file, "utf8")); } catch {}
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(hookSettings(main, existing), null, 2)}\n`);
  const exclude = resolve(worktree, git(worktree, ["rev-parse", "--git-path", "info/exclude"]));
  const text = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
  if (!text.split("\n").includes(".claude/settings.local.json")) {
    mkdirSync(dirname(exclude), { recursive: true });
    appendFileSync(exclude, `${text && !text.endsWith("\n") ? "\n" : ""}.claude/settings.local.json\n`);
  }
}

// Task worktrees live under .0xagent/ in the main checkout: make sure git (and tools that follow it)
// never sees them, even in a repo whose .gitignore does not list .0xagent/ yet.
export function ensureIgnored(main: string): void {
  try { git(main, ["check-ignore", "-q", ".0xagent/"]); return; } catch { /* not ignored */ }
  const exclude = resolve(main, git(main, ["rev-parse", "--git-path", "info/exclude"]));
  const text = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
  mkdirSync(dirname(exclude), { recursive: true });
  appendFileSync(exclude, `${text && !text.endsWith("\n") ? "\n" : ""}.0xagent/\n`);
}

// The branch of a worktree a failed start left at `worktree` without a record, or null.
function leftoverBranch(worktree: string, key: string): string | null {
  try {
    if (git(worktree, ["rev-parse", "--show-toplevel"]) !== realpathSync(worktree)) return null;
    const branch = git(worktree, ["symbolic-ref", "--short", "HEAD"]);
    return branch === `0xagent/${key}` || branch.startsWith(`0xagent/${key}-`) ? branch : null;
  } catch { return null; }
}

// `t3 project add` can time out after T3 added the project, and T3 refuses a second project for a path:
// drop whatever is there and try once more. Only the project of this task's own worktree is touched, and
// `remove` without --force refuses one that has threads.
async function addProject(runtime: Runtime, worktree: string, title: string): Promise<string> {
  const add = async (): Promise<string> => (await runtime.openWorkspace({ worktree, title })).projectId;
  const drop = async (): Promise<boolean> => runtime.name === "t3" && projectRemove(worktree).then(() => true, () => false);
  try { return await add(); }
  catch (first) {
    if (!(await drop())) throw first;
    try { return await add(); }
    catch (e) { await drop(); throw e; }
  }
}

export async function openWorkspace(main: string, taskRef: string, title: string, runtime: Runtime | null, base = "HEAD"): Promise<Workspace> {
  ensureIgnored(main);
  const key = workspaceKey(taskRef);
  const found = getWorkspace(main, key);
  if (found && existsSync(found.worktree)) return found;
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").split("-").slice(0, 5).join("-");
  const worktree = join(stateDir(main), "worktrees", key);
  let baseSha = git(main, ["rev-parse", base]);
  const leftover = existsSync(worktree) ? leftoverBranch(worktree, key) : null;
  const branch = leftover ?? `0xagent/${key}${slug ? `-${slug}` : ""}`;
  const exists = (() => { try { git(main, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]); return true; } catch { return false; } })();
  if (leftover) {
    // Move it to the fresh base where that loses nothing; otherwise it stays as it is.
    try { git(worktree, ["merge", "--quiet", "--ff-only", baseSha]); } catch { /* own commits or edits */ }
    baseSha = git(worktree, ["merge-base", "HEAD", baseSha]);
  } else git(main, ["worktree", "add", "--quiet", ...(exists ? [worktree, branch] : ["-b", branch, worktree, baseSha])]);
  writeHooks(main, worktree);
  const ws: Workspace = { key, taskRef, branch, worktree, base: baseSha, runtime: runtime?.name ?? "none", created: now() };
  if (runtime) {
    try { ws.projectId = await addProject(runtime, worktree, `0xagent ${taskRef}: ${title}`); }
    catch (e) {
      // Leave nothing that blocks the next start. Only what this call made goes.
      if (!leftover) git(main, ["worktree", "remove", "--force", worktree]);
      if (!leftover && !exists) git(main, ["branch", "--quiet", "-D", branch]);
      throw e;
    }
  }
  writeJson(wsFile(main, key), ws);
  return ws;
}

// Removed when the task closes (merged, dropped or failed). The branch is kept.
export function removeWorkspace(main: string, ws: Workspace, procs: () => Proc[] = processes): number[] {
  // Anything still running from inside the worktree (a per-worktree Postgres, a dev server) would be
  // orphaned with its files gone: stop it first.
  const inside = procs().filter((p) => p.pid !== process.pid && p.cmdline.includes(`${ws.worktree}/`));
  const killed = kill(inside);
  if (existsSync(ws.worktree)) git(main, ["worktree", "remove", "--force", ws.worktree]);
  writeJson(wsFile(main, ws.key), { ...ws, removed: now() });
  return killed;
}
