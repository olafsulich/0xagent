// The PR end of a task (docs/design/factory.md §5 steps 5-8, §5a): open the PR with the aggregated
// report, set the tier (the lead's call, never below the path floor), review it (extends and up),
// merge by policy, and close the task when the PR is merged. A task is done when its PR is merged.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { stateDir } from "./config.ts";
import type { MergeRule, ProjectConfig, Tier, Verify } from "./config.ts";
import { coveredBy } from "./coverage.ts";
import type { Forge, PrState } from "./forge.ts";
import { mergeRuleFor } from "./mergepolicy.ts";
import { appendJsonl, readJson, writeJson } from "./fsx.ts";
import { claimed, spawn, stop } from "./runs.ts";
import type { Ctx } from "./runs.ts";
import { emit, getRun, listRuns, now, setRunState, TERMINAL } from "./store.ts";
import type { Run, Starter } from "./store.ts";
import { loadTemplate } from "./templates.ts";
import { lightDiffProblem } from "./lane.ts";
import { deliver as push, stall } from "./delivery.ts";
import { makePage, openAsksFor, renderPage } from "./pages.ts";
import type { Runtime } from "./runtime.ts";

const deliver = (main: string, runtime: Runtime, kind: "tell" | "digest", taskRef: string, text: string) => push(main, runtime, { kind, taskRef, text });
import { defaultBranch, taskSource } from "./tasks.ts";
import type { TaskSource } from "./tasks.ts";
import { getWorkspace, listWorkspaces, removeWorkspace, workspaceKey } from "./workspace.ts";
import type { Workspace } from "./workspace.ts";

export const TIERS: Tier[] = ["composes", "extends", "oneWayDoor"];
const rank = (t: Tier): number => TIERS.indexOf(t);
const higher = (a: Tier, b: Tier): Tier => (rank(a) >= rank(b) ? a : b);

export interface PrRecord {
  number: number; url: string; tier: Tier; floor: Tier; why: string; opened: string; pushed?: string; head?: string; leadId: string; notes: Record<string, string>; reviews?: Review[]; closed?: string; forgeFails?: { count: number; told?: string };
  base?: string; // the branch the PR merges into, as the forge last said
  rule?: MergeRule; // the merge rule when the PR was opened (for display; checkPrs resolves it afresh)
  covered?: { head: string; by: string; target: string; at: string }; // a PASS at `by` covers `head`: a clean merge-in of the target (src/coverage.ts)
  hold?: Hold; // while set, the PR is never merged by 0xagent, nor by the manual override
}

export interface Hold { reason: string; by: Starter; at: string }

// One reviewer run per head commit. A push makes earlier reviews stale.
export interface Review { runId: string; sha: string; posted?: boolean }

// One repair and one re-review settle a PR; past that, Olaf decides (§5 step 6). Only FAIL verdicts count here:
// a PASS on an earlier head does not use up the budget for repairs.
export const MAX_REVIEWS = 2;

// A hard cap on all finished verdicts (PASS and FAIL) per PR, so passes that are not counted above cannot loop forever.
export const MAX_TOTAL_REVIEWS = 5;

// A review and its coverage are bound to a full commit sha, compared exactly (a short sha can be ambiguous).
// `fullSha` gives the lowercase form, or null for anything else.
export const isFullSha = (s?: string | null): s is string => typeof s === "string" && /^[0-9a-f]{40}$/i.test(s);
export const fullSha = (s?: string | null): string | null => (isFullSha(s) ? s.toLowerCase() : null);

// A separate reviewer runs on extends and one-way-door PRs, and on any tier whose merge rule asks for it.
export const needsReview = (tier: Tier, rule: MergeRule): boolean => tier !== "composes" || rule === "auto-after-review";

// Right after a push GitHub reports no checks for a while; "none" counts as green only after this.
export const NO_CI_GRACE_MS = 15 * 60 * 1000;

// This many failed reads of one PR in a row are a stall: Olaf hears of it once per incident.
export const FORGE_FAILS = 5;

const prFile = (main: string, key: string): string => join(stateDir(main), "prs", `${key}.json`);
export const getPr = (main: string, key: string): PrRecord | null => readJson<PrRecord | null>(prFile(main, key), null);
// A hold is set by a person's command, not by the watcher: a save from a pass that read the record earlier
// must not erase it, so only holdPr and unholdPr write it.
const writePr = (main: string, key: string, pr: PrRecord): void => writeJson(prFile(main, key), pr);
const savePr = (main: string, key: string, pr: PrRecord): void => {
  const { hold, ...rest } = pr;
  const on = getPr(main, key)?.hold;
  writePr(main, key, on ? { ...rest, hold: on } : rest);
};

