// The t3 backend in 0xagent core (--kind claude): backend choice for claude jobs only, run starting the lead as
// a T3 thread, worker/verifier threads, steer, stop (interrupt only) and done (settle every thread).
// A stub adapter module stands in for lib/backend/t3.mjs through the OXAGENT_T3_ADAPTER seam: it logs every
// call as one JSON line and never talks to a server.
import { execFileSync, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const OXAGENT = join(import.meta.dirname, "..", "bin", "0xagent.mjs");

const STUB = `import { appendFileSync, existsSync, readFileSync } from "node:fs";
const log = process.env.T3_STUB_LOG;
const note = (method, args) => appendFileSync(log, JSON.stringify({ method, args }) + "\\n");
const count = () => (existsSync(log) ? readFileSync(log, "utf8").split("\\n").filter((l) => l.includes('"method":"start"')).length : 0);
export function createT3Backend({ env, config }) {
  note("create", { url: config.url, provider: config.provider, hasEnv: Boolean(env) });
  return {
    caps: { screen: false, keys: false, pinSessionId: false, perAgentEnv: false, structuredQuestions: true, events: true },
    async reachable() { note("reachable", {}); return process.env.T3_STUB_DOWN ? { ok: false, why: "t3 is down (stub)" } : { ok: true, why: "" }; },
    async openGroup(spec) { note("openGroup", spec); return { projectId: "proj-1" }; },
    async start(spec) { const threadId = "th-" + (count() + 1); note("start", spec); return { threadId, runtimeMode: "approval-required" }; },
    async prompt(threadId, text, opts) { note("prompt", { threadId, text: text.slice(0, 60), opts }); return { delivered: true, delivery: opts?.delivery }; },
    async interrupt(threadId) { note("interrupt", { threadId }); return { ok: true }; },
    async status(threadId) { note("status", { threadId }); return { state: "working", t3Status: "running", pendingRequestCount: 0 }; },
    async wait(threadId) { note("wait", { threadId }); return { state: "settled" }; },
    async tail() { return ""; },
    async close(threadId) { note("close", { threadId }); },
    async closeGroup(spec) { note("closeGroup", spec); },
    async question() { return { question: null, shown: false, popup: null }; },
    async session() { return {}; },
    async rename() { return {}; },
    async list() { return []; },
    async pids() { return []; },
  };
}
`;

const bases = [];
process.on("exit", () => {
  for (const b of bases) rmSync(b, { recursive: true, force: true });
});

function scratch() {
  const base = mkdtempSync(join(tmpdir(), "0xagent-t3-core-"));
  bases.push(base);
  const bin = join(base, "bin");
  const repo = join(base, "repo");
  for (const d of [bin, repo, join(base, "home")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(bin, "claude"), `#!/bin/sh\necho "Options:"\necho "  --model <model>   Model alias (e.g. 'sonnet', 'haiku' or 'opus') or full name."\n`);
  writeFileSync(join(bin, "agent-browser"), "#!/bin/sh\necho '{}'\n");
  // A terminal backend must never be reached by a t3 job: both fail loudly and log.
  for (const n of ["hc", "herdr", "pi"]) writeFileSync(join(bin, n), `#!/bin/sh\necho "${n} $*" >> "${base}/terminal.log"\necho '{"error":{"message":"${n} called"}}'\nexit 1\n`);
  for (const n of ["hc", "claude", "agent-browser", "herdr", "pi"]) chmodSync(join(bin, n), 0o755);
  const adapter = join(base, "t3-stub.mjs");
  writeFileSync(adapter, STUB);
  const log = join(base, "t3.log");
  writeFileSync(log, "");
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: join(base, "home"), XDG_RUNTIME_DIR: join(base, "run"), XDG_CONFIG_HOME: join(base, "config"), OXAGENT_T3_ADAPTER: adapter, T3_STUB_LOG: log, OXAGENT_NO_WATCH: "1", OXAGENT_MEMORY_GUARD: "off", AGENT_BROWSER_SOCKET_DIR: "", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  for (const k of ["OXAGENT_JOB", "OXAGENT_BACKEND", "T3CODE_THREAD_ID", "OXAGENT_WORKER"]) delete env[k];
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, env });
  execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "init"], { cwd: repo, env });
  const oxagent = (args, extra = {}) => spawnSync(process.execPath, [OXAGENT, ...args, "--cwd", repo], { encoding: "utf8", env: { ...env, ...extra } });
  assert.equal(oxagent(["init"]).status, 0);
  const jobOf = (id) => JSON.parse(readFileSync(join(repo, ".0xagent", "jobs", `${id}.json`), "utf8"));
  const agentsOf = (id) => JSON.parse(readFileSync(join(repo, ".0xagent", "jobs", id, "agents.json"), "utf8"));
  const calls = () => readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const callsOf = (method) => calls().filter((c) => c.method === method).map((c) => c.args);
  const terminalCalls = () => {
    try {
      return readFileSync(join(base, "terminal.log"), "utf8");
    } catch {
      return "";
    }
  };
  let n = 0;
  const newJob = (args = []) => {
    const got = oxagent(["new", "--title", `t3 core ${++n}`, "--goal", "g", "--no-gate", "--backend", "t3", ...args]);
    assert.equal(got.status, 0, got.stderr);
    return got.stdout.trim();
  };
  const runJob = (args = []) => {
    const id = newJob(args);
    const got = oxagent(["run", id]);
    assert.equal(got.status, 0, got.stderr);
    return { id, out: got.stdout };
  };
  const worker = (id, name, extra = []) => oxagent(["worker", "--job", id, "--name", name, "--task", "SCOPE: a ACCEPTANCE: b", ...extra]);
  const edit = (id, fn) => {
    const file = join(repo, ".0xagent", "jobs", `${id}.json`);
    const job = JSON.parse(readFileSync(file, "utf8"));
    fn(job);
    writeFileSync(file, JSON.stringify(job, null, 2));
  };
  return { base, repo, env, edit, oxagent, jobOf, agentsOf, calls, callsOf, terminalCalls, newJob, runJob, worker };
}

