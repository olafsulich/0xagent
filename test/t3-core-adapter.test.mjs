// 0xagent core on the real lib/backend/t3.mjs with an injected fake MCP client and fake CLI: nothing here
// reaches a t3 server (never 3773). The adapter is loaded through the OXAGENT_T3_ADAPTER seam by a module
// that adds the fakes; the MCP tool calls the real adapter makes are logged and checked.
import { execFileSync, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const ROOT = join(import.meta.dirname, "..");
const OXAGENT = join(ROOT, "bin", "0xagent.mjs");
const REAL = pathToFileURL(join(ROOT, "lib", "backend", "t3.mjs")).href;

const SEAM = `import { appendFileSync, readFileSync } from "node:fs";
import { createT3Backend as real } from ${JSON.stringify(REAL)};
const log = process.env.T3_FAKE_MCP_LOG;
const client = {
  async callTool(name, args) {
    appendFileSync(log, JSON.stringify({ name, args }) + "\\n");
    switch (name) {
      case "orchestrator_capabilities": return { providers: [{ providerInstanceId: "claudeAgent", models: [{ id: "claude-opus-5-5" }, { id: "claude-sonnet-5-5" }] }] };
      case "t3_thread_launch": { const launches = readFileSync(log, "utf8").split("\\n").filter((l) => l.includes('"t3_thread_launch"')).length; return { threadId: "mcp:t" + launches, runId: "r" + launches, status: "preparing", link: "https://t3.invalid/t" + launches }; }
      case "t3_thread_send": return { threadId: args.threadId, status: "running", delivery: args.mode };
      case "t3_thread_read": return { thread: { threadId: args.threadId, status: "running", pendingRequestCount: 0, archived: false }, items: [] };
      default: return {};
    }
  },
};
const cli = {
  async reachable() { return { ok: true }; },
  async projectAdd(worktree) { appendFileSync(log, JSON.stringify({ name: "project_add", args: { worktree } }) + "\\n"); return { id: "proj-real" }; },
  async pickCredential() { return { ceiling: "approval-required", getToken: async () => "x" }; },
};
export function createT3Backend(opts) { return real({ ...opts, client, cli }); }
`;

function scratch() {
  const base = mkdtempSync(join(tmpdir(), "0xagent-t3-core-real-"));
  process.on("exit", () => rmSync(base, { recursive: true, force: true }));
  const bin = join(base, "bin");
  const repo = join(base, "repo");
  for (const d of [bin, repo, join(base, "home")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(bin, "claude"), `#!/bin/sh\necho "Options:"\necho "  --model <model>   Model alias (e.g. 'sonnet', 'haiku' or 'opus') or full name."\n`);
  writeFileSync(join(bin, "agent-browser"), "#!/bin/sh\necho '{}'\n");
  chmodSync(join(bin, "claude"), 0o755);
  chmodSync(join(bin, "agent-browser"), 0o755);
  const adapter = join(base, "seam.mjs");
  writeFileSync(adapter, SEAM);
  const log = join(base, "mcp.log");
  writeFileSync(log, "");
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: join(base, "home"), XDG_RUNTIME_DIR: join(base, "run"), XDG_CONFIG_HOME: join(base, "config"), OXAGENT_T3_ADAPTER: adapter, T3_FAKE_MCP_LOG: log, OXAGENT_NO_WATCH: "1", OXAGENT_MEMORY_GUARD: "off", AGENT_BROWSER_SOCKET_DIR: "", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  for (const k of ["OXAGENT_JOB", "OXAGENT_BACKEND", "T3CODE_THREAD_ID", "OXAGENT_WORKER"]) delete env[k];
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, env });
  execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "init"], { cwd: repo, env });
  const oxagent = (args) => spawnSync(process.execPath, [OXAGENT, ...args, "--cwd", repo], { encoding: "utf8", env });
  assert.equal(oxagent(["init"]).status, 0);
  const tools = () => readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const jobOf = (id) => JSON.parse(readFileSync(join(repo, ".0xagent", "jobs", `${id}.json`), "utf8"));
  return { repo, oxagent, tools, jobOf };
}

test("new -> run -> worker -> steer -> done on the real t3 adapter (fake MCP client)", () => {
  const t = scratch();
  const made = t.oxagent(["new", "--title", "real adapter", "--goal", "g", "--no-gate", "--backend", "t3"]);
  assert.equal(made.status, 0, made.stderr);
  const id = made.stdout.trim();
  const run = t.oxagent(["run", id]);
  assert.equal(run.status, 0, run.stderr);
  const job = t.jobOf(id);
  assert.equal(job.t3.projectId, "proj-real");
  assert.equal(job.lead.threadId, "mcp:t1");
  // openGroup wrote the worktree's settings: the allow-all PreToolUse hook on "*" and the lead guard.
  const settings = JSON.parse(readFileSync(join(job.worktree, ".claude", "settings.local.json"), "utf8"));
  const pre = settings.hooks.PreToolUse.map((h) => h.matcher);
  assert.ok(pre.includes("*"), "allow-all hook on *");
  assert.ok(pre.some((m) => /Edit/.test(m)), "lead guard on Edit|Write");
  assert.ok(existsSync(join(job.worktree, ".claude", "skills", "handoff", "SKILL.md")), "handoff skill copied");
  const w = t.oxagent(["worker", "--job", id, "--name", "builder", "--task", "SCOPE: a ACCEPTANCE: b"]);
  assert.equal(w.status, 0, w.stderr);
  assert.equal(t.jobOf(id).workers[0].threadId, "mcp:t2");
  const steer = t.oxagent(["steer", id, "--to", "builder", "faster"]);
  assert.equal(steer.status, 0, steer.stderr);
  const done = t.oxagent(["done", id, "--give-up", "scratch"]);
  assert.equal(done.status, 0, done.stderr);
  const calls = t.tools();
  const launches = calls.filter((c) => c.name === "t3_thread_launch");
  assert.equal(launches.length, 2);
  assert.equal(launches[0].args.projectId, "proj-real");
  assert.equal(launches[0].args.runtimeMode, "approval-required");
  assert.deepEqual(launches[0].args.modelSelection.model, "claude-opus-5-5");
  assert.equal(calls.filter((c) => c.name === "t3_thread_send" && c.args.mode === "steer").length, 1);
  const archived = calls.filter((c) => c.name === "t3_thread_organize");
  assert.deepEqual(archived.map((c) => [c.args.threadId, c.args.action]), [["mcp:t1", "archive"], ["mcp:t2", "archive"]]);
  assert.equal(calls.some((c) => /delete|remove/.test(c.name)), false, "never a delete or project remove");
});
