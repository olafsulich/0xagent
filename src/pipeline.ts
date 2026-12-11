// The PR end of a task (docs/design/factory.md §5 steps 5-8, §5a): open the PR with the aggregated
// report, set the tier (the lead's call, never below the path floor), merge by policy, and close the
// task when the PR is merged. A task is done when its PR is merged, and not before.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { stateDir } from "./config.ts";
import type { Tier } from "./config.ts";
import type { Forge } from "./forge.ts";
import { appendJsonl, readJson, writeJson } from "./fsx.ts";
import { claimed, stop } from "./runs.ts";
import type { Ctx } from "./runs.ts";
import { emit, getRun, listRuns, now, setRunState, TERMINAL } from "./store.ts";
import type { Run } from "./store.ts";
import { loadTemplate } from "./templates.ts";
import { deliver as push } from "./delivery.ts";
import type { Runtime } from "./runtime.ts";

const deliver = (main: string, runtime: Runtime, kind: "tell" | "digest", taskRef: string, text: string) => push(main, runtime, { kind, taskRef, text });
import { defaultBranch, taskSource } from "./tasks.ts";
import { getWorkspace, listWorkspaces, removeWorkspace } from "./workspace.ts";
import type { Workspace } from "./workspace.ts";

export const TIERS: Tier[] = ["composes", "extends", "oneWayDoor"];
const rank = (t: Tier): number => TIERS.indexOf(t);
const higher = (a: Tier, b: Tier): Tier => (rank(a) >= rank(b) ? a : b);

export interface PrRecord { number: number; url: string; tier: Tier; floor: Tier; why: string; opened: string; pushed?: string; leadId: string; notes: Record<string, string>; closed?: string }

// Right after a push GitHub reports no checks for a while; "none" counts as green only after this.
export const NO_CI_GRACE_MS = 15 * 60 * 1000;

const prFile = (main: string, key: string): string => join(stateDir(main), "prs", `${key}.json`);
export const getPr = (main: string, key: string): PrRecord | null => readJson<PrRecord | null>(prFile(main, key), null);
const savePr = (main: string, key: string, pr: PrRecord): void => writeJson(prFile(main, key), pr);

