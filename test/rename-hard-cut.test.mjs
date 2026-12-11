// orka -> 0xagent rename (2026-12-11) is a hard cut: one set of names, and nothing an
// older orka or orca wrote (state dirs, files, branches, sessions, env vars, scripts) is read.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as brand from "../lib/brand.mjs";
import { scanBrowsers } from "../lib/browsers.mjs";
import { expandPortVars, portEnv } from "../lib/ports.mjs";
import { listWatchers } from "../lib/watch.mjs";

const root = join(import.meta.dirname, "..");
const OXAGENT = join(root, "bin", "0xagent.mjs");
const sha8 = (id) => createHash("sha1").update(id).digest("hex").slice(0, 8);

function scratch(prefix = "0xagent-rename-") {
  const base = mkdtempSync(join(tmpdir(), prefix));
  process.on("exit", () => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, "repo");
  const bin = join(base, "bin");
  mkdirSync(repo, { recursive: true });
  mkdirSync(bin, { recursive: true });
  // herdr and agent-browser are stubs: no real panes or browsers.
  for (const name of ["herdr", "agent-browser"]) {
    writeFileSync(join(bin, name), "#!/bin/sh\necho '{}'\n");
    chmodSync(join(bin, name), 0o755);
  }
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: repo });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: join(base, "home"), XDG_RUNTIME_DIR: join(base, "run"), AGENT_BROWSER_SOCKET_DIR: "", OXAGENT_NO_WATCH: "1", OXAGENT_MEMORY_GUARD: "off" };
  const oxagent = (args, extra = {}) => spawnSync(process.execPath, [OXAGENT, ...args, "--cwd", repo], { encoding: "utf8", env: { ...env, ...extra } });
  return { base, repo, oxagent };
}

// A repo as orka (or orca) left it: <stateDir>/config.json and one job record.
function oldRepo(t, stateDir, name) {
  const dir = join(t.repo, stateDir);
  mkdirSync(join(dir, "jobs"), { recursive: true });
  writeFileSync(join(dir, "config.json"), JSON.stringify({ version: 1, repo: t.repo }));
  const id = `20261001000000000-old-${name}`;
  writeFileSync(join(dir, "jobs", `${id}.json`), JSON.stringify({ v: 1, id, title: "old", goal: "g", kind: "pi", status: "done", repo: t.repo, branch: `${name}/${id}`, workers: [], steers: [] }));
  return id;
}

test("package.json and bin/: only 0xagent", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.equal(pkg.name, "0xagent");
  assert.deepEqual(pkg.bin, { "0xagent": "./src/cli.ts", "0xagent-legacy": "./bin/0xagent.mjs" });
  for (const old of ["orka", "orka.mjs", "orca", "orca.mjs"]) assert.equal(existsSync(join(root, "bin", old)), false, old);
});