const git = (cwd: string, args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

// The PR's diff starts at the merge base with the default branch. Not at ws.base: once main is merged
// into the task branch, that would count main's files as the task's own.
function diffBase(ws: Workspace): string {
  const name = defaultBranch(ws.worktree);
  for (const ref of [`origin/${name}`, name]) {
    try { git(ws.worktree, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]); return ref; } catch { /* no such ref */ }
  }
  return ws.base;
}

export function changedFiles(ws: Workspace): string[] {
  return git(ws.worktree, ["diff", "--name-only", `${diffBase(ws)}...HEAD`]).split("\n").filter(Boolean);
}

export function changedLines(ws: Workspace): number {
  return git(ws.worktree, ["diff", "--numstat", `${diffBase(ws)}...HEAD`]).split("\n").filter(Boolean)
    .reduce((n, l) => { const [a, d] = l.split("\t"); return n + (Number(a) || 0) + (Number(d) || 0); }, 0);
}

// The path floor is computed by code from the diff: one file under a one-way-door rule makes the PR one.
export function pathFloor(oneWayDoor: string[], files: string[]): { tier: Tier; hits: string[] } {
  const hits = files.filter((f) => claimed(oneWayDoor, f));
  return { tier: hits.length ? "oneWayDoor" : "composes", hits };
}

// A removed worktree must not hide a merged PR: gh answers the same from the main checkout.
const forgeCwd = (main: string, ws: Workspace): string => (existsSync(ws.worktree) ? ws.worktree : main);

const workers = (main: string, ws: Workspace): Run[] => listRuns(main).filter((r) => r.workspace === ws.key);

// The latest verifier verdict, valid only if it came after the last builder finished.
// Under verify ci-and-review no verifier is needed; one that ran on the current build and failed still holds the merge.
export function verdict(main: string, ws: Workspace, verify: Verify = "verifier"): { pass: boolean; why: string } {
  const runs = workers(main, ws);
  const v = runs.filter((r) => r.role === "verifier" && r.state === "done").at(-1);
  const light = runs.find((r) => r.role === "light" && r.depth === 1);
  const lastBuild = runs.filter((r) => r.role === "builder" && TERMINAL.includes(r.state)).map((r) => r.updated).sort().at(-1);
  if (verify === "ci-and-review") {
    if (v && v.verdict !== "pass" && !(lastBuild && lastBuild > v.updated)) return { pass: false, why: `the last verifier (${v.id}) said ${v.verdict ?? "nothing"}` };
    return { pass: true, why: "no verifier needed: CI and the review at the head are the gate" };
  }
  if (!v && light && !runs.some((r) => r.depth === 1 && r.role !== "light")) return { pass: true, why: `light lane (${light.id}): no verifier, CI is the gate` };
  if (!v) return { pass: false, why: "no verifier has finished" };
  if (v.verdict !== "pass") return { pass: false, why: `the last verifier (${v.id}) said ${v.verdict ?? "nothing"}` };
  if (lastBuild && lastBuild > v.updated) return { pass: false, why: "a builder finished after the last verifier pass" };
  return { pass: true, why: `verifier ${v.id} passed` };
}

const allClaims = (main: string, ws: Workspace): string[] => [...new Set(workers(main, ws).filter((r) => r.role === "builder" || r.role === "light").flatMap((r) => r.claims))];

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

type PrAsk = { title: string; body: string; tier: Tier; why: string; result?: string };

export async function openPr(ctx: Ctx, forge: Forge, leadId: string, o: PrAsk): Promise<PrRecord> {
  const { main, cfg } = ctx;
  const lead = getRun(main, leadId);
  if (!loadTemplate(main, lead.template).can.includes("pr")) throw new Error(`a ${lead.role} cannot open PRs`);
  if (lead.depth > 1) throw new Error("only the task's lead opens its PR; a sub-lead finishes and reports to it");
  const ws = getWorkspace(main, lead.workspace ?? "");
  if (!ws) throw new Error(`run ${leadId} has no workspace`);
  if (!TIERS.includes(o.tier)) throw new Error(`--tier must be one of ${TIERS.join(", ")}`);
  const src = taskSource(main, cfg.project).pick(ws.taskRef); // the branch-mode extras are this task's source's
  // Nothing else commits to the branch from here until its push is over.
  const release = src.holdBranch?.(ws.taskRef);
  let sent: ReturnType<typeof pushPr>;
  try { sent = pushPr(ctx, forge, src, ws, lead, o); }
  finally { release?.(); } // may commit queued notes, so pushPr has read the head already
  const { tier, floor, why, head, pr, files, base } = sent;
  const prev = getPr(main, ws.key);
  const forgeFails = prev?.number === pr.number ? prev.forgeFails : undefined; // still the same incident
  const rule = mergeRuleFor(cfg.project, { tier, base, files });
  const rec: PrRecord = { number: pr.number, url: pr.url, tier, floor, why, opened: prev?.opened ?? now(), pushed: now(), head, leadId, notes: prev?.notes ?? {}, reviews: prev?.reviews ?? [], forgeFails, base, rule };
  savePr(main, ws.key, rec);
  emit(main, { type: "pr.opened", runId: leadId, taskRef: ws.taskRef, data: { url: pr.url, tier, floor, head } });
  if (!src.needsResult) src.comment(ws.taskRef, `PR ${pr.url} (tier ${tier}: ${why}).`); // a branch-mode PR links itself
  if (needsReview(tier, rule)) {
    // Review runs beside pending CI, but never starts on red CI: checkPrs starts it once CI is no longer red.
    // A forge that cannot be read does not count as red.
    let red = false;
    try { red = forge.pr(forgeCwd(main, ws), pr.number).ci === "red"; } catch { /* not red: the parallel default */ }
    if (!red) await startReview(ctx, ws, rec);
  } else if (rule === "human") await tellOnce(ctx, ws, rec, `ready:${head}`, `PR for ${ws.taskRef} is ready for your merge (tier ${tier}): ${pr.url}`);
  return rec;
}

