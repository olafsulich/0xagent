// 0xagent steer on a t3 thread with a pending question: text that names an option answers it (bk.respond), any other
// text is sent as a message (which declines a pending approval, spike/32). Fake adapter through OXAGENT_T3_ADAPTER.
import { execFileSync, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const OXAGENT = join(import.meta.dirname, "..", "bin", "0xagent.mjs");
const ADAPTER = join(import.meta.dirname, "fixtures", "t3-watch-adapter.mjs");
const bases = [];
process.on("exit", () => {
  for (const b of bases) rmSync(b, { recursive: true, force: true });
});

function scratch() {
  const base = mkdtempSync(join(tmpdir(), "0xagent-t3-steer-"));
  bases.push(base);
  const bin = join(base, "bin");
  const repo = join(base, "repo");
  const t3 = join(base, "t3");
  for (const d of [bin, repo, t3, join(base, "home")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(bin, "claude"), `#!/bin/sh\necho "Options:"\necho "  --model <model>   Model alias (e.g. 'sonnet', 'haiku' or 'opus') or full name."\n`);
  writeFileSync(join(bin, "agent-browser"), "#!/bin/sh\necho '{}'\n");
  for (const n of ["claude", "agent-browser"]) chmodSync(join(bin, n), 0o755);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: join(base, "home"), XDG_RUNTIME_DIR: join(base, "run"), XDG_CONFIG_HOME: join(base, "config"), OXAGENT_T3_ADAPTER: ADAPTER, T3W_DIR: t3, OXAGENT_NO_WATCH: "1", OXAGENT_MEMORY_GUARD: "off", AGENT_BROWSER_SOCKET_DIR: "", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  for (const k of ["OXAGENT_JOB", "OXAGENT_BACKEND", "T3CODE_THREAD_ID", "OXAGENT_WORKER"]) delete env[k];
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, env });
  execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "init"], { cwd: repo, env });
  const oxagent = (args) => spawnSync(process.execPath, [OXAGENT, ...args, "--cwd", repo], { encoding: "utf8", env });
  assert.equal(oxagent(["init"]).status, 0);
  const id = oxagent(["new", "--title", "t3 steer", "--goal", "g", "--no-gate", "--backend", "t3"]).stdout.trim();
  assert.equal(oxagent(["run", id]).status, 0);
  const file = join(repo, ".0xagent", "jobs", `${id}.json`);
  const calls = () => {
    try {
      return readFileSync(join(t3, "calls.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  };
  const callsOf = (m) => calls().filter((c) => c.method === m).map((c) => c.args);
  const put = (name, data) => writeFileSync(join(t3, name), JSON.stringify(data));
  const jobOf = () => JSON.parse(readFileSync(file, "utf8"));
  const edit = (fn) => {
    const job = jobOf();
    fn(job);
    writeFileSync(file, JSON.stringify(job, null, 2));
  };
  return { oxagent, id, callsOf, put, jobOf, edit, lead: "th-1" };
}

const ask = (extra = {}) => ({ question: "Which color?", shown: true, popup: null, kind: "question", requestId: "req-1", options: [{ label: "red", description: "Choose red" }, { label: "blue", description: "Choose blue" }], link: null, ...extra });

test("steer text 'Blue' against options red/blue answers the question with 'blue'", () => {
  const t = scratch();
  t.put("question.json", { [t.lead]: ask() });
  const got = t.oxagent(["steer", t.id, "  Blue "]);
  assert.equal(got.status, 0, got.stderr);
  assert.match(got.stdout, /answered .*: blue/);
  assert.deepEqual(t.callsOf("respond"), [{ threadId: t.lead, requestId: "req-1", answer: "blue" }]);
  assert.deepEqual(t.callsOf("prompt"), [], "nothing was sent as a message");
  const steer = t.jobOf().steers.at(-1);
  assert.equal(steer.delivery, "answered");
  assert.equal(steer.answer, "blue");
});

test("text that matches no option goes through bk.prompt as before", () => {
  const t = scratch();
  t.put("question.json", { [t.lead]: ask() });
  const got = t.oxagent(["steer", t.id, "green please"]);
  assert.equal(got.status, 0, got.stderr);
  assert.deepEqual(t.callsOf("respond"), []);
  const [p] = t.callsOf("prompt");
  assert.equal(p.threadId, t.lead);
  assert.equal(p.delivery, "steer");
  assert.match(p.text, /green please/);
});

test("with no pending question the text is a message; an approval is declined by the plain reply", () => {
  const t = scratch();
  assert.equal(t.oxagent(["steer", t.id, "blue"]).status, 0);
  t.put("question.json", { [t.lead]: ask({ kind: "approval", requestId: null, question: "Run rm -rf build?", options: [] }) });
  assert.equal(t.oxagent(["steer", t.id, "no, do not"]).status, 0);
  assert.deepEqual(t.callsOf("respond"), []);
  assert.equal(t.callsOf("prompt").length, 2);
});

test("a refused answer falls back to sending the text; a worker steer answers the worker's question", () => {
  const t = scratch();
  t.put("question.json", { [t.lead]: ask() });
  t.put("respond.json", { ok: false, error: "request already resolved" });
  const got = t.oxagent(["steer", t.id, "red"]);
  assert.equal(got.status, 0, got.stderr);
  assert.equal(t.callsOf("respond").length, 1);
  assert.equal(t.callsOf("prompt").length, 1);
});

test("a worker steer answers the worker's own question", () => {
  const t = scratch();
  t.edit((j) => {
    j.workers = [{ name: "w1", threadId: "th-w1", kind: "claude", role: "builder", task: "t" }];
  });
  t.put("question.json", { "th-w1": ask({ requestId: "req-w" }) });
  const got = t.oxagent(["steer", t.id, "--to", "w1", "RED"]);
  assert.equal(got.status, 0, got.stderr);
  assert.deepEqual(t.callsOf("respond"), [{ threadId: "th-w1", requestId: "req-w", answer: "red" }]);
});