test("a fresh repo gets .0xagent/, 0xagent/<id> branches and 0xagent- names", () => {
  const t = scratch();
  assert.match(t.oxagent(["init"]).stdout, /gitignored \.0xagent\//);
  assert.ok(existsSync(join(t.repo, ".0xagent", "config.json")));
  assert.match(readFileSync(join(t.repo, ".gitignore"), "utf8"), /^\.0xagent\/$/m);
  const id = t.oxagent(["new", "--kind", "pi", "--title", "fresh", "--goal", "g"]).stdout.trim();
  const job = JSON.parse(readFileSync(join(t.repo, ".0xagent", "jobs", `${id}.json`), "utf8"));
  assert.equal(job.branch, `0xagent/${id}`);
  const dry = t.oxagent(["run", id, "--dry-run"]).stdout;
  assert.match(dry, new RegExp(`--label 0xagent-${id.slice(0, 35)}`));
  assert.match(dry, new RegExp(`worktree: ${join(t.repo, ".0xagent", "worktrees", id).replace(/[.]/g, "\\.")}`));
  assert.equal(brand.sessionPrefix(job), `0xagent-${sha8(id)}`);
  assert.equal(brand.jobBranch({ id: "x" }), "0xagent/x");
});

for (const [stateDir, name] of [[".orka", "orka"], [".orca", "orca"]]) {
  test(`an old ${stateDir}/ is not read: its jobs are not listed and new state goes to .0xagent/`, () => {
    const t = scratch();
    const old = oldRepo(t, stateDir, name);
    assert.equal(brand.stateDirName(t.repo), ".0xagent");
    assert.equal(t.oxagent(["init"]).status, 0);
    assert.ok(existsSync(join(t.repo, ".0xagent", "config.json")));
    const status = t.oxagent(["status"]);
    assert.equal(status.status, 0, status.stderr);
    assert.doesNotMatch(status.stdout, new RegExp(old));
    const id = t.oxagent(["new", "--kind", "pi", "--title", "next", "--goal", "g"]).stdout.trim();
    assert.ok(existsSync(join(t.repo, ".0xagent", "jobs", `${id}.json`)));
    assert.equal(existsSync(join(t.repo, stateDir, "jobs", `${id}.json`)), false);
  });
}

test("old file names are not read: 0xagent.verify.json even when orka.verify.json exists", () => {
  const t = scratch();
  writeFileSync(join(t.repo, "orka.verify.json"), "{}");
  writeFileSync(join(t.repo, "orca.features.md"), "");
  assert.equal(brand.fileName(t.repo, "verify.json"), "0xagent.verify.json");
  assert.equal(brand.fileName(t.repo, "features.md"), "0xagent.features.md");
  assert.deepEqual(brand.fileNames("verify.json"), ["0xagent.verify.json"]);
});

test("env vars: only OXAGENT_* is exported and read", () => {
  assert.deepEqual(brand.envPair("JOB", "j1"), { OXAGENT_JOB: "j1" });
  assert.equal(brand.env("JOB", { ORKA_JOB: "a", ORCA_JOB: "b" }), undefined);
  assert.equal(brand.env("JOB", { OXAGENT_JOB: "new" }), "new");
  const job = { port: 20000, ports: [20000, 20001] };
  assert.deepEqual(portEnv(job), { OXAGENT_PORT: "20000", OXAGENT_PORTS: "20000,20001", PORT: "20000" });
  assert.equal(expandPortVars("${ORKA_PORT} ${OXAGENT_PORT} ${ORCA_PORT_2} ${OXAGENT_PORT_2}", job), "${ORKA_PORT} 20000 ${ORCA_PORT_2} 20001");
});

test("browser tags: only OXAGENT_JOB attributes a Chrome to a job", () => {
  const proc = mkdtempSync(join(tmpdir(), "0xagent-proc-"));
  try {
    const mk = (pid, env) => {
      mkdirSync(join(proc, String(pid)));
      writeFileSync(join(proc, String(pid), "cmdline"), ["/opt/chrome/chrome", "--headless"].join("\0"));
      writeFileSync(join(proc, String(pid), "environ"), env.join("\0"));
      writeFileSync(join(proc, String(pid), "stat"), `${pid} (chrome) S 1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 100`);
    };
    mk(101, ["ORKA_JOB=old-job", "ORKA_WORKER=w1"]);
    mk(102, ["OXAGENT_JOB=new-job", "OXAGENT_WORKER=w2"]);
    const byPid = Object.fromEntries(scanBrowsers({ procRoot: proc, selfPid: 0 }).map((p) => [p.pid, p]));
    assert.ok(!byPid[101]?.job, "an ORKA_JOB tag is not read");
    assert.equal(byPid[102].job, "new-job");
    assert.equal(byPid[102].worker, "w2");
  } finally {
    rmSync(proc, { recursive: true, force: true });
  }
});

test("watchers: only 0xagent.mjs is the CLI script; old FAKE_WATCHERS names are not read", () => {
  assert.ok(brand.isCliScript("/x/bin/0xagent.mjs"));
  for (const old of ["/x/bin/orka.mjs", "/x/bin/orca.mjs", "/x/bin/other.mjs"]) assert.ok(!brand.isCliScript(old), old);
  const dir = mkdtempSync(join(tmpdir(), "0xagent-watchers-"));
  const file = join(dir, "w.json");
  writeFileSync(file, JSON.stringify([{ pid: 9, jobId: "j", cwd: "/r" }]));
  const before = process.env.OXAGENT_FAKE_WATCHERS;
  try {
    process.env.OXAGENT_FAKE_WATCHERS = file;
    assert.deepEqual(listWatchers(), [{ pid: 9, jobId: "j", cwd: "/r" }]);
  } finally {
    if (before === undefined) delete process.env.OXAGENT_FAKE_WATCHERS;
    else process.env.OXAGENT_FAKE_WATCHERS = before;
    rmSync(dir, { recursive: true, force: true });
  }
});
