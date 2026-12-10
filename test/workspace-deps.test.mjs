import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { applyDeps, planDeps, workspaceKind, workspaceMissing, workspacePackageDirs } from "../lib/deps.mjs";
import * as doctor from "../lib/doctor.mjs";

// main and wt: the same workspace repo (root manifest, lockfile, apps/web depending on packages/core).
function workspace({ kind = "pnpm", workspaces } = {}) {
  const base = mkdtempSync(join(tmpdir(), "0xagent-ws-"));
  process.on("exit", () => rmSync(base, { recursive: true, force: true }));
  const main = join(base, "main");
  const wt = join(base, "wt");
  for (const d of [main, wt]) {
    mkdirSync(join(d, "apps", "web"), { recursive: true });
    mkdirSync(join(d, "packages", "core"), { recursive: true });
    const root = { name: "root", private: true };
    if (kind === "pnpm") {
      writeFileSync(join(d, "pnpm-workspace.yaml"), "packages:\n  - 'apps/*'\n  - \"packages/*\"\n");
      writeFileSync(join(d, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    } else {
      root.workspaces = workspaces;
      writeFileSync(join(d, kind), "{}\n");
    }
    writeFileSync(join(d, "package.json"), JSON.stringify(root));
    writeFileSync(join(d, "apps", "web", "package.json"), JSON.stringify({ name: "@fx/web", dependencies: { "@fx/core": "workspace:*" } }));
    writeFileSync(join(d, "packages", "core", "package.json"), JSON.stringify({ name: "@fx/core" }));
  }
  mkdirSync(join(main, "node_modules", ".pnpm"), { recursive: true });
  mkdirSync(join(main, "apps", "web", "node_modules"), { recursive: true });
  return { base, main, wt };
}

const plainRepo = () => {
  const base = mkdtempSync(join(tmpdir(), "0xagent-ws-plain-"));
  process.on("exit", () => rmSync(base, { recursive: true, force: true }));
  return base;
};

test("workspaceKind: pnpm-workspace.yaml, package.json workspaces as an array or {packages}, else null", () => {
  assert.equal(workspaceKind(workspace().wt), "pnpm");
  assert.equal(workspaceKind(workspace({ kind: "package-lock.json", workspaces: ["apps/*", "packages/*"] }).wt), "package.json");
  assert.equal(workspaceKind(workspace({ kind: "yarn.lock", workspaces: { packages: ["apps/*", "packages/*"] } }).wt), "package.json");
  const plain = plainRepo();
  writeFileSync(join(plain, "package.json"), JSON.stringify({ name: "x", workspaces: [] }));
  assert.equal(workspaceKind(plain), null, "an empty workspaces list is not a workspace");
  writeFileSync(join(plain, "package.json"), JSON.stringify({ name: "x" }));
  assert.equal(workspaceKind(plain), null);
});

test("workspacePackageDirs: expands dir/* from pnpm-workspace.yaml and package.json, honours ! exclusions", () => {
  assert.deepEqual(workspacePackageDirs(workspace().wt), ["apps/web", "packages/core"]);
  const yarn = workspace({ kind: "yarn.lock", workspaces: { packages: ["apps/*", "packages/core", "!apps/web"] } });
  assert.deepEqual(workspacePackageDirs(yarn.wt), ["packages/core"]);
});

test("planDeps: a pnpm workspace worktree gets an install, never a link, even when the lockfile matches main", () => {
  const d = workspace();
  const plan = planDeps(d.main, d.wt);
  assert.deepEqual(plan.map((p) => p.action), ["install"]);
  assert.deepEqual(plan[0].install, ["pnpm", "install", "--frozen-lockfile", "--prefer-offline"]);
  assert.match(plan[0].reason, /pnpm workspace/);
  // An old root link to main (from before this change) is replaced by an install too.
  symlinkSync(join(d.main, "node_modules"), join(d.wt, "node_modules"));
  assert.deepEqual(planDeps(d.main, d.wt).map((p) => p.action), ["install"]);
});

test("planDeps: npm, yarn and bun workspaces use their lockfile's install command", () => {
  const cases = [
    ["package-lock.json", ["npm", "ci"]],
    ["yarn.lock", ["yarn", "install", "--frozen-lockfile"]],
    ["bun.lock", ["bun", "install", "--frozen-lockfile"]],
  ];
  for (const [lock, cmd] of cases) {
    const d = workspace({ kind: lock, workspaces: ["apps/*", "packages/*"] });
    const plan = planDeps(d.main, d.wt);
    assert.deepEqual([plan[0].action, plan[0].install], ["install", cmd], lock);
  }
});

test("applyDeps: the root link to main is removed before the install runs; main's node_modules is untouched", () => {
  const d = workspace();
  writeFileSync(join(d.main, "node_modules", ".pnpm", "marker"), "main");
  symlinkSync(join(d.main, "node_modules"), join(d.wt, "node_modules"));
  const order = [];
  const run = (cmd, cwd) => {
    order.push(`run ${cmd.join(" ")}`);
    assert.equal(cwd, d.wt);
    assert.equal(existsSync(join(d.wt, "node_modules")), false, "the link must be gone before the install");
    mkdirSync(join(cwd, "node_modules"));
    mkdirSync(join(cwd, "apps", "web", "node_modules"));
    return { ok: true };
  };
  const done = applyDeps(d.main, d.wt, planDeps(d.main, d.wt), { run, log: (m) => order.push(m) });
  assert.deepEqual(done, [{ dir: "node_modules", action: "install", ok: true }]);
  assert.equal(order[1], "run pnpm install --frozen-lockfile --prefer-offline");
  assert.ok(lstatSync(join(d.wt, "node_modules")).isDirectory() && !lstatSync(join(d.wt, "node_modules")).isSymbolicLink());
  assert.deepEqual(readdirSync(join(d.main, "node_modules", ".pnpm")), ["marker"], "main's node_modules is untouched");
  assert.deepEqual(planDeps(d.main, d.wt), [], "a real install is left alone");
});

test("planDeps: a real but incomplete root node_modules in a workspace gets the install in place, never removed", () => {
  const d = workspace();
  mkdirSync(join(d.wt, "node_modules"));
  writeFileSync(join(d.wt, "node_modules", "keep"), "x");
  const plan = planDeps(d.main, d.wt);
  assert.deepEqual(plan.map((p) => [p.action, p.install?.join(" ")]), [["install", "pnpm install --frozen-lockfile --prefer-offline"]]);
  assert.match(plan[0].reason, /incomplete: missing apps\/web\/node_modules/);
  assert.equal(planDeps(d.main, d.wt, undefined, { setup: "make deps" })[0].action, "setup");
  const run = (cmd, cwd) => {
    assert.ok(existsSync(join(cwd, "node_modules", "keep")), "the real dir stays while the install runs");
    mkdirSync(join(cwd, "apps", "web", "node_modules"));
    return { ok: true };
  };
  applyDeps(d.main, d.wt, plan, { run });
  assert.ok(existsSync(join(d.wt, "node_modules", "keep")));
  assert.deepEqual(planDeps(d.main, d.wt), [], "complete: nothing more to do");
});

test("worktreeSetup: runs instead of the install, in the worktree root, after the link is removed; a failure is not fatal", () => {
  const d = workspace();
  symlinkSync(join(d.main, "node_modules"), join(d.wt, "node_modules"));
  const plan = planDeps(d.main, d.wt, undefined, { setup: "make deps" });
  assert.deepEqual(plan.map((p) => [p.action, p.setup, p.install]), [["setup", "make deps", undefined]]);
  const calls = [];
  const logs = [];
  const run = (cmd, cwd) => {
    calls.push({ cmd, cwd, linkGone: !existsSync(join(d.wt, "node_modules")) });
    return { ok: false, detail: "exit 2: boom" };
  };
  const done = applyDeps(d.main, d.wt, plan, { run, log: (m) => logs.push(m) });
  assert.deepEqual(calls, [{ cmd: ["sh", "-c", "make deps"], cwd: d.wt, linkGone: true }]);
  assert.deepEqual(done, [{ dir: "node_modules", action: "setup", ok: false }]);
  assert.ok(logs.some((l) => /worktreeSetup failed \(exit 2: boom\)/.test(l)));
  assert.ok(existsSync(join(d.main, "node_modules", ".pnpm")), "main's node_modules is untouched");
  // A blank hook falls back to the install.
  assert.equal(planDeps(d.main, d.wt, undefined, { setup: "  " })[0].action, "install");
});

test("single-package repo still links, even with a setup hook configured", () => {
  const base = plainRepo();
  const main = join(base, "main");
  const wt = join(base, "wt");
  for (const d of [main, wt]) {
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "package.json"), '{"name":"x"}');
    writeFileSync(join(d, "package-lock.json"), '{"lockfileVersion":3}');
  }
  mkdirSync(join(main, "node_modules"));
  assert.deepEqual(planDeps(main, wt).map((p) => p.action), ["link"]);
  assert.deepEqual(planDeps(main, wt, undefined, { setup: "make deps" }).map((p) => p.action), ["link"]);
  assert.equal(workspaceMissing(wt), null);
});

