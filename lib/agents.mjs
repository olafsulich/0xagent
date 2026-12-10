// <jobDir>/agents.json: who each agent of a job is, keyed by the pane id (hc) or the T3 thread id (t3).
// A T3 agent gets no per-thread env or argv (only T3CODE_THREAD_ID), so the hooks look themselves
// up here; an hc pane still carries OXAGENT_JOB / OXAGENT_WORKER, which win. 0xagent writes a record at every
// start, handoff and close; the first hook call of a session adds its sessionId and transcriptPath.
// Records are never deleted: a closed agent keeps its record with state "closed".
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import * as brand from "./brand.mjs";

export const ROLES = ["orchestrator", "worker", "verifier"];

export const agentsFile = (jobDir) => join(jobDir, "agents.json");

// The map, or {} when it is missing or corrupt.
export function readAgents(jobDir) {
  try {
    const got = JSON.parse(readFileSync(agentsFile(jobDir), "utf8"));
    return got && typeof got === "object" && !Array.isArray(got) ? got : {};
  } catch {
    return {};
  }
}

function writeAgents(jobDir, map) {
  const file = agentsFile(jobDir);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(map, null, 2)}\n`);
  renameSync(tmp, file);
}

function update(jobDir, key, fn) {
  if (!jobDir || !key) return null;
  const map = readAgents(jobDir);
  const next = fn(map[key] || null);
  if (!next) return map[key] || null;
  map[key] = next;
  writeAgents(jobDir, map);
  return next;
}

// Starts or refreshes one agent: merges the fields, marks it live. A sessionId/transcriptPath the
// hook already recorded stays.
export function recordAgent(jobDir, key, { worker, role, backend, pane, threadId } = {}, { now = () => new Date().toISOString() } = {}) {
  return update(jobDir, key, (old) => {
    const rec = { ...(old || {}) };
    for (const [k, v] of Object.entries({ worker, role, backend, pane, threadId })) if (v !== undefined) rec[k] = v;
    rec.state = "live";
    rec.at = now();
    delete rec.closedAt;
    return rec;
  });
}

export function closeAgent(jobDir, key, { now = () => new Date().toISOString() } = {}) {
  return update(jobDir, key, (old) => (old ? { ...old, state: "closed", closedAt: now() } : null));
}

// The first hook call of a session wins; later calls (or another session) never overwrite it.
export function recordSession(jobDir, key, { sessionId, transcriptPath } = {}) {
  return update(jobDir, key, (old) => {
    if (!old || old.sessionId || !sessionId) return null;
    return { ...old, sessionId, ...(transcriptPath ? { transcriptPath } : {}) };
  });
}

// The job record next to the job dir (<jobs>/<id>.json), or null.
function readJob(jobDir) {
  try {
    return JSON.parse(readFileSync(`${resolve(jobDir)}.json`, "utf8"));
  } catch {
    return null;
  }
}

function envRole(worker, jobDir, map) {
  if (worker === "orchestrator") return "orchestrator";
  const rec = Object.values(map).find((r) => r?.worker === worker && ROLES.includes(r.role));
  if (rec?.role === "verifier") return "verifier";
  const w = (readJob(jobDir)?.workers || []).find((x) => x?.name === worker);
  return w?.role === "verifier" ? "verifier" : "worker";
}

// The live record of a worker name (the newest when several), for an env-identified agent.
function keyOfWorker(map, worker) {
  let best = null;
  for (const [key, r] of Object.entries(map)) {
    if (r?.worker !== worker || r.state === "closed") continue;
    if (!best || String(r.at || "") >= String(best[1].at || "")) best = [key, r]; // ties: the later write
  }
  return best?.[0] || null;
}

// Who is calling: { job, worker, role, key, source } or null. OXAGENT_JOB/OXAGENT_WORKER (the
// twins) win with source "env"; else T3CODE_THREAD_ID through agents.json with source "map".
export function resolveIdentity({ env = process.env, jobDir } = {}) {
  if (!jobDir) return null;
  const map = readAgents(jobDir);
  const envJob = brand.env("JOB", env);
  const envWorker = brand.env("WORKER", env);
  if (envJob && envWorker) {
    return { job: envJob, worker: envWorker, role: envRole(envWorker, jobDir, map), key: keyOfWorker(map, envWorker), source: "env" };
  }
  const thread = env.T3CODE_THREAD_ID;
  const rec = thread ? map[thread] : null;
  if (!rec?.worker) return null;
  const role = ROLES.includes(rec.role) ? rec.role : rec.worker === "orchestrator" ? "orchestrator" : "worker";
  return { job: basename(resolve(jobDir)), worker: rec.worker, role, key: thread, source: "map" };
}