test("t3 is accepted for --kind claude and refused with a clear message for any other kind", () => {
  const t = scratch();
  const refusal = /the t3 backend runs --kind claude jobs only; this job is kind pi \(docs\/backends\.md\)/;
  // 0xagent new refuses a pi job that asks for t3 (flag), before anything is stored.
  const bad = t.oxagent(["new", "--title", "p", "--goal", "g", "--no-gate", "--kind", "pi", "--backend", "t3"]);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, refusal);
  // A pi job queued on hc, then run --backend t3, is refused by 0xagent run before ports, worktree or any adapter call.
  const made = t.oxagent(["new", "--title", "p2", "--goal", "g", "--no-gate", "--kind", "pi"]);
  assert.equal(made.status, 0, made.stderr);
  const id = made.stdout.trim();
  const before = t.jobOf(id);
  const run = t.oxagent(["run", id, "--backend", "t3"]);
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, refusal);
  assert.deepEqual(t.jobOf(id), before, "the refused run changed nothing");
  assert.deepEqual(t.calls().filter((c) => c.method !== "create"), [], "no adapter call");
  // The same through OXAGENT_BACKEND for a pi job.
  const env = t.oxagent(["run", id], { OXAGENT_BACKEND: "t3" });
  assert.match(env.stderr, refusal);
  // A claude job is accepted at new and at run.
  const ok = t.newJob();
  assert.equal(t.jobOf(ok).backend, "t3");
  const run2 = t.oxagent(["run", ok]);
  assert.equal(run2.status, 0, run2.stderr);
  assert.equal(t.jobOf(ok).backend, "t3");
});