// Bring the branch up to date, check it, push it and open the PR.
function pushPr(ctx: Ctx, forge: Forge, src: TaskSource, ws: Workspace, lead: Run, o: PrAsk) {
  const { main, cfg } = ctx;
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
  const light = lead.role === "light";
  if (light) {
    const tasks = cfg.project.tasks;
    const problem = lightDiffProblem(cfg.project, lead.claims, files, changedLines(ws), tasks.source === "files" && tasks.writes === "branch" ? [`${tasks.dir}/**`] : []);
    if (problem) throw new Error(`this change is not light (${problem}), so the PR was not opened. Run \`${cfg.user.command ?? "0xagent"} escalate "<why>"\` to hand the task to a full lead.`);
  }
  // A light run does not pick its tier: the path floor does, so a reviewer runs only on a one-way door.
  const tier = light ? floor.tier : higher(o.tier, floor.tier);
  const why = light ? (floor.hits.length ? "light lane raised by the path floor" : "light lane: docs-only, status or copy change") : tier === o.tier ? o.why : `raised from ${o.tier} by the path floor`;
  forge.push(ws.worktree, ws.branch);
  const base = defaultBranch(main);
  const pr = forge.openPr({ worktree: ws.worktree, branch: ws.branch, base, title: o.title, body: report(main, ws, lead, o.body, tier, why, floor.hits) });
  return { tier, floor: floor.tier, why, pr, head: git(ws.worktree, ["rev-parse", "HEAD"]), files, base };
}

// ---- review on the PR (§5 step 6) ----

const live = (r: Run): boolean => !TERMINAL.includes(r.state);
const short = (sha?: string): string => (sha ?? "?").slice(0, 7);

// The note keys under which Olaf got a page about the PR that carries the lead's summary.
const paged = (pr: PrRecord): boolean => Object.keys(pr.notes).some((k) => /^(ready|review-failed|outside-claims):/.test(k));

// A lead's outcome while its PR is open waits for the pipeline's page about that PR, so Olaf gets one
// message per task: "held" (it opens the page), "late" (the page went out: a digest line), or null.
export function holdLeadSummary(main: string, workspace: string | undefined, text: string): "held" | "late" | null {
  const pr = workspace ? getPr(main, workspace) : null;
  if (!pr || pr.closed) return null;
  if (paged(pr)) return "late";
  pr.notes.leadSummary = text;
  pr.notes.leadSummaryAt = now();
  savePr(main, workspace!, pr);
  return "held";
}

// What was proven on this PR: the last verifier's and the head review's verdicts.
function proofOf(main: string, ws: Workspace, pr: PrRecord, verify: Verify): string {
  const v = verdict(main, ws, verify);
  const review = reviewAt(main, pr, pr.head);
  const via = pr.covered && pr.covered.head === pr.head ? ` (PASS at ${short(pr.covered.by)} plus a clean merge-in of the target)` : "";
  return [`verifier: ${v.pass ? "pass" : v.why}`, needsReview(pr.tier, "human") || pr.reviews?.length ? `review at ${short(pr.head)}: ${review ?? "none yet"}${via}` : ""].filter(Boolean).join("; ");
}

// The lead's held summary. If a verifier started after the lead wrote it and gave a verdict, the text may
// describe a state that is gone, so it says so and carries the current verdict.
function leadSummary(main: string, ws: Workspace, pr: PrRecord, verify: Verify): string {
  const at = pr.notes.leadSummaryAt;
  const later = at && workers(main, ws).some((r) => r.role === "verifier" && r.verdict && r.created > at);
  return later ? `Since the lead's note below, another verifier ran. ${proofOf(main, ws, pr, verify)}.\nThe lead's earlier note: ${pr.notes.leadSummary}` : pr.notes.leadSummary;
}

