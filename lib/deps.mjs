// Shared dependency dirs for job worktrees. A new worktree symlinks heavy dep
// dirs (node_modules) to the repo's main checkout instead of installing its own.
// When its lockfile differs from main's, it gets a real install instead. A link
// that went missing or broken is repaired the next time 0xagent sets the worktree up.
// A workspace repo (pnpm-workspace.yaml, or package.json "workspaces") never gets a link:
// its packages need node_modules of their own, so the worktree gets a real install, or
// the repo's own setup hook ("worktreeSetup" in .0xagent/config.json) when one is set.
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";

// dir: the dep dir; manifest: its presence marks a project that uses it; locks: in
// priority order, each with the install command for a worktree of its own.
export const DEP_DIRS = [
  {
    dir: "node_modules",
    manifest: "package.json",
    locks: [
      { file: "pnpm-lock.yaml", install: ["pnpm", "install", "--frozen-lockfile"] },
      { file: "yarn.lock", install: ["yarn", "install", "--frozen-lockfile"] },
      { file: "bun.lock", install: ["bun", "install", "--frozen-lockfile"] },
      { file: "bun.lockb", install: ["bun", "install", "--frozen-lockfile"] },
      { file: "package-lock.json", install: ["npm", "ci"] },
      { file: "npm-shrinkwrap.json", install: ["npm", "ci"] },
    ],
    fallback: ["npm", "install"],
  },
];

function read(path) {
  try {
    return readFileSync(path);
  } catch {
    return null;
  }
}