test("an unreachable t3 refuses 0xagent run before a worktree exists", () => {
  const t = scratch();
  const id = t.newJob();
  const got = t.oxagent(["run", id], { T3_STUB_DOWN: "1" });
  assert.notEqual(got.status, 0);
  assert.match(got.stderr, /t3 is down \(stub\)/);
  assert.equal(t.jobOf(id).status, "queued");
  assert.equal(t.jobOf(id).worktree, "");
  assert.deepEqual(t.callsOf("openGroup"), []);
});

test("run starts the lead as a T3 thread: openGroup once, start, projectId and threadId stored", () => {
  const t = scratch();
  const { id, out } = t.runJob();
  const job = t.jobOf(id);
  assert.equal(job.status, "running");
  assert.equal(job.backend, "t3");
  assert.equal(job.t3.projectId, "proj-1");
  assert.equal(job.lead.threadId, "th-1");
  assert.equal(job.leadDelivery, "ok");
  assert.equal(job.pane, "", "no pane on t3");
  assert.match(out, /thread=th-1 project=proj-1/);
  const open = t.callsOf("openGroup");
  assert.equal(open.length, 1, "openGroup once per job");
  assert.deepEqual(Object.keys(open[0]).sort(), ["jobDir", "jobId", "title", "worktree"]);
  assert.equal(open[0].worktree, job.worktree);
  assert.equal(open[0].jobId, id);
  const starts = t.callsOf("start");
  assert.equal(starts.length, 1);
  assert.equal(starts[0].projectId, "proj-1");
  assert.equal(starts[0].role, "orchestrator");
  assert.equal(starts[0].worker, "orchestrator");
  assert.equal(starts[0].model, job.orchestratorModel);
  assert.equal(starts[0].clientRequestId, `${id}-orchestrator`);
  assert.match(starts[0].prompt, new RegExp(id));
  assert.deepEqual(t.agentsOf(id)["th-1"], { ...t.agentsOf(id)["th-1"], worker: "orchestrator", role: "orchestrator", backend: "t3", threadId: "th-1", state: "live" });
  assert.equal(t.terminalCalls(), "", "no terminal backend was touched");
});

test("worker and verifier are T3 threads recorded on the job and in agents.json", () => {
  const t = scratch();
  const { id } = t.runJob();
  const w = t.worker(id, "builder");
  assert.equal(w.status, 0, w.stderr);
  assert.match(w.stdout, /worker builder thread=th-2 /);
  const v = t.worker(id, "verifier", ["--role", "verifier"]);
  assert.equal(v.status, 0, v.stderr);
  const job = t.jobOf(id);
  assert.deepEqual(job.workers.map((x) => [x.name, x.role, x.threadId, x.delivery]), [["builder", "builder", "th-2", "ok"], ["verifier", "verifier", "th-3", "ok"]]);
  assert.equal("pane" in job.workers[0], false);
  const starts = t.callsOf("start");
  assert.equal(t.callsOf("openGroup").length, 1, "the project is opened once per job");
  assert.deepEqual(starts.slice(1).map((s) => [s.title, s.role, s.worker, s.projectId, s.clientRequestId]), [["builder", "worker", "builder", "proj-1", `${id}-builder`], ["verifier", "verifier", "verifier", "proj-1", `${id}-verifier`]]);
  assert.match(starts[1].prompt, /SCOPE: a/);
  const map = t.agentsOf(id);
  assert.equal(map["th-2"].worker, "builder");
  assert.equal(map["th-2"].role, "worker");
  assert.equal(map["th-2"].threadId, "th-2");
  assert.equal(map["th-3"].role, "verifier");
  assert.equal(t.terminalCalls(), "");
  // A second task under a used name gets a fresh name, never a name clash with a terminal agent list.
  const again = t.worker(id, "builder");
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /worker builder-2 thread=th-4/);
});

