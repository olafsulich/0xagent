// Pane hygiene (docs/pane-hygiene.md): pure functions that say which panes and worktrees are stale.
// Nothing here reads the disk, a process table or a terminal backend: bin/0xagent.mjs passes what it
// found in, and gets a classification back. A running job's panes are never stale by this module's
// rules, except a running job's orchestrator that has sat idle on a worker result nobody read.

export const DEFAULT_IDLE_MINUTES = 30;
export const FINISHED = new Set(["done", "stopped", "failed"]);

// Idle minutes from .0xagent/config.json ({"hygiene": {"idleMinutes": 30}}), an explicit --idle-minutes
// value first. Anything that is not a number >= 0 falls back to the default.
export function idleMinutes(cfg, flag) {
  const pick = (v) => {
    if (v === undefined || v === null || v === "" || v === true) return undefined;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : undefined;
  };
  return pick(flag) ?? pick(cfg?.hygiene?.idleMinutes) ?? DEFAULT_IDLE_MINUTES;
}

// A worker or verifier has finished when it was closed or retired, or when its result file is written
// and its agent is no longer working or blocked. state: { resultExists, agentStatus }.
export function workerFinished(worker, state = {}) {
  if (!worker) return false;
  if (worker.closed || worker.retired) return true;
  if (state.agentStatus === "working" || state.agentStatus === "blocked") return false;
  return Boolean(state.resultExists);
}

// The isDone predicate behind the pane cap. A pane is done when its job is known and not live
// (done, stopped, failed; review counts as live), or when it is a worker or verifier pane whose worker has
// finished. An orchestrator pane of a live job, a pane of a job this repo does not know, and a
// worker with no record are never done: the cap errs on counting too many.
//   jobs: Map or object of job id -> job; live: Set of live statuses
//   workerState(job, worker) -> { resultExists, agentStatus }
export function paneIsDone({ job: id, worker }, { jobs, live, workerState = () => ({}) }) {
  const job = jobs instanceof Map ? jobs.get(id) : jobs?.[id];
  if (!job) return false;
  if (!live.has(job.status)) return true;
  if (!worker) return false;
  const rec = [...(job.workers || [])].reverse().find((w) => w?.name === worker);
  return workerFinished(rec, rec ? workerState(job, rec) : {});
}

// Panes the pre-/proc fallback counts for a repo's jobs: the same rule, from the job records alone.
// A pane of a job that is not live, or of a finished worker, is not counted.
export function recordedLivePanes(jobs, { live, workerState = () => ({}) }) {
  let n = 0;
  for (const job of jobs) {
    if (!live.has(job.status)) continue;
    if (job.pane) n++;
    for (const w of job.workers || []) {
      if (!w?.pane || w.pane === job.pane || w.closed) continue;
      if (!workerFinished(w, workerState(job, w))) n++;
    }
  }
  return n;
}

// Every pane a job record names: its orchestrator, its workers and verifier, the orchestrators
// that a context handoff replaced. closed: the record says it was closed.
export function recordedPanes(job) {
  const out = [];
  if (job.pane) out.push({ pane: job.pane, role: "orchestrator", name: job.agent || "orchestrator", closed: Boolean(job.cleanup?.orchestrator?.pane === job.pane) });
  for (const w of job.workers || []) if (w?.pane) out.push({ pane: w.pane, role: w.role === "verifier" ? "verifier" : "worker", name: w.name, closed: Boolean(w.closed) });
  for (const r of job.retiredLeads || []) if (r?.pane) out.push({ pane: r.pane, role: "old orchestrator", name: r.name || "old orchestrator", closed: Boolean(r.closed) });
  const seen = new Set();
  return out.filter((p) => !seen.has(p.pane) && seen.add(p.pane));
}

// Panes of finished jobs that still exist. panes: Set of pane ids the backend lists, or null when it
// cannot say (then every recorded, not-closed pane is reported; closing a gone pane is harmless).
// A job opted out with --keep is left alone.
export function finishedJobPanes(jobs, panes) {
  const out = [];
  for (const job of jobs) {
    if (!FINISHED.has(job.status) || job.keep || job.backend === "t3") continue;
    for (const p of recordedPanes(job)) {
      if (p.closed) continue;
      if (panes && !panes.has(p.pane)) continue;
      out.push({ job: job.id, status: job.status, ...p });
    }
  }
  return out;
}