function isRealDir(path) {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

// "missing", "real" (a directory of its own), "link" (resolves to target) or "broken".
export function linkState(path, target) {
  let st;
  try {
    st = lstatSync(path);
  } catch {
    return "missing";
  }
  if (!st.isSymbolicLink()) return "real";
  try {
    if (resolve(readlinkSync(path)) !== resolve(target)) return "broken";
    return statSync(path).isDirectory() ? "link" : "broken";
  } catch {
    return "broken";
  }
}

// Same lockfiles (byte for byte) in both checkouts; with no lockfile, the same manifest.
export function sameLock(main, wt, spec) {
  const present = spec.locks.filter((l) => existsSync(join(main, l.file)) || existsSync(join(wt, l.file)));
  const files = present.length ? present.map((l) => l.file) : [spec.manifest];
  return files.every((f) => {
    const a = read(join(main, f));
    const b = read(join(wt, f));
    return a !== null && b !== null && a.equals(b);
  });
}

export function installCommand(wt, spec) {
  return spec.locks.find((l) => existsSync(join(wt, l.file)))?.install || spec.fallback;
}

export const PNPM_WORKSPACE_INSTALL = ["pnpm", "install", "--frozen-lockfile", "--prefer-offline"];

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

// package.json "workspaces": an array, or { packages: [...] } (yarn). [] when none.
function packageJsonWorkspaces(dir) {
  const ws = readJson(join(dir, "package.json"))?.workspaces;
  const list = Array.isArray(ws) ? ws : Array.isArray(ws?.packages) ? ws.packages : [];
  return list.filter((p) => typeof p === "string" && p.trim());
}

// The "packages:" list of pnpm-workspace.yaml (a block list of strings; enough for package globs).
function pnpmWorkspacePatterns(dir) {
  const text = read(join(dir, "pnpm-workspace.yaml"))?.toString("utf8") || "";
  const out = [];
  let inPackages = false;
  for (const line of text.split("\n")) {
    if (/^packages\s*:/.test(line)) {
      inPackages = true;
      continue;
    }
    if (!inPackages) continue;
    if (/^\S/.test(line)) break;
    const m = /^\s*-\s*["']?([^"'#]+?)["']?\s*(#.*)?$/.exec(line);
    if (m) out.push(m[1]);
  }
  return out;
}

// "pnpm" (pnpm-workspace.yaml at the root), "package.json" ("workspaces" in it) or null.
export function workspaceKind(dir) {
  if (existsSync(join(dir, "pnpm-workspace.yaml"))) return "pnpm";
  return packageJsonWorkspaces(dir).length ? "package.json" : null;
}

// The install a workspace worktree gets when no setup hook is configured.
export function workspaceInstall(wt, spec = DEP_DIRS[0]) {
  return workspaceKind(wt) === "pnpm" ? PNPM_WORKSPACE_INSTALL : installCommand(wt, spec);
}

// Package dirs (relative, with a package.json) matched by the workspace patterns. Supports literal
// dirs and a trailing "/*" or "/**" (one level); "!" exclusions drop a literal dir.
export function workspacePackageDirs(dir) {
  const kind = workspaceKind(dir);
  if (!kind) return [];
  const patterns = kind === "pnpm" ? pnpmWorkspacePatterns(dir) : packageJsonWorkspaces(dir);
  const found = new Set();
  const excluded = new Set(patterns.filter((p) => p.startsWith("!")).map((p) => p.slice(1).replace(/^\.\//, "").replace(/\/$/, "")));
  for (const raw of patterns.filter((p) => !p.startsWith("!"))) {
    const p = raw.replace(/^\.\//, "").replace(/\/$/, "");
    const m = /^(.*?)\/\*\*?$/.exec(p);
    let candidates = [p];
    if (m) {
      try {
        candidates = readdirSync(join(dir, m[1]), { withFileTypes: true })
          .filter((e) => e.isDirectory() && e.name !== "node_modules")
          .map((e) => `${m[1]}/${e.name}`);
      } catch {
        candidates = [];
      }
    } else if (p.includes("*")) continue;
    for (const c of candidates) if (!excluded.has(c) && existsSync(join(dir, c, "package.json"))) found.add(c);
  }
  return [...found].sort();
}

const hasDeps = (pkg) => [pkg?.dependencies, pkg?.devDependencies, pkg?.optionalDependencies].some((d) => d && Object.keys(d).length);

// Where a workspace worktree lacks its install: the root node_modules when it is not a real
// directory, plus (pnpm only: npm/yarn/bun hoist to the root) each package with dependencies
// that has no node_modules. null for a repo that is not a workspace.
export function workspaceMissing(wt) {
  const kind = workspaceKind(wt);
  if (!kind) return null;
  const missing = [];
  if (!isRealDir(join(wt, "node_modules"))) missing.push("node_modules");
  if (kind === "pnpm") {
    for (const d of workspacePackageDirs(wt)) {
      if (hasDeps(readJson(join(wt, d, "package.json"))) && !existsSync(join(wt, d, "node_modules"))) missing.push(`${d}/node_modules`);
    }
  }
  return { kind, missing, install: workspaceInstall(wt) };
}

// What to do for each dep dir of a worktree: [{ dir, action, reason, install? }].
// action: "link", "relink" (replace a missing/broken/stale link), "install"
// (lockfile differs from main's, or the link is broken and main has none), "setup" (a
// workspace worktree with a setup hook: { setup: "<shell command>" }), "ok".
// A worktree dir of its own ("real") is never deleted or replaced. A workspace worktree without
// one always gets "install" (or "setup"), never a link, even when the lockfile matches main's;
// with one, it gets the install in place while workspaceMissing still lists a package dir.
// opts.setup: the repo's worktreeSetup hook (a shell command), used for workspace repos only.
export function planDeps(main, wt, specs = DEP_DIRS, opts = {}) {
  const out = [];
  const workspace = workspaceKind(wt);
  for (const spec of specs) {
    if (!existsSync(join(wt, spec.manifest))) continue;
    const path = join(wt, spec.dir);
    const target = join(main, spec.dir);
    const state = linkState(path, target);
    if (workspace && spec.dir === "node_modules") {
      // A real root dir is kept (never deleted); the install runs in place when a package still lacks its own.
      const missing = state === "real" ? workspaceMissing(wt).missing : [];
      if (state === "real" && !missing.length) continue;
      const why = state === "real" ? ` (incomplete: missing ${missing.join(", ")})` : state === "link" ? " (replaces the link to main)" : state === "broken" ? " (replaces a broken link)" : "";
      const reason = `${workspace === "pnpm" ? "pnpm" : "package.json"} workspace: packages need an install of their own${why}`;
      const setup = typeof opts.setup === "string" && opts.setup.trim() ? opts.setup.trim() : "";
      if (setup) out.push({ dir: spec.dir, action: "setup", reason, setup });
      else out.push({ dir: spec.dir, action: "install", reason, install: workspaceInstall(wt, spec) });
      continue;
    }
    if (state === "real") continue;
    const mainHas = isRealDir(target);
    const same = sameLock(main, wt, spec);
    if (mainHas && same) {
      if (state === "link") out.push({ dir: spec.dir, action: "ok", reason: "linked to main" });
      else out.push({ dir: spec.dir, action: state === "missing" ? "link" : "relink", reason: state === "missing" ? "lockfile matches main" : "link was broken" });
    } else if (mainHas || state !== "missing") {
      // Lockfile differs from main's, or a link points at nothing: the worktree needs its own install.
      const reason = mainHas ? "lockfile differs from main" : "link was broken and main has none";
      out.push({ dir: spec.dir, action: "install", reason, install: installCommand(wt, spec) });
    }
  }
  return out;
}

// Applies a plan. run(cmd, cwd) performs an install and returns { ok, detail }.
// A link (to main or anywhere) is removed before any install or hook runs: an install
// that follows the link would rewrite the main checkout's node_modules.
export function applyDeps(main, wt, plan, { run, log = () => {} }) {
  const done = [];
  for (const step of plan) {
    const path = join(wt, step.dir);
    const target = join(main, step.dir);
    if (step.action === "ok") continue;
    if (linkState(path, target) !== "missing" && linkState(path, target) !== "real") rmSync(path, { force: true });
    if (step.action === "setup") {
      log(`deps: ${step.reason}; running worktreeSetup (${step.setup}) in the worktree`);
      const got = run(["sh", "-c", step.setup], wt);
      log(got.ok ? `deps: worktreeSetup done` : `deps: worktreeSetup failed (${got.detail}); 0xagent doctor --job reports it`);
      done.push({ dir: step.dir, action: "setup", ok: got.ok });
      continue;
    }
    if (step.action === "link" || step.action === "relink") {
      symlinkSync(target, path, "dir");
      log(`deps: linked ${step.dir} -> ${target} (${step.reason})`);
      done.push({ dir: step.dir, action: step.action });
      continue;
    }
    log(`deps: ${step.reason}; running ${step.install.join(" ")} in the worktree`);
    const got = run(step.install, wt);
    log(got.ok ? `deps: installed ${step.dir}` : `deps: install failed (${got.detail}); the worktree has no ${step.dir}`);
    done.push({ dir: step.dir, action: "install", ok: got.ok });
  }
  return done;
}

// Names 0xagent may have linked, for removal and git status filtering.
export const linkNames = (specs = DEP_DIRS) => specs.map((s) => s.dir);

// Removes the dep links (never a real dir) so git worktree remove never follows one.
export function unlinkLinks(wt, specs = DEP_DIRS) {
  for (const name of linkNames(specs)) {
    const path = join(wt, name);
    try {
      if (lstatSync(path).isSymbolicLink()) rmSync(path, { force: true });
    } catch {
      // not there
    }
  }
}

// True for a `git status --porcelain` line that is only one of 0xagent's dep links.
export function isLinkStatusLine(wt, line, specs = DEP_DIRS) {
  const m = /^\?\? (.+)$/.exec(String(line));
  if (!m) return false;
  const name = m[1].replace(/\/$/, "");
  if (!linkNames(specs).includes(name)) return false;
  try {
    return lstatSync(join(wt, name)).isSymbolicLink();
  } catch {
    return false;
  }
}