test("steer goes through prompt with delivery steer, to the lead or a named worker", () => {
  const t = scratch();
  const { id } = t.runJob();
  assert.equal(t.worker(id, "builder").status, 0);
  let got = t.oxagent(["steer", id, "change course"]);
  assert.equal(got.status, 0, got.stderr);
  got = t.oxagent(["steer", id, "--to", "builder", "use the cache"]);
  assert.equal(got.status, 0, got.stderr);
  const prompts = t.callsOf("prompt");
  assert.deepEqual(prompts.map((p) => [p.threadId, p.opts]), [["th-1", { delivery: "steer" }], ["th-2", { delivery: "steer" }]]);
  assert.match(prompts[1].text, /0xagent inbox: a message for you/);
  const job = t.jobOf(id);
  assert.deepEqual(job.steers.map((s) => [s.message, s.delivery, s.to]), [["change course", "delivered", undefined], ["use the cache", "delivered", "builder"]]);
  assert.equal(t.terminalCalls(), "");
});

test("a steer the thread refuses fails and is recorded", () => {
  const t = scratch();
  const { id } = t.runJob();
  const refuse = join(t.base, "refuse.mjs");
  writeFileSync(refuse, STUB.replace("return { delivered: true, delivery: opts?.delivery };", "return { delivered: false, delivery: opts?.delivery };"));
  const got = t.oxagent(["steer", id, "hello"], { OXAGENT_T3_ADAPTER: refuse });
  assert.notEqual(got.status, 0);
  assert.match(got.stderr, /steer not delivered: t3 thread th-1 did not take the prompt/);
  assert.equal(t.jobOf(id).steers.at(-1).delivery, "failed");
});

test("stop interrupts every live thread and never closes, archives or settles", () => {
  const t = scratch();
  const { id } = t.runJob();
  assert.equal(t.worker(id, "builder").status, 0);
  assert.equal(t.worker(id, "verifier", ["--role", "verifier"]).status, 0);
  const got = t.oxagent(["stop", id, "enough"]);
  assert.equal(got.status, 0, got.stderr);
  assert.match(got.stdout, /stopped .* \(interrupted\): enough/);
  assert.deepEqual(t.callsOf("interrupt").map((c) => c.threadId), ["th-1", "th-2", "th-3"]);
  const methods = t.calls().map((c) => c.method);
  for (const never of ["close", "closeGroup"]) assert.equal(methods.includes(never), false, `stop must not call ${never}`);
  assert.equal(t.jobOf(id).status, "stopped");
  assert.equal(t.jobOf(id).t3.settled, undefined);
  assert.equal(t.terminalCalls(), "");
});

test("done settles every thread with one closeGroup: lead, workers, verifier and retired leads", () => {
  const t = scratch();
  const { id } = t.runJob();
  assert.equal(t.worker(id, "builder").status, 0);
  assert.equal(t.worker(id, "verifier", ["--role", "verifier"]).status, 0);
  // A retired lead from a handoff keeps its thread id on the job.
  const file = join(t.repo, ".0xagent", "jobs", `${id}.json`);
  const job = t.jobOf(id);
  job.retiredLeads = [{ name: "old", threadId: "th-old", n: 1 }];
  writeFileSync(file, JSON.stringify(job, null, 2));
  const got = t.oxagent(["done", id, "--give-up", "scratch run"]);
  assert.equal(got.status, 0, got.stderr);
  const closes = t.callsOf("closeGroup");
  assert.equal(closes.length, 1);
  assert.deepEqual([...closes[0].threadIds].sort(), ["th-1", "th-2", "th-3", "th-old"]);
  assert.deepEqual(Object.keys(closes[0]), ["threadIds"]);
  const methods = t.calls().map((c) => c.method);
  assert.equal(methods.at(-1), "closeGroup", "settling is the last adapter call");
  assert.equal(methods.includes("interrupt"), false, "done leaves interrupting to closeGroup");
  assert.equal(methods.includes("delete"), false);
  assert.deepEqual(t.jobOf(id).t3.settled.threadIds.sort(), ["th-1", "th-2", "th-3", "th-old"]);
  assert.equal(t.agentsOf(id)["th-1"].state, "closed");
  assert.equal(t.terminalCalls(), "");
});