test("doctor depsCheck: a workspace worktree without its install fails with the fix; ok after the install", () => {
  const d = workspace();
  const check = () => doctor.depsCheck({ repo: d.main, worktree: d.wt, plan: planDeps(d.main, d.wt), jobId: "j1", workspace: workspaceMissing(d.wt) });
  const before = check();
  assert.equal(before.status, "fail");
  assert.match(before.detail, /pnpm workspace worktree has no install \(missing node_modules, apps\/web\/node_modules\)/);
  assert.equal(before.fix, `run pnpm install --frozen-lockfile --prefer-offline in ${d.wt}, or 0xagent doctor --job j1 --fix`);
  // Root installed but a package still lacks its node_modules: still missing.
  mkdirSync(join(d.wt, "node_modules"));
  assert.match(check().detail, /missing apps\/web\/node_modules\)/);
  mkdirSync(join(d.wt, "apps", "web", "node_modules"));
  assert.deepEqual([check().status, check().detail], ["ok", "pnpm workspace: installed in the worktree"]);
});

test("doctor depsCheck: a failed worktreeSetup is reported", () => {
  const d = workspace();
  const last = { dir: "node_modules", action: "setup", ok: false };
  const got = doctor.depsCheck({ repo: d.main, worktree: d.wt, plan: planDeps(d.main, d.wt, undefined, { setup: "make deps" }), jobId: "j1", workspace: workspaceMissing(d.wt), last });
  assert.equal(got.status, "fail");
  assert.match(got.detail, /the last worktreeSetup run failed/);
  assert.equal(got.fix, `run worktreeSetup (make deps) in ${d.wt}, or 0xagent doctor --job j1 --fix`);
  // Installed by hand afterwards: the old failure is only a warning.
  mkdirSync(join(d.wt, "node_modules"));
  mkdirSync(join(d.wt, "apps", "web", "node_modules"));
  const after = doctor.depsCheck({ repo: d.main, worktree: d.wt, plan: [], jobId: "j1", workspace: workspaceMissing(d.wt), last });
  assert.equal(after.status, "warn");
});

