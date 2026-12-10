import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { agentsFile, closeAgent, readAgents, recordAgent, recordSession, resolveIdentity } from "../lib/agents.mjs";
import { guardMode } from "../lib/orchestrator-guard.mjs";

const LIB = join(import.meta.dirname, "..", "lib");
const HOOK = join(LIB, "handoff-hook.mjs");
const GUARD = join(LIB, "orchestrator-guard.mjs");
const JOB_ID = "20261206000000000-t3-job";

// A job dir like 0xagent's (<base>/jobs/<id> next to <id>.json), a worktree, and a T3 map with a lead
// thread and a worker thread. The job record has no session ids yet: a T3 agent is found by the map.
function box() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "0xagent-ident-")));
  process.on("exit", () => rmSync(base, { recursive: true, force: true }));
  const jobDir = join(base, "jobs", JOB_ID);
  const jobFile = join(base, "jobs", `${JOB_ID}.json`);
  const configFile = join(base, "config.json");
  const worktree = join(base, "wt");
  mkdirSync(join(jobDir, "context"), { recursive: true });
  mkdirSync(join(worktree, "src"), { recursive: true });
  writeFileSync(jobFile, JSON.stringify({ id: JOB_ID, status: "running", kind: "claude", agent: "orch", worktree, workers: [{ name: "builder", model: "haiku" }, { name: "verifier", role: "verifier" }] }));
  writeFileSync(configFile, "{}");
  recordAgent(jobDir, "thread-lead", { worker: "orchestrator", role: "orchestrator", backend: "t3", threadId: "thread-lead" });
  recordAgent(jobDir, "thread-build", { worker: "builder", role: "worker", backend: "t3", threadId: "thread-build" });
  recordAgent(jobDir, "thread-verify", { worker: "verifier", role: "verifier", backend: "t3", threadId: "thread-verify" });
  const transcript = (sessionId, tokens = 420000) => {
    const path = join(base, `${sessionId}.jsonl`);
    writeFileSync(path, `${JSON.stringify({ type: "assistant", message: { role: "assistant", model: "claude-haiku-5-5", usage: { input_tokens: 10, cache_read_input_tokens: tokens - 10, cache_creation_input_tokens: 0 } } })}\n`);
    writeFileSync(join(jobDir, "context", `${sessionId}.json`), JSON.stringify({ window: 1000000, model: "claude-haiku-5-5" }));
    return path;
  };
  return { base, jobDir, jobFile, configFile, worktree, transcript, home: join(base, "home") };
}

// Only T3CODE_THREAD_ID reaches a T3 agent: no OXAGENT_* (or old ORKA_*/ORCA_*) in the child env.
function t3Env(thread, extra = {}) {
  const env = { PATH: process.env.PATH, T3CODE_THREAD_ID: thread, ...extra };
  for (const key of Object.keys(env)) assert.doesNotMatch(key, /^(OXAGENT|ORKA|ORCA)_/);
  return env;
}

const guard = (b, thread, input, extra = []) =>
  spawnSync(process.execPath, [GUARD, "claude", b.jobDir, b.worktree, ...extra], { input: JSON.stringify(input), encoding: "utf8", env: t3Env(thread) });
const hook = (b, thread, input) =>
  spawnSync(process.execPath, [HOOK, "claude", b.jobFile, b.jobDir, b.configFile], { input: JSON.stringify(input), encoding: "utf8", env: t3Env(thread, { HOME: b.home }) });
const edit = (b, extra = {}) => ({ tool_name: "Edit", tool_input: { file_path: join(b.worktree, "src", "a.mjs") }, cwd: b.worktree, ...extra });

test("resolveIdentity: the map gives job and role from T3CODE_THREAD_ID alone; env wins; unknown threads are null", () => {
  const b = box();
  assert.deepEqual(resolveIdentity({ env: { T3CODE_THREAD_ID: "thread-lead" }, jobDir: b.jobDir }), { job: JOB_ID, worker: "orchestrator", role: "orchestrator", key: "thread-lead", source: "map" });
  assert.deepEqual(resolveIdentity({ env: { T3CODE_THREAD_ID: "thread-build" }, jobDir: b.jobDir }), { job: JOB_ID, worker: "builder", role: "worker", key: "thread-build", source: "map" });
  assert.equal(resolveIdentity({ env: { T3CODE_THREAD_ID: "thread-verify" }, jobDir: b.jobDir }).role, "verifier");
  assert.equal(resolveIdentity({ env: { T3CODE_THREAD_ID: "nope" }, jobDir: b.jobDir }), null);
  assert.equal(resolveIdentity({ env: {}, jobDir: b.jobDir }), null);
  const env = resolveIdentity({ env: { OXAGENT_JOB: "j9", OXAGENT_WORKER: "builder", T3CODE_THREAD_ID: "thread-lead" }, jobDir: b.jobDir });
  assert.deepEqual([env.job, env.worker, env.role, env.source], ["j9", "builder", "worker", "env"]);
  assert.equal(resolveIdentity({ env: { ORKA_JOB: "j9", ORKA_WORKER: "orchestrator" }, jobDir: b.jobDir }), null, "old ORKA_* names are not read");
  // The verifier role is read from the job record when the map has no record of that worker.
  rmSync(agentsFile(b.jobDir));
  const v = resolveIdentity({ env: { OXAGENT_JOB: JOB_ID, OXAGENT_WORKER: "verifier" }, jobDir: b.jobDir });
  assert.deepEqual([v.role, v.key], ["verifier", null]);
});