test("done run from inside a thread of the job settles that thread last", () => {
  const t = scratch();
  const { id } = t.runJob();
  assert.equal(t.worker(id, "builder").status, 0);
  const got = t.oxagent(["done", id, "--give-up", "inside"], { T3CODE_THREAD_ID: "th-1" });
  assert.equal(got.status, 0, got.stderr);
  assert.deepEqual(t.callsOf("closeGroup")[0].threadIds, ["th-2", "th-1"], "the thread 0xagent runs in comes last");
});

test("done --keep leaves the threads open", () => {
  const t = scratch();
  const { id } = t.runJob();
  const got = t.oxagent(["done", id, "--give-up", "kept", "--keep"]);
  assert.equal(got.status, 0, got.stderr);
  assert.match(got.stdout, /kept the t3 threads/);
  assert.equal(t.callsOf("closeGroup").length, 0);
});

test("hc jobs never reach the t3 adapter", () => {
  const t = scratch();
  const got = t.oxagent(["new", "--title", "hc", "--goal", "g", "--no-gate"]);
  assert.equal(got.status, 0, got.stderr);
  const id = got.stdout.trim();
  assert.equal(t.jobOf(id).backend, undefined);
  t.oxagent(["run", id, "--backend", "hc"]);
  assert.deepEqual(t.calls().filter((c) => c.method !== "create"), []);
});

// The stub rejects any handle that is not a thread id, as T3 does (thread_not_found): an agent name sent to
// status, prompt or interrupt would throw there.
const STRICT = STUB.replace("export function createT3Backend({ env, config }) {", "const ok = (h) => /^th-/.test(h) || (() => { throw new Error('thread_not_found: ' + h); })();\nexport function createT3Backend({ env, config }) {")
  .replace('async prompt(threadId, text, opts) {', 'async prompt(threadId, text, opts) { ok(threadId);')
  .replace('async interrupt(threadId) {', 'async interrupt(threadId) { ok(threadId);')
  .replace('async status(threadId) {', 'async status(threadId) { ok(threadId);');

function strict(t) {
  const file = join(t.base, "strict.mjs");
  writeFileSync(file, STRICT);
  return { OXAGENT_T3_ADAPTER: file };
}

test("approve at the direction gate checks the lead by thread id, prompts it, and unblocks 0xagent worker", () => {
  const t = scratch();
  const { id } = t.runJob();
  t.edit(id, (j) => {
    j.status = "awaiting-direction";
    j.gate = { on: true, state: "proposed" };
  });
  const blocked = t.worker(id, "builder");
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /direction gate/);
  const got = t.oxagent(["approve", id], strict(t));
  assert.equal(got.status, 0, got.stderr);
  assert.doesNotMatch(got.stderr, /pane is gone/);
  assert.match(got.stdout, /approved the plan/);
  const job = t.jobOf(id);
  assert.equal(job.status, "running");
  assert.equal(job.gate.state, "approved");
  const prompts = t.callsOf("prompt");
  assert.deepEqual(prompts.map((p) => [p.threadId, p.opts]), [["th-1", { delivery: "now" }]]);
  assert.match(prompts[0].text, /Direction approved by Olaf/);
  assert.deepEqual(t.callsOf("status").map((c) => c.threadId), ["th-1"], "liveness is read by thread id");
  const w = t.worker(id, "builder");
  assert.equal(w.status, 0, w.stderr);
  assert.equal(t.terminalCalls(), "");
});

test("approve at the direction gate fails clearly when the lead thread is gone", () => {
  const t = scratch();
  const { id } = t.runJob();
  t.edit(id, (j) => {
    j.status = "awaiting-direction";
    j.gate = { on: true, state: "proposed" };
  });
  const gone = join(t.base, "gone.mjs");
  writeFileSync(gone, STUB.replace('async status(threadId) {', 'async status(threadId) { throw new Error("thread_not_found");'));
  const got = t.oxagent(["approve", id], { OXAGENT_T3_ADAPTER: gone });
  assert.notEqual(got.status, 0);
  assert.match(got.stderr, /orchestrator pane is gone/);
  assert.equal(t.jobOf(id).status, "awaiting-direction");
});