// A pnpm workspace repo with a job worktree; pnpm is a stub that records its args, cwd and CI.
function workspaceJob() {
  const base = mkdtempSync(join(tmpdir(), "0xagent-ws-cli-"));
  process.on("exit", () => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, "repo");
  const bin = join(base, "bin");
  for (const d of [repo, bin, join(base, "home"), join(base, "run")]) mkdirSync(d, { recursive: true });
  const log = join(base, "calls.log");
  writeFileSync(log, "");
  writeFileSync(join(bin, "pnpm"), `#!/bin/sh\necho "pnpm $* cwd=$(pwd) CI=$CI" >> "${log}"\nmkdir -p node_modules apps/web/node_modules\n`);
  chmodSync(join(bin, "pnpm"), 0o755);
  const g = (args, cwd = repo) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  g(["init", "-q", "-b", "main"]);
  mkdirSync(join(repo, "apps", "web"), { recursive: true });
  writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
  writeFileSync(join(repo, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n");
  writeFileSync(join(repo, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  writeFileSync(join(repo, "package.json"), '{"name":"root"}');
  writeFileSync(join(repo, "apps", "web", "package.json"), '{"name":"web","dependencies":{"left-pad":"1"}}');
  g(["add", "."]);
  g(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init"]);
  mkdirSync(join(repo, "node_modules", ".pnpm"), { recursive: true });
  const env = { PATH: `${bin}:${process.env.PATH}`, HOME: join(base, "home"), XDG_RUNTIME_DIR: join(base, "run"), OXAGENT_NO_WATCH: "1", OXAGENT_MEMORY_GUARD: "off" };
  const oxagent = (args) => spawnSync("timeout", ["60", process.execPath, OXAGENT, ...args, "--cwd", repo], { encoding: "utf8", env: { ...process.env, ...env } });
  oxagent(["init"]);
  const id = oxagent(["new", "--kind", "pi", "--title", "d", "--goal", "g", "--no-gate"]).stdout.trim();
  const wt = join(repo, ".0xagent", "worktrees", id);
  g(["worktree", "add", "-q", "-b", `0xagent/${id}`, wt, "HEAD"]);
  const path = join(repo, ".0xagent", "jobs", `${id}.json`);
  const job = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...job, worktree: wt }));
  symlinkSync(join(repo, "node_modules"), join(wt, "node_modules"));
  const config = (extra) => {
    const cfgPath = join(repo, ".0xagent", "config.json");
    writeFileSync(cfgPath, JSON.stringify({ ...JSON.parse(readFileSync(cfgPath, "utf8")), ...extra }));
  };
  return { repo, wt, id, oxagent, config, calls: () => readFileSync(log, "utf8"), read: () => JSON.parse(readFileSync(path, "utf8")) };
}

const OXAGENT = join(import.meta.dirname, "..", "bin", "0xagent.mjs");

test("0xagent doctor --fix: a workspace worktree drops the link and runs pnpm install in the worktree with CI=true", () => {
  const t = workspaceJob();
  const before = t.oxagent(["doctor", "--job", t.id]);
  assert.match(before.stdout, /pnpm workspace worktree has no install \(missing node_modules, apps\/web\/node_modules\)/);
  const r = t.oxagent(["doctor", "--job", t.id, "--fix"]);
  assert.match(r.stderr, /deps: pnpm workspace: packages need an install of their own \(replaces the link to main\); running pnpm install --frozen-lockfile --prefer-offline/);
  assert.match(t.calls(), new RegExp(`^pnpm install --frozen-lockfile --prefer-offline cwd=${t.wt} CI=true$`, "m"));
  assert.ok(!lstatSync(join(t.wt, "node_modules")).isSymbolicLink());
  assert.match(r.stdout, /pnpm workspace: installed in the worktree/);
  assert.deepEqual(readdirSync(join(t.repo, "node_modules")), [".pnpm"], "main's node_modules is untouched");
});

test("0xagent doctor --fix: an empty real root node_modules with a package missing its own is installed in place; doctor ok after", () => {
  const t = workspaceJob();
  rmSync(join(t.wt, "node_modules"));
  mkdirSync(join(t.wt, "node_modules"));
  const before = t.oxagent(["doctor", "--job", t.id]);
  assert.match(before.stdout, /pnpm workspace worktree has no install \(missing apps\/web\/node_modules\)/);
  const r = t.oxagent(["doctor", "--job", t.id, "--fix"]);
  assert.match(r.stderr, /incomplete: missing apps\/web\/node_modules\); running pnpm install --frozen-lockfile --prefer-offline/);
  assert.match(t.calls(), new RegExp(`^pnpm install --frozen-lockfile --prefer-offline cwd=${t.wt} CI=true$`, "m"));
  assert.match(r.stdout, /pnpm workspace: installed in the worktree/);
  assert.equal(t.oxagent(["doctor", "--job", t.id]).stdout.includes("installed in the worktree"), true);
});

test("0xagent doctor --fix: worktreeSetup from .0xagent/config.json runs instead of the install; a failing hook is reported", () => {
  const t = workspaceJob();
  t.config({ worktreeSetup: "echo hook cwd=$(pwd) >> hook.log; exit 3" });
  const r = t.oxagent(["doctor", "--job", t.id, "--fix"]);
  assert.match(r.stderr, /deps: worktreeSetup failed \(exit 3/);
  assert.equal(readFileSync(join(t.wt, "hook.log"), "utf8"), `hook cwd=${t.wt}\n`);
  assert.equal(t.calls(), "", "pnpm install never ran");
  assert.equal(existsSync(join(t.repo, "node_modules", "hook.log")), false);
  assert.match(r.stdout, /the last worktreeSetup run failed/);
  assert.match(r.stdout, /run worktreeSetup \(echo hook/);
  assert.deepEqual(t.read().deps.at(-1).action, "setup");
});
