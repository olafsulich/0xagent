// A per-user registry of the orka repos on this host (docs/pane-hygiene.md). A pane's own data (tag, cwd, name)
// does not always lead to the repo that owns it, so cleanup reads the job records of every registered repo too.
// One small file per repo, written to a temp name and renamed into place: idempotent, and two writers
// never clobber each other. Nothing here throws; an unreadable registry says so instead.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import * as brand from "./brand.mjs";

// ORKA_REPOS_DIR (or ORCA_REPOS_DIR), else $XDG_STATE_HOME/orka/repos, else ~/.local/state/orka/repos.
export function registryDir(env = process.env) {
  const set = brand.env("REPOS_DIR", env);
  if (set) return resolve(set);
  return join(env.XDG_STATE_HOME || join(env.HOME || homedir(), ".local", "state"), "orka", "repos");
}

const fileOf = (dir, repo) => join(dir, `${createHash("sha1").update(resolve(repo)).digest("hex").slice(0, 16)}.json`);

// Adds repo; true when it is registered afterwards. Under `node --test` (NODE_TEST_CONTEXT) nothing is written
// unless a registry dir was named, so the suite never touches the real one.
export function register(repo, env = process.env) {
  if (env.NODE_TEST_CONTEXT && !brand.env("REPOS_DIR", env)) return false;
  try {
    const dir = registryDir(env);
    const path = fileOf(dir, repo);
    const want = resolve(repo);
    try {
      if (JSON.parse(readFileSync(path, "utf8")).repo === want) return true;
    } catch {
      // absent or damaged: write it
    }
    mkdirSync(dir, { recursive: true });
    const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    writeFileSync(tmp, JSON.stringify({ repo: want, at: new Date().toISOString() }) + "\n");
    renameSync(tmp, path);
    return true;
  } catch {
    return false;
  }
}

// { ok, repos }: every registered repo path. ok is false when the registry cannot be read (a damaged entry
// included), and then callers must treat every pane as possibly owned. A missing directory is an empty registry.
// A repo that no longer exists is skipped, and its entry removed.
export function list(env = process.env, { exists = (r) => existsSync(r) } = {}) {
  const dir = registryDir(env);
  let names;
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".json"));
  } catch (err) {
    return err?.code === "ENOENT" ? { ok: true, repos: [] } : { ok: false, repos: [] };
  }
  const repos = [];
  let ok = true;
  for (const n of names) {
    try {
      const repo = JSON.parse(readFileSync(join(dir, n), "utf8")).repo;
      if (typeof repo !== "string" || !repo) throw new Error("no repo");
      if (exists(repo)) repos.push(repo);
      else rmSync(join(dir, n), { force: true });
    } catch {
      ok = false;
    }
  }
  return { ok, repos };
}