test("agents.json: record merges and keeps the session, close keeps the record, corrupt reads as {}", () => {
  const b = box();
  recordSession(b.jobDir, "thread-build", { sessionId: "s-1", transcriptPath: "/t/1.jsonl" });
  recordAgent(b.jobDir, "thread-build", { worker: "builder", role: "worker", backend: "t3" }, { now: () => "T2" });
  const rec = readAgents(b.jobDir)["thread-build"];
  assert.deepEqual([rec.sessionId, rec.transcriptPath, rec.state, rec.at, rec.threadId], ["s-1", "/t/1.jsonl", "live", "T2", "thread-build"]);
  closeAgent(b.jobDir, "thread-build", { now: () => "T3" });
  assert.deepEqual([readAgents(b.jobDir)["thread-build"].state, readAgents(b.jobDir)["thread-build"].closedAt, readAgents(b.jobDir)["thread-build"].sessionId], ["closed", "T3", "s-1"]);
  writeFileSync(agentsFile(b.jobDir), "{not json");
  assert.deepEqual(readAgents(b.jobDir), {});
  assert.deepEqual(readAgents(join(b.base, "missing")), {});
});

test("guard with only T3CODE_THREAD_ID: the lead thread is refused an Edit in the worktree, a worker thread is allowed", () => {
  const b = box();
  const lead = guard(b, "thread-lead", edit(b, { session_id: "lead-s" }));
  assert.equal(lead.status, 2, lead.stderr);
  assert.match(lead.stderr, /orchestrator pane may not Edit/);
  assert.match(readFileSync(join(b.jobDir, "decisions.tsv"), "utf8"), /refused Edit/);
  const worker = guard(b, "thread-build", edit(b, { session_id: "build-s" }));
  assert.deepEqual([worker.status, worker.stderr], [0, ""]);
  const verifier = guard(b, "thread-verify", edit(b));
  assert.equal(verifier.status, 2);
  assert.match(verifier.stderr, /verifier pane may not Edit/);
  // The guard's first call recorded the session too.
  assert.equal(readAgents(b.jobDir)["thread-lead"].sessionId, "lead-s");
  // --verifier in argv is never relaxed by a map role.
  assert.equal(guard(b, "thread-build", edit(b), ["--verifier"]).status, 2);
  assert.deepEqual([guardMode({}), guardMode({ identity: { role: "worker" } }), guardMode({ verifierFlag: true, identity: { role: "worker" } })], ["lead", null, "verifier"]);
});

test("handoff hook with only T3CODE_THREAD_ID: finds the worker by the map and records the first session only", () => {
  const b = box();
  const first = hook(b, "thread-build", { session_id: "build-s1", transcript_path: b.transcript("build-s1"), hook_event_name: "PostToolUse", tool_name: "Read" });
  assert.equal(first.status, 0, first.stderr);
  const out = JSON.parse(first.stdout);
  assert.equal(out.decision, "block");
  assert.match(out.reason, /builder-1\.md role=worker/);
  let rec = readAgents(b.jobDir)["thread-build"];
  assert.deepEqual([rec.sessionId, rec.transcriptPath], ["build-s1", join(b.base, "build-s1.jsonl")]);
  const second = hook(b, "thread-build", { session_id: "build-s2", transcript_path: b.transcript("build-s2"), hook_event_name: "PostToolUse", tool_name: "Read" });
  assert.equal(second.status, 0, second.stderr);
  rec = readAgents(b.jobDir)["thread-build"];
  assert.deepEqual([rec.sessionId, rec.transcriptPath], ["build-s1", join(b.base, "build-s1.jsonl")], "a later session never overwrites the first");
  assert.equal(second.stdout, "", "a session the record does not hold is not adopted");
  // The lead thread is the orchestrator.
  const lead = hook(b, "thread-lead", { session_id: "lead-s1", transcript_path: b.transcript("lead-s1"), hook_event_name: "PostToolUse", tool_name: "Read" });
  assert.match(JSON.parse(lead.stdout).reason, /orchestrator-1\.md role=orchestrator/);
  assert.equal(readAgents(b.jobDir)["thread-lead"].sessionId, "lead-s1");
  // An unknown thread is not measured and writes nothing to the map.
  const stray = hook(b, "thread-x", { session_id: "x-1", transcript_path: b.transcript("x-1") });
  assert.deepEqual([stray.status, stray.stdout], [0, ""]);
  assert.equal(readAgents(b.jobDir)["thread-x"], undefined);
});

test("hc: an env identity records its session in the live record of its worker name, and changes no decision", () => {
  const b = box();
  recordAgent(b.jobDir, "pane-7", { worker: "builder", role: "worker", backend: "hc", pane: "pane-7" });
  const env = { PATH: process.env.PATH, HOME: b.home, OXAGENT_JOB: JOB_ID, OXAGENT_WORKER: "builder", T3CODE_THREAD_ID: "thread-lead" };
  const r = spawnSync(process.execPath, [HOOK, "claude", b.jobFile, b.jobDir, b.configFile], { input: JSON.stringify({ session_id: "hc-s", transcript_path: b.transcript("hc-s") }), encoding: "utf8", env });
  assert.deepEqual([r.status, r.stdout], [0, ""], "the job record does not know hc-s, so no ask: hc matching is by session as before");
  assert.equal(readAgents(b.jobDir)["pane-7"].sessionId, "hc-s");
  assert.equal(readAgents(b.jobDir)["thread-lead"].sessionId, undefined, "env wins over the thread id");
  const lead = spawnSync(process.execPath, [GUARD, "claude", b.jobDir, b.worktree], { input: JSON.stringify(edit(b)), encoding: "utf8", env: { ...env, OXAGENT_WORKER: "orchestrator" } });
  assert.equal(lead.status, 2);
});