// Tell Olaf something once per key (a head commit, a verdict), never twice, as a decision page:
// the PR to merge plus the task's open asks, the proof and the links.
async function tellOnce(ctx: Ctx, ws: Workspace, pr: PrRecord, key: string, text: string): Promise<void> {
  if (pr.notes[key]) return;
  pr.notes[key] = now();
  savePr(ctx.main, ws.key, pr);
  const page = makePage(ctx.main, { taskRef: ws.taskRef, answer: pr.notes.leadSummary ? `${leadSummary(ctx.main, ws, pr, ctx.cfg.project.verify)}\n${text}` : text, decisions: openAsksFor(ctx.main, ws.taskRef), beforeAfter: [], proof: proofOf(ctx.main, ws, pr, ctx.cfg.project.verify), links: [pr.url] });
  await push(ctx.main, ctx.runtime, { kind: "tell", taskRef: ws.taskRef, pageId: page.id, text: renderPage(ctx.main, page, ctx.cfg.user.command ?? "0xagent") });
}

// Starts a fresh reviewer on a head (the PR's own by default), as a child of the lead so the lead hears its verdict.
// A review that is still running is never stopped, whatever happened since (a push, red CI): while one is live
// nothing starts, and checkPrs starts the follow-up for the new head once it settles. Only FAIL verdicts count
// against MAX_REVIEWS; MAX_TOTAL_REVIEWS bounds all verdicts. At either limit the PR goes to Olaf instead.
export async function startReview(ctx: Ctx, ws: Workspace, pr: PrRecord, at: string | undefined = pr.head): Promise<Run | null> {
  const { main } = ctx;
  const head = fullSha(at);
  if (!head) {
    emit(main, { type: "review.error", taskRef: ws.taskRef, data: { error: `no review was started: "${at ?? ""}" is not a full 40-character commit sha` } });
    return null;
  }
  const reviews = pr.reviews ?? (pr.reviews = []);
  const runOf = (r: Review): Run => getRun(main, r.runId);
  if (reviews.some((r) => r.sha === head && (live(runOf(r)) || runOf(r).verdict))) return null; // this head is reviewed or under review
  if (reviews.some((r) => live(runOf(r)))) return null; // an earlier review is in flight: it finishes first
  if (ensureCoverage(ctx, ws, pr, head, pr.base ?? defaultBranch(main))) return null; // a PASS already covers this head
  const verdicts = reviews.filter((r) => runOf(r).verdict);
  const fails = verdicts.filter((r) => runOf(r).verdict === "fail").length;
  if (fails >= MAX_REVIEWS) {
    await tellOnce(ctx, ws, pr, `review-limit:${head}`, `PR for ${ws.taskRef} changed after its ${MAX_REVIEWS} failed reviews, so it needs your review and merge (tier ${pr.tier}): ${pr.url}`);
    return null;
  }
  if (verdicts.length >= MAX_TOTAL_REVIEWS) {
    await tellOnce(ctx, ws, pr, `review-total-limit:${head}`, `PR for ${ws.taskRef} changed after ${MAX_TOTAL_REVIEWS} finished reviews (PASS and FAIL together, the most one PR gets), so it needs your review and merge (tier ${pr.tier}): ${pr.url}`);
    return null;
  }
  let lead = getRun(main, pr.leadId);
  if (!live(lead)) lead = setRunState(main, lead.id, "working", { nudged: false }); // the PR still needs an owner
  const last = verdicts.at(-1);
  const round = verdicts.length + 1;
  const handoff = [
    `Review PR #${pr.number} (${pr.url}) for task ${ws.taskRef}, tier ${pr.tier}, at head ${head}. Round ${round}: FAIL ${fails} of ${MAX_REVIEWS} allowed so far, review ${round} of at most ${MAX_TOTAL_REVIEWS}.`,
    `The change is \`git diff ${diffBase(ws)}...${head}\` in your worktree. Read the task file, AGENTS.md, the ADRs and principles it points to, and the PR body (\`gh pr view ${pr.number}\`).`,
    last ? `Round ${round - 1} said ${runOf(last).verdict} at ${short(last.sha)}: ${runOf(last).result ?? "no result file"}. Check that its blocking findings are fixed; raise new ones only for proven breaks.` : "",
    `Finish with \`--verdict pass\` or \`--verdict fail\`. Start the result with \`PASS ${short(head)}\` or \`FAIL ${short(head)}\`, then the findings, each marked blocking or not. 0xagent posts your result on the PR; do not comment yourself.`,
  ].filter(Boolean).join("\n\n");
  try {
    const run = await spawn(ctx, { template: "reviewer", handoff, parentId: lead.id, byKernel: true, startedBy: { kind: "run", name: lead.id } });
    reviews.push({ runId: run.id, sha: head });
    savePr(main, ws.key, pr);
    emit(main, { type: "review.started", runId: run.id, taskRef: ws.taskRef, data: { pr: pr.url, sha: head, round } });
    return run;
  } catch (e) {
    emit(main, { type: "review.error", taskRef: ws.taskRef, data: { error: (e as Error).message } });
    await tellOnce(ctx, ws, pr, `review-error:${head}`, `The reviewer for ${ws.taskRef} could not start (${(e as Error).message.split("\n")[0]}), so the PR needs your review: ${pr.url}`);
    return null;
  }
}