test("approve at review records the sign-off and prompts the lead by thread id, no throw", () => {
  const t = scratch();
  const { id } = t.runJob();
  t.edit(id, (j) => {
    j.status = "review";
  });
  const got = t.oxagent(["approve", id, "looks good"], strict(t));
  assert.equal(got.status, 0, got.stderr);
  assert.doesNotMatch(got.stderr, /thread_not_found|T3McpError/);
  assert.match(got.stdout, /signed off the result/);
  assert.ok(t.jobOf(id).signoff);
  const prompts = t.callsOf("prompt");
  assert.deepEqual(prompts.map((p) => [p.threadId, p.opts]), [["th-1", { delivery: "now" }]]);
  assert.match(prompts[0].text, /Run 0xagent done/);
  assert.equal(t.terminalCalls(), "");
});

test("approve at review: a refused prompt keeps the sign-off and exits 1 with the reason", () => {
  const t = scratch();
  const { id } = t.runJob();
  t.edit(id, (j) => {
    j.status = "review";
  });
  const refuse = join(t.base, "refuse2.mjs");
  writeFileSync(refuse, STUB.replace("return { delivered: true, delivery: opts?.delivery };", "return { delivered: false, delivery: opts?.delivery, error: 'boom' };"));
  const got = t.oxagent(["approve", id], { OXAGENT_T3_ADAPTER: refuse });
  assert.equal(got.status, 1);
  assert.match(got.stderr, /signed off .* but the orchestrator was not prompted: t3 thread th-1 did not take the prompt.*boom/);
  assert.ok(t.jobOf(id).signoff);
});

test("steer at the gate and in review reaches the lead by thread id with delivery now", () => {
  const t = scratch();
  for (const status of ["awaiting-direction", "review"]) {
    const { id } = t.runJob();
    t.edit(id, (j) => {
      j.status = status;
      j.gate = { on: true, state: "proposed" };
    });
    const got = t.oxagent(["steer", id, "revise it"], strict(t));
    assert.equal(got.status, 0, got.stderr);
    assert.equal(t.jobOf(id).status, "running");
  }
  const prompts = t.callsOf("prompt");
  assert.equal(prompts.length, 2);
  for (const p of prompts) assert.deepEqual(p.opts, { delivery: "now" });
  assert.deepEqual(prompts.map((p) => p.threadId), ["th-1", "th-2"]);
});

test("0xagent status on a t3 job shows thread ids, not panes", () => {
  const t = scratch();
  const { id } = t.runJob();
  assert.equal(t.worker(id, "builder").status, 0);
  const got = t.oxagent(["status", id], strict(t));
  assert.equal(got.status, 0, got.stderr);
  assert.match(got.stdout, /t3: project=proj-1 lead thread=th-1/);
  assert.match(got.stdout, /worker: builder thread=th-2/);
  assert.doesNotMatch(got.stdout, /pane=undefined/);
});

test("every t3 command in the job lifecycle addresses threads only", () => {
  const t = scratch();
  const strictEnv = strict(t);
  const { id } = t.runJob();
  assert.equal(t.oxagent(["worker", "--job", id, "--name", "builder", "--task", "SCOPE: a ACCEPTANCE: b"], strictEnv).status, 0);
  assert.equal(t.oxagent(["steer", id, "x"], strictEnv).status, 0);
  assert.equal(t.oxagent(["steer", id, "--to", "builder", "y"], strictEnv).status, 0);
  const stop = t.oxagent(["stop", id], strictEnv);
  assert.equal(stop.status, 0, stop.stderr);
  const handles = t.calls().flatMap((c) => [c.args?.threadId, ...(c.args?.threadIds || [])]).filter(Boolean);
  for (const h of handles) assert.match(h, /^th-/, `every handle is a thread id: ${h}`);
});