// 0xagent-tagged panes (/proc: { pid, job, worker }) whose job id no job record of this repo carries.
// classify callers pass the panes the caller already found to have no record anywhere.
export function untiedTaggedPanes(tagged, jobs) {
  if (!Array.isArray(tagged)) return [];
  const known = new Set(jobs.map((j) => j.id));
  return tagged.filter((p) => p.job && !known.has(p.job));
}

// Every pane id, terminal address and agent name the given job records claim, any status. Pure.
export function claimedBy(jobs) {
  const panes = new Set();
  const names = new Set();
  for (const j of jobs) {
    for (const p of recordedPanes(j)) panes.add(p.pane);
    if (typeof j.lead === "string") panes.add(j.lead);
    if (typeof j.lead?.pane === "string") panes.add(j.lead.pane);
    if (j.agent) names.add(j.agent);
    for (const w of [...(j.workers || []), ...(j.retiredLeads || [])]) {
      for (const n of [w?.name, w?.from]) if (n) names.add(n);
    }
  }
  return { panes, names };
}

// 0xagent's own terminal names: a lead is j<job id without dashes> (agentName in bin/0xagent.mjs), a worker is a name a job record holds.
const LEAD_NAME = /^j\d{8,}/;

// The one rule for "this pane is not 0xagent's": a pane is unowned only when every proof holds. Missing data
// (no cwd, an unreadable listing entry) is never proof, so the pane is kept. listed: the backend's own listing
// ({ pane_id, terminal_id, name, hc_name, cwd }); jobs: every job record of this repo and of every repo found;
// oxagentRootOf(cwd): the nearest ancestor holding .0xagent/ (a repo, or a worktree under its state dir), else null,
// or undefined when it cannot be told; registryOk: false when the per-user repo registry cannot be read; taggedCwds: cwds of OXAGENT_JOB tagged processes, or null when
// /proc cannot be read. Returns { unowned: [{ pane, status }], kept: [{ pane, why }] }.
export function proveUnowned(listed, { jobs, oxagentRootOf, taggedCwds, registryOk = true }) {
  const out = { unowned: [], kept: [] };
  if (!Array.isArray(listed)) return out;
  const claimed = claimedBy(jobs);
  for (const p of listed) {
    if (!p?.pane_id) continue;
    const status = p.agent_status || "unknown";
    const keep = (why) => out.kept.push({ pane: p.pane_id, status, why });
    if (claimed.panes.has(p.pane_id) || (p.terminal_id && claimed.panes.has(p.terminal_id))) continue; // named: a job's, never listed as unowned
    const names = [...new Set([p.name, p.hc_name].filter(Boolean))];
    const cwd = typeof p.cwd === "string" && p.cwd ? p.cwd : null;
    if (names.some((n) => claimed.names.has(n) || LEAD_NAME.test(n))) keep(`its name ${names.join("/")} is 0xagent's`);
    else if (!registryOk) keep("the repo registry cannot be read");
    else if (!cwd) keep("its cwd is unknown");
    else if (!Array.isArray(taggedCwds)) keep("the process table cannot be read");
    else if (taggedCwds.includes(cwd)) keep("an 0xagent-tagged process runs in its cwd");
    else {
      const root = oxagentRootOf(cwd);
      if (root === undefined) keep("its cwd could not be checked");
      else if (root) keep(`its cwd is inside 0xagent state of ${root}`);
      else out.unowned.push({ pane: p.pane_id, status });
    }
  }
  return out;
}

// Panes the backend lists that no job record names and that prove unowned (see proveUnowned). Listed, never
// closed unless the caller passes --include-unowned.
export function unownedPanes(listed, jobs, proof = {}) {
  return proveUnowned(listed, { jobs, oxagentRootOf: () => null, taggedCwds: [], ...proof }).unowned;
}