// The verdict of the review at this head: pass, fail, or none yet.
// A head that is an earlier PASS plus a clean merge-in of the target counts as passed (ensureCoverage).
export function reviewAt(main: string, pr: PrRecord, head?: string): "pass" | "fail" | null {
  const h = fullSha(head); // exact, full shas only: a prefix never matches
  if (!h) return null;
  const r = (pr.reviews ?? []).filter((r) => r.sha === h).map((r) => getRun(main, r.runId)).find((run) => run.verdict);
  return r?.verdict ?? (pr.covered?.head === h ? "pass" : null);
}

// Looks for a PASS on an older head that still covers this one (src/coverage.ts) and records it on the PR.
// Not when this head has a review of its own, running or finished. Git is touched only when an older PASS exists.
export function ensureCoverage(ctx: Ctx, ws: Workspace, pr: PrRecord, head: string | undefined, base: string): boolean {
  const h = fullSha(head);
  if (!h) return false; // coverage binds to a full sha only
  head = h;
  if (pr.covered?.head === head) return true;
  const { main } = ctx;
  const reviews = pr.reviews ?? [];
  if (reviews.some((r) => r.sha === head)) return false;
  const passes = reviews.filter((r) => isFullSha(r.sha) && getRun(main, r.runId).verdict === "pass").reverse();
  for (const r of passes) {
    let c;
    try { c = coveredBy(forgeCwd(main, ws), r.sha, head, base); } catch (e) { emit(main, { type: "review.coverage.error", taskRef: ws.taskRef, data: { error: (e as Error).message.split("\n")[0] } }); continue; }
    if (!c.covered) continue;
    pr.covered = { head, by: r.sha, target: c.target ?? "", at: now() };
    savePr(main, ws.key, pr);
    emit(main, { type: "review.covered", taskRef: ws.taskRef, data: { pr: pr.url, head, by: r.sha, target: c.target, why: c.why } });
    return true;
  }
  return false;
}

// Posts finished reviews on the PR and tells Olaf what is his: a reviewed PR he merges, or a second FAIL.
async function settleReviews(ctx: Ctx, forge: Forge, ws: Workspace, pr: PrRecord, head: string | undefined, rule: MergeRule): Promise<void> {
  const { main } = ctx;
  const reviews = pr.reviews ?? [];
  for (const [i, r] of reviews.entries()) {
    const run = getRun(main, r.runId);
    if (r.posted || live(run)) continue;
    r.posted = true;
    savePr(main, ws.key, pr);
    if (!run.verdict) continue; // stopped as stale, or failed without a verdict: the lead was told
    let body = "";
    try { body = readFileSync(run.result ?? "", "utf8").trim(); } catch { body = "(no result file)"; }
    try { forge.comment(forgeCwd(main, ws), pr.number, `**0xagent review** · round ${i + 1} · ${run.verdict.toUpperCase()} at \`${short(r.sha)}\` · ${run.stamp.model}\n\n${body}`); }
    catch (e) { emit(main, { type: "forge.error", taskRef: ws.taskRef, data: { error: `comment: ${(e as Error).message}` } }); }
    emit(main, { type: "review.done", runId: run.id, taskRef: ws.taskRef, data: { verdict: run.verdict, sha: r.sha } });
  }
  const fails = reviews.filter((r) => getRun(main, r.runId).verdict === "fail").length;
  const now_ = reviewAt(main, pr, head);
  if (now_ === "fail" && fails >= MAX_REVIEWS) {
    if (!pr.notes[`review-failed:${head}`]) emit(main, { type: "review.failed.twice", taskRef: ws.taskRef, data: { pr: pr.url, sha: head } }); // once per head, like the page
    await tellOnce(ctx, ws, pr, `review-failed:${head}`, `PR for ${ws.taskRef} failed review ${fails} times; you decide (merge, steer the lead, or close it). The findings are on the PR: ${pr.url}`);
  }
  if (now_ === "pass" && rule === "human") {
    await tellOnce(ctx, ws, pr, `ready:${head}`, `PR for ${ws.taskRef} passed review and is ready for your merge (tier ${pr.tier}): ${pr.url}`);
  }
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
  // A lead summary still held (no page went out, e.g. an auto-merge) is the task's one outcome message.
  const held = pr.notes.leadSummary && !paged(pr);
  // A merged task needs nothing from Olaf: digest, unless the decision model says it matters. A failed one wakes him.
  if (held) await deliver(main, ctx.runtime, status === "done" ? "digest" : "tell", ws.taskRef, `${ws.taskRef} ${status}: ${summary} ${pr.url}\n${leadSummary(main, ws, pr)}`);
  else if (route !== "log") await deliver(main, ctx.runtime, route, ws.taskRef, `${ws.taskRef} ${status}: ${summary} ${pr.url}`);
  try { removeWorkspace(main, ws); } catch (e) { emit(main, { type: "workspace.kept", taskRef: ws.taskRef, data: { error: (e as Error).message } }); }
  if (ws.projectId && ctx.runtime.closeWorkspace) await ctx.runtime.closeWorkspace(ws.projectId).catch((e) => emit(main, { type: "workspace.kept", taskRef: ws.taskRef, data: { error: `project: ${(e as Error).message}` } }));
}