const git = (cwd: string, args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

export function changedFiles(ws: Workspace): string[] {
  return git(ws.worktree, ["diff", "--name-only", `${ws.base}...HEAD`]).split("\n").filter(Boolean);
}

// The path floor is computed by code from the diff: one file under a one-way-door rule makes the PR one.
export function pathFloor(oneWayDoor: string[], files: string[]): { tier: Tier; hits: string[] } {
  const hits = files.filter((f) => claimed(oneWayDoor, f));
  return { tier: hits.length ? "oneWayDoor" : "composes", hits };
}

const workers = (main: string, ws: Workspace): Run[] => listRuns(main).filter((r) => r.workspace === ws.key);

// The latest verifier verdict, valid only if it came after the last builder finished.
export function verdict(main: string, ws: Workspace): { pass: boolean; why: string } {
  const runs = workers(main, ws);
  const v = runs.filter((r) => r.role === "verifier" && r.state === "done").at(-1);
  if (!v) return { pass: false, why: "no verifier has finished" };
  if (v.verdict !== "pass") return { pass: false, why: `the last verifier (${v.id}) said ${v.verdict ?? "nothing"}` };
  const lastBuild = runs.filter((r) => r.role === "builder" && TERMINAL.includes(r.state)).map((r) => r.updated).sort().at(-1);
  if (lastBuild && lastBuild > v.updated) return { pass: false, why: "a builder finished after the last verifier pass" };
  return { pass: true, why: `verifier ${v.id} passed` };
}

const allClaims = (main: string, ws: Workspace): string[] => [...new Set(workers(main, ws).filter((r) => r.role === "builder").flatMap((r) => r.claims))];

function report(main: string, ws: Workspace, lead: Run, body: string, tier: Tier, why: string, floorHits: string[]): string {
  const runs = workers(main, ws);
  const lines = runs.map((r) => `| ${r.id} | ${r.role} | ${r.state}${r.verdict ? ` (${r.verdict})` : ""} | ${r.stamp.model} | ${r.claims.join(", ") || "-"} |`);
  return [
    body.trim(),
    "",
    "---",
    `**0xagent** · task \`${ws.taskRef}\` · tier **${tier}**: ${why}${floorHits.length ? ` (path floor: ${floorHits.slice(0, 5).join(", ")})` : ""}`,
    "",
    "| Run | Role | State | Model | Claims |",
    "|---|---|---|---|---|",
    ...lines,
    "",
    `Lead: ${lead.handle?.link ?? lead.id}`,
  ].join("\n");
}

export async function openPr(ctx: Ctx, forge: Forge, leadId: string, o: { title: string; body: string; tier: Tier; why: string; result?: string }): Promise<PrRecord> {
  const { main, cfg } = ctx;
  const lead = getRun(main, leadId);
  if (!loadTemplate(main, lead.template).can.includes("pr")) throw new Error(`a ${lead.role} cannot open PRs`);
  const ws = getWorkspace(main, lead.workspace ?? "");
  if (!ws) throw new Error(`run ${leadId} has no workspace`);
  if (!TIERS.includes(o.tier)) throw new Error(`--tier must be one of ${TIERS.join(", ")}`);
  const src = taskSource(main, cfg.project);
  if (src.needsResult) {
    if (!o.result?.trim()) throw new Error("this project's PR carries the task's done state: pass --result-file with one row per acceptance id (e.g. `AC-T1 · pass · <test or evidence>`) and a `Not run:` line");
    const behind = src.syncBranch?.(ws.taskRef, `origin/${defaultBranch(main)}`) ?? null;
    if (behind) throw new Error(`${behind}. Have a builder merge the base branch in and resolve it, then run \`pr\` again.`);
    src.close?.(ws.taskRef, o.result);
    const failed = src.checkBranch?.(ws.taskRef);
    if (failed) throw new Error(`the project's task check fails on the branch, so the PR was not pushed. Fix the result rows (or what it names) and run \`pr\` again:\n${failed}`);
  }
  const dirty = git(ws.worktree, ["status", "--porcelain"]);
  if (dirty) throw new Error(`the worktree has uncommitted changes; a builder should commit them first:\n${dirty.split("\n").slice(0, 10).join("\n")}`);
  const files = changedFiles(ws);
  if (!files.length) throw new Error("the branch has no changes against its base");
  const floor = pathFloor(cfg.project.risk.oneWayDoor, files);
  const tier = higher(o.tier, floor.tier);
  const why = tier === o.tier ? o.why : `raised from ${o.tier} by the path floor`;
  forge.push(ws.worktree, ws.branch);
  const base = defaultBranch(main);
  const pr = forge.openPr({ worktree: ws.worktree, branch: ws.branch, base, title: o.title, body: report(main, ws, lead, o.body, tier, why, floor.hits) });
  const prev = getPr(main, ws.key);
  const rec: PrRecord = { number: pr.number, url: pr.url, tier, floor: floor.tier, why, opened: prev?.opened ?? now(), pushed: now(), leadId, notes: prev?.notes ?? {} };
  savePr(main, ws.key, rec);
  emit(main, { type: "pr.opened", runId: leadId, taskRef: ws.taskRef, data: { url: pr.url, tier, floor: floor.tier } });
  if (!src.needsResult) src.comment(ws.taskRef, `PR ${pr.url} (tier ${tier}: ${why}).`); // a branch-mode PR links itself
  if (cfg.project.merge[tier] === "human") await deliver(main, ctx.runtime, "tell", ws.taskRef, `PR for ${ws.taskRef} is ready for your merge (tier ${tier}): ${pr.url}`);
  return rec;
}


// Tell the lead something once per distinct note (CI red, merge blocked), never twice in a row.
async function noteLead(ctx: Ctx, ws: Workspace, pr: PrRecord, key: string, text: string): Promise<void> {
  if (pr.notes[key] === text) return;
  pr.notes[key] = text;
  savePr(ctx.main, ws.key, pr);
  emit(ctx.main, { type: `pr.${key}`, taskRef: ws.taskRef, data: { text } });
  let lead = getRun(ctx.main, pr.leadId);
  if (!lead.handle) return;
  // A lead that finished after opening its PR is woken again: the PR still needs an owner.
  if (TERMINAL.includes(lead.state)) lead = setRunState(ctx.main, lead.id, "working", { nudged: false });
  await ctx.runtime.send(lead.handle!, `[0xagent] ${text}`, "queue");
}

async function closeTask(ctx: Ctx, ws: Workspace, pr: PrRecord, status: "done" | "failed", summary: string, route: "digest" | "log" | "tell"): Promise<void> {
  const { main, cfg } = ctx;
  for (const r of workers(main, ws).filter((r) => !TERMINAL.includes(r.state) && r.depth > 1)) await stop(ctx, r.id, `task closed: ${summary}`);
  const lead = getRun(main, pr.leadId);
  if (!TERMINAL.includes(lead.state)) setRunState(main, lead.id, status, { result: summary });
  if (lead.handle) await ctx.runtime.archive(lead.handle).catch(() => {});
  taskSource(main, cfg.project).finish(ws.taskRef, { status, summary, pr: pr.url });
  savePr(main, ws.key, { ...pr, closed: now() });
  emit(main, { type: status === "done" ? "task.done" : "task.failed", taskRef: ws.taskRef, data: { pr: pr.url, summary } });
  if (route !== "log") await deliver(main, ctx.runtime, route, ws.taskRef, `${ws.taskRef} ${status}: ${summary} ${pr.url}`);
  try { removeWorkspace(main, ws); } catch (e) { emit(main, { type: "workspace.kept", taskRef: ws.taskRef, data: { error: (e as Error).message } }); }
  if (ws.projectId && ctx.runtime.closeWorkspace) await ctx.runtime.closeWorkspace(ws.projectId).catch((e) => emit(main, { type: "workspace.kept", taskRef: ws.taskRef, data: { error: `project: ${(e as Error).message}` } }));
}

// One pass over every open PR: close merged or closed ones, merge what policy allows, tell the lead
// about red CI. Returns how many PRs are still open.
export async function checkPrs(ctx: Ctx, forge: Forge): Promise<number> {
  const { main, cfg } = ctx;
  let open = 0;
  for (const ws of listWorkspaces(main).filter((w) => !(w as any).removed)) {
    const pr = getPr(main, ws.key);
    if (!pr || pr.closed) continue;
    let s;
    try { s = forge.pr(ws.worktree, pr.number); } catch (e) { emit(main, { type: "forge.error", taskRef: ws.taskRef, data: { error: (e as Error).message } }); open++; continue; }
    if (s.state === "MERGED") { await closeTask(ctx, ws, pr, "done", `PR #${pr.number} merged`, pr.notes.auto ? "digest" : "log"); continue; }
    if (s.state === "CLOSED") { await closeTask(ctx, ws, pr, "failed", `PR #${pr.number} closed without merging`, "tell"); continue; }
    open++;
    // A note is sent once per occurrence: clear it once its condition is gone, so a second red CI or
    // a second conflict is reported again.
    const clear = (key: string): void => { if (pr.notes[key]) { delete pr.notes[key]; savePr(main, ws.key, pr); } };
    if (s.ci !== "red") clear("ci");
    if (s.mergeable !== false) clear("conflict");
    if (s.ci === "red") { await noteLead(ctx, ws, pr, "ci", `CI failed on PR #${pr.number}: ${s.failing.join(", ")}. Send the failure to the builder that owns it, then re-verify and run \`pr\` again.`); continue; }
    if (s.mergeable === false) { await noteLead(ctx, ws, pr, "conflict", `PR #${pr.number} conflicts with its base. Have a builder merge the base branch in and resolve it.`); continue; }
    const rule = cfg.project.merge[pr.tier];
    if (rule !== "auto" || s.ci === "pending" || s.mergeable === null) continue;
    if (s.ci === "none" && Date.now() - Date.parse(pr.pushed ?? pr.opened) < NO_CI_GRACE_MS) continue; // CI may not have registered yet
    const v = verdict(main, ws);
    if (!v.pass) { await noteLead(ctx, ws, pr, "auto", `PR #${pr.number} waits to auto-merge: ${v.why}.`); continue; }
    const claims = [...allClaims(main, ws), ...(cfg.project.tasks.source === "files" && cfg.project.tasks.writes === "branch" ? [`${cfg.project.tasks.dir}/**`] : [])];
    const outside = s.files.filter((f) => !claimed(claims, f));
    if (outside.length) { await noteLead(ctx, ws, pr, "auto", `PR #${pr.number} touches files outside the builders' claims (${outside.slice(0, 5).join(", ")}), so it needs Olaf's merge.`); await deliver(main, ctx.runtime, "tell", ws.taskRef, `PR for ${ws.taskRef} changed files outside its claims; it needs your merge: ${pr.url}`); continue; }
    try {
      forge.merge(ws.worktree, pr.number);
      pr.notes.auto = `merged ${now()}: ${v.why}, CI ${s.ci}`;
      savePr(main, ws.key, pr);
      emit(main, { type: "merge.auto", taskRef: ws.taskRef, data: { pr: pr.url, why: pr.notes.auto } });
    } catch (e) {
      await noteLead(ctx, ws, pr, "merge", `auto-merge of PR #${pr.number} failed: ${(e as Error).message.split("\n")[0]}`);
    }
  }
  return open;
}

export const hasOpenPr = (main: string, workspace: string | undefined): boolean => {
  const pr = workspace ? getPr(main, workspace) : null;
  return Boolean(pr && !pr.closed);
};

export const readBody = (file?: string, text?: string): string => (file ? readFileSync(file, "utf8") : text ?? "");