// The guard every cleanup pane close goes through. May this pane be closed? jobs: every job record known (any
// repo); job: the record the pane is attributed to (fresh from disk), or null for an unowned pane. A pane
// whose job, or any job that names it, is not done/stopped/failed is refused. Returns { ok, why }.
export function mayClosePane(pane, { job = null, jobs = [] } = {}) {
  if (job && !FINISHED.has(job.status)) return { ok: false, why: `job ${job.id} is ${job.status || "unknown"}` };
  for (const j of jobs) {
    if (FINISHED.has(j.status) || (job && j.id === job.id)) continue;
    if (claimedBy([j]).panes.has(pane)) return { ok: false, why: `job ${j.id} (${j.status || "unknown"}) names it` };
  }
  return { ok: true, why: "" };
}

// Orchestrators of running jobs that sat idle longer than idleMs while a worker result exists that
// the orchestrator was never woken for. unwoken(job) -> names of workers with such a result.
export function idleOrchestrators(jobs, { now, idleMs, lastActivity, unwoken }) {
  const out = [];
  for (const job of jobs) {
    if (job.status !== "running" || !job.pane) continue;
    const last = lastActivity(job);
    if (!last || now - last <= idleMs) continue;
    const workers = unwoken(job);
    if (workers.length) out.push({ job: job.id, pane: job.pane, idleMinutes: Math.floor((now - last) / 60000), workers });
  }
  return out;
}

// Worktrees and branches of finished jobs that still exist. worktreeExists(job), mergedBranch(job):
// callbacks that look at git; mergedBranch(job) is the branch name when it is merged into the main branch, else null.
// An unmerged branch is the result, so it is not a leftover.
export function finishedLeftovers(jobs, { worktreeExists, mergedBranch }) {
  const out = [];
  for (const job of jobs) {
    if (!FINISHED.has(job.status) || job.keep) continue;
    const worktree = job.worktree && !job.worktreeRemoved && worktreeExists(job) ? job.worktree : null;
    const branch = mergedBranch(job) || null;
    if (worktree || branch) out.push({ job: job.id, status: job.status, worktree, branch });
  }
  return out;
}

// The whole check. Everything but `unowned` counts toward "something is stale".
export function classify(input) {
  const { jobs } = input;
  // foreignJobs: records of other repos that tagged panes here belong to; their panes are never unowned
  // and, when finished, are listed with the finished jobs.
  const all = [...jobs, ...(input.foreignJobs || [])];
  const report = {
    finished: finishedJobPanes(all, input.livePanes ?? null),
    untied: untiedTaggedPanes(input.tagged, jobs),
    idle: idleOrchestrators(jobs, input),
    leftovers: finishedLeftovers(jobs, input),
    unowned: input.unownedProof ? input.unownedProof.unowned : unownedPanes(input.listed, all),
    unattributed: input.unownedProof ? input.unownedProof.kept : [],
  };
  report.found = report.finished.length + report.untied.length + report.idle.length + report.leftovers.length;
  return report;
}

// The lines `0xagent cleanup --check` prints.
export function reportLines(r, { idleMinutes: idle = DEFAULT_IDLE_MINUTES } = {}) {
  const lines = [];
  const section = (title, rows) => {
    if (!rows.length) return;
    lines.push(`${title} (${rows.length}):`, ...rows.map((x) => `  ${x}`));
  };
  section("panes of finished jobs", r.finished.map((p) => `${p.job} [${p.status}] ${p.role} ${p.name} pane ${p.pane}`));
  section("0xagent-tagged panes not tied to any known job", r.untied.map((p) => `pid ${p.pid} job ${p.job}${p.worker ? ` worker ${p.worker}` : ""}`));
  section(`orchestrators idle over ${idle} min with an unread worker result`, r.idle.map((p) => `${p.job} pane ${p.pane} idle ${p.idleMinutes} min, result of ${p.workers.join(", ")} not woken`));
  section("worktrees and merged branches of finished jobs", r.leftovers.map((p) => `${p.job} [${p.status}]${p.worktree ? ` worktree ${p.worktree}` : ""}${p.branch ? ` branch ${p.branch} (merged)` : ""}`));
  section("not 0xagent's (owned by another tool; never closed unless --include-unowned)", r.unowned.map((p) => `pane ${p.pane} (${p.status})`));
  section("cannot be attributed (never closed, not even by --include-unowned)", (r.unattributed || []).map((p) => `pane ${p.pane} (${p.why})`));
  lines.push(r.found ? `hygiene: ${r.found} stale item(s); 0xagent cleanup closes the panes of finished jobs` : "hygiene: clean");
  return lines;
}