async function forgeFailed(ctx: Ctx, ws: Workspace, error: string): Promise<void> {
  const pr = getPr(ctx.main, ws.key)!; // read again: the lead may have run `pr` while gh was failing
  const fails = (pr.forgeFails ??= { count: 0 });
  fails.count++;
  const tell = !fails.told && fails.count >= FORGE_FAILS;
  if (tell) fails.told = now(); // saved before sending: an incident is never sent twice
  savePr(ctx.main, ws.key, pr);
  if (tell) await stall(ctx.main, ctx.runtime, { taskRef: ws.taskRef, text: `${ws.taskRef}: checking PR ${pr.url} has failed ${fails.count} times in a row, so 0xagent cannot merge or close it. ${error.slice(0, 600)}` }, { pr: pr.url, failures: fails.count, error });
}

// The merge rule for a PR as the forge reports it. When the forge cut the file list short and some rule is scoped by
// path, a file that is not listed could change which rule applies, so the PR fails closed to human.
export function ruleOf(project: Pick<ProjectConfig, "merge" | "mergeRules">, tier: Tier, base: string, s: Pick<PrState, "files" | "changedFiles">): MergeRule {
  const cut = s.changedFiles !== undefined && s.changedFiles > s.files.length;
  if (cut && (project.mergeRules ?? []).some((r) => r.paths)) return "human";
  return mergeRuleFor(project, { tier, base, files: s.files });
}

// Why this PR cannot merge right now, from what the forge says about its CI and mergeability; null when it can.
// One definition for the watcher's auto-merge and the manual override.
export function mergeGate(s: PrState, pr: PrRecord): string | null {
  if (s.ci === "red") return `CI failed: ${s.failing.join(", ") || "a check"}`;
  if (s.ci === "pending") return "CI is still running";
  if (s.mergeable === false) return "the PR conflicts with its base";
  if (s.mergeable === null) return "the forge has not computed whether it is mergeable yet";
  if (s.ci === "none" && Date.now() - Date.parse(pr.pushed ?? pr.opened) < NO_CI_GRACE_MS) return "no CI checks yet, and the PR was pushed less than 15 minutes ago (CI may not have registered)"; // CI may not have registered yet
  return null;
}

// One pass over every open PR: close merged or closed ones, merge what policy allows, tell the lead
// about red CI. Returns how many PRs are still open.
export async function checkPrs(ctx: Ctx, forge: Forge): Promise<number> {
  const { main, cfg } = ctx;
  let open = 0;
  for (const ws of listWorkspaces(main).filter((w) => !(w as any).removed)) {
    let pr = getPr(main, ws.key);
    if (!pr || pr.closed) continue;
    let s;
    try { s = forge.pr(forgeCwd(main, ws), pr.number); }
    catch (e) {
      emit(main, { type: "forge.error", taskRef: ws.taskRef, data: { error: (e as Error).message } });
      await forgeFailed(ctx, ws, (e as Error).message);
      open++;
      continue;
    }
    pr = getPr(main, ws.key)!; // read again: the lead may have run `pr` while gh was running
    if (pr.forgeFails) { delete pr.forgeFails; savePr(main, ws.key, pr); } // the incident is over
    if (s.state === "MERGED") { await closeTask(ctx, ws, pr, "done", `PR #${pr.number} merged`, pr.notes.auto ? "digest" : "log"); continue; }
    if (s.state === "CLOSED") { await closeTask(ctx, ws, pr, "failed", `PR #${pr.number} closed without merging`, "tell"); continue; }
    open++;
    const head = s.head ?? pr.head;
    const base = s.base ?? pr.base ?? defaultBranch(main);
    const rule = ruleOf(cfg.project, pr.tier, base, s);
    const full = fullSha(head);
    const reviewed = needsReview(pr.tier, rule);
    if (reviewed && head && !full && !pr.notes[`review-skipped:${head}`]) { // said once per head, not on every pass
      pr.notes[`review-skipped:${head}`] = now();
      savePr(main, ws.key, pr);
      emit(main, { type: "review.error", taskRef: ws.taskRef, data: { error: `the forge's head "${head}" is not a full 40-character commit sha, so no review or coverage is bound to it` } });
    }
    if (reviewed) ensureCoverage(ctx, ws, pr, head, base);
    await settleReviews(ctx, forge, ws, pr, head, rule);
    // A head that has no review yet (it moved while one ran, or it was deferred while CI was red) gets one now:
    // not on red CI, not while any review is still running, not for a head that has a review entry (a failed
    // run is not retried on every pass) or an earlier start error.
    if (reviewed && full && s.ci !== "red" && pr.covered?.head !== full && !(pr.reviews ?? []).some((r) => r.sha === full) && !pr.notes[`review-error:${full}`]) await startReview(ctx, ws, pr, full);
    // A note is sent once per occurrence: clear it once its condition is gone, so a second red CI or
    // a second conflict is reported again.
    const clear = (key: string): void => { if (pr.notes[key]) { delete pr.notes[key]; savePr(main, ws.key, pr); } };
    if (s.ci !== "red") clear("ci");
    if (s.mergeable !== false) clear("conflict");
    if (s.ci === "red") { await noteLead(ctx, ws, pr, "ci", `CI failed on PR #${pr.number}: ${s.failing.join(", ")}. ${getRun(main, pr.leadId).role === "light" ? "Fix it yourself, or `escalate` if the fix is not light, then run `pr` again." : `Send the failure to the builder that owns it with \`resume <run-id>\` (its session stays warm), then ${cfg.project.verify === "ci-and-review" ? "" : "re-verify and "}run \`pr\` again.`}`); continue; }
    if (s.mergeable === false) { await noteLead(ctx, ws, pr, "conflict", `PR #${pr.number} conflicts with its base. Have a builder merge the base branch in and resolve it.`); continue; }
    if (rule === "human" || pr.hold || mergeGate(s, pr)) continue;
    if (needsReview(pr.tier, rule) && reviewAt(main, pr, head) !== "pass") continue; // the reviewer's verdict reaches the lead itself
    const v = verdict(main, ws, cfg.project.verify);
    if (!v.pass) { await noteLead(ctx, ws, pr, "auto", `PR #${pr.number} waits to auto-merge: ${v.why}.`); continue; }
    const claims = [...allClaims(main, ws), ...(cfg.project.tasks.source === "files" && cfg.project.tasks.writes === "branch" ? [`${cfg.project.tasks.dir}/**`] : [])];
    const outside = s.files.filter((f) => !claimed(claims, f));
    if (outside.length) { await noteLead(ctx, ws, pr, "auto", `PR #${pr.number} touches files outside the builders' claims (${outside.slice(0, 5).join(", ")}), so it needs Olaf's merge.`); await tellOnce(ctx, ws, pr, `outside-claims:${head}`, `PR for ${ws.taskRef} changed files outside its claims; it needs your merge: ${pr.url}`); continue; }
    if (!head) continue; // a merge is pinned to the head that was checked; without one there is nothing to pin
    if (getPr(main, ws.key)?.hold) continue; // held while this pass ran
    try {
      forge.merge(forgeCwd(main, ws), pr.number, head);
      pr.notes.auto = `merged ${now()}: ${v.why}${needsReview(pr.tier, rule) ? `, review passed at ${short(head)}${pr.covered?.head === head ? ` (covers via ${short(pr.covered.by)})` : ""}` : ""}, CI ${s.ci}`;
      savePr(main, ws.key, pr);
      emit(main, { type: "merge.auto", taskRef: ws.taskRef, data: { pr: pr.url, sha: head, why: pr.notes.auto } });
    } catch (e) {
      await noteLead(ctx, ws, pr, "merge", `auto-merge of PR #${pr.number} failed: ${(e as Error).message.split("\n")[0]}`);
    }
  }
  return open;
}

// A light run that escalates hands its open PR to the lead that takes the task over.
export function handOverPr(main: string, key: string, leadId: string): void {
  const pr = getPr(main, key);
  if (pr && !pr.closed) savePr(main, key, { ...pr, leadId });
}

export const hasOpenPr = (main: string, workspace: string | undefined): boolean => {
  const pr = workspace ? getPr(main, workspace) : null;
  return Boolean(pr && !pr.closed);
};

export const readBody = (file?: string, text?: string): string => (file ? readFileSync(file, "utf8") : text ?? "");

// ---- hold and the manual merge ----

// The open PR a person means: its number, its URL, or its task (ref or workspace key).
export function findPr(main: string, ref: string): { ws: Workspace; pr: PrRecord } | null {
  const r = ref.trim().replace(/^#/, "").replace(/\/+$/, "");
  for (const ws of listWorkspaces(main)) {
    const pr = ws && !(ws as any).removed ? getPr(main, ws.key) : null;
    if (!pr || pr.closed) continue;
    if (String(pr.number) === r || ws.taskRef === r || ws.key === workspaceKey(r) || r === pr.url || r.startsWith(`${pr.url}/`)) return { ws, pr };
  }
  return null;
}

const need = (main: string, ref: string): { ws: Workspace; pr: PrRecord } => {
  const f = findPr(main, ref);
  if (!f) throw new Error(`no open PR for "${ref}": pass a PR number, its URL or its task ref`);
  return f;
};

const who = (b: Starter): string => `${b.kind} ${b.name}`;

export function holdPr(main: string, ref: string, o: { reason?: string; by: Starter }): PrRecord {
  const { ws, pr } = need(main, ref);
  const hold: Hold = { reason: o.reason?.trim() || "no reason given", by: o.by, at: now() };
  writePr(main, ws.key, { ...(getPr(main, ws.key) ?? pr), hold });
  emit(main, { type: "pr.hold", taskRef: ws.taskRef, data: { pr: pr.url, number: pr.number, reason: hold.reason, by: o.by } });
  return { ...pr, hold };
}

export function unholdPr(main: string, ref: string, o: { by: Starter }): { pr: PrRecord; was: Hold | null } {
  const { ws, pr } = need(main, ref);
  const cur = getPr(main, ws.key) ?? pr;
  const { hold, ...rest } = cur;
  if (hold) {
    writePr(main, ws.key, rest);
    emit(main, { type: "pr.unhold", taskRef: ws.taskRef, data: { pr: pr.url, number: pr.number, by: o.by, wasHeldBy: hold.by, reason: hold.reason } });
  }
  return { pr: rest, was: hold ?? null };
}

export function heldPrs(main: string): { taskRef: string; pr: PrRecord }[] {
  return listWorkspaces(main).filter((w) => !(w as any).removed).flatMap((ws) => { const pr = getPr(main, ws.key); return pr && !pr.closed && pr.hold ? [{ taskRef: ws.taskRef, pr }] : []; });
}

// Olaf's override of the merge policy: merge this exact head, and write down who did it and why.
// Every refusal throws with the reason; nothing is merged unless all checks hold.
export function mergeManually(ctx: Ctx, forge: Forge, ref: string, o: { reviewed: string; reason: string; by: Starter }): { pr: PrRecord; sha: string } {
  const { main } = ctx;
  if (!o.reviewed.trim()) throw new Error("merge needs --reviewed <sha>: the commit you reviewed");
  if (!o.reason.trim()) throw new Error("merge needs --reason \"<why>\": it goes in the audit log");
  const { ws, pr } = need(main, ref);
  if (pr.hold) throw new Error(`PR #${pr.number} is held (${pr.hold.reason}, by ${who(pr.hold.by)}); run unhold first`);
  const s = forge.pr(forgeCwd(main, ws), pr.number);
  if (s.state !== "OPEN") throw new Error(`PR #${pr.number} is ${s.state.toLowerCase()}, not open`);
  if (!s.head) throw new Error(`the forge did not report the head of PR #${pr.number}, so the merge cannot be pinned`);
  const given = o.reviewed.trim().toLowerCase();
  if (!/^[0-9a-f]{7,40}$/.test(given)) throw new Error(`--reviewed ${o.reviewed} is not a commit sha (7 to 40 hex characters)`);
  if (!s.head.toLowerCase().startsWith(given)) throw new Error(`--reviewed ${short(given)} is not the head of PR #${pr.number}, which is ${s.head}: the PR moved or you reviewed another commit. Nothing was merged.`);
  const blocked = mergeGate(s, pr);
  if (blocked) throw new Error(`PR #${pr.number} cannot be merged now: ${blocked}. Nothing was merged.`);
  try { forge.merge(forgeCwd(main, ws), pr.number, s.head); }
  catch (e) { throw new Error(`the forge refused to merge PR #${pr.number} at ${short(s.head)}: ${(e as Error).message.split("\n")[0]}`); }
  const fresh = getPr(main, ws.key) ?? pr;
  fresh.notes.manual = `merged ${now()} by ${who(o.by)}: ${o.reason.trim()}`;
  savePr(main, ws.key, fresh);
  emit(main, { type: "merge.manual", taskRef: ws.taskRef, data: { pr: pr.url, number: pr.number, sha: s.head, reason: o.reason.trim(), caller: o.by, ci: s.ci, tier: pr.tier } });
  return { pr: fresh, sha: s.head };
}
