// The forge port (docs/design/factory.md §4): open a PR, read its state and CI, comment on it, merge it.
// Phase 1 ships GitHub through the `gh` CLI. 0xagent never re-runs a project's checks; it reads them.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

export interface PrState {
  number: number;
  url: string;
  state: "OPEN" | "MERGED" | "CLOSED";
  mergedAt: string | null;
  ci: "green" | "red" | "pending" | "none";
  failing: string[];
  mergeable: boolean | null;
  files: string[]; // gh may list only the first 100 of a large PR
  changedFiles?: number; // how many files the PR changes; more than files.length means the list is cut short
  head?: string; // the PR's head commit
  base?: string; // the branch the PR merges into
}

export interface Forge {
  name: string;
  push(worktree: string, branch: string): void;
  openPr(o: { worktree: string; branch: string; base: string; title: string; body: string }): { number: number; url: string };
  updatePr(worktree: string, number: number, body: string): void;
  pr(worktree: string, number: number): PrState;
  merge(worktree: string, number: number, sha: string): void; // fails when the PR's head is no longer sha
  comment(worktree: string, number: number, body: string): void;
}

const run = (cwd: string, cmd: string, args: string[]): string => {
  try { return execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 32 << 20 }).trim(); }
  catch (e) {
    // Node blames the command ("spawnSync gh ENOENT") when it is the directory that is missing.
    if ((e as NodeJS.ErrnoException).code === "ENOENT" && !existsSync(cwd)) throw new Error(`cannot run ${cmd}: the directory ${cwd} does not exist`);
    throw e;
  }
};

const PASS = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const WAIT = new Set(["PENDING", "QUEUED", "IN_PROGRESS", "EXPECTED", "WAITING", "REQUESTED", ""]);

// statusCheckRollup mixes check runs (status + conclusion) and commit statuses (state).
export function ciOf(rollup: any[]): { ci: PrState["ci"]; failing: string[] } {
  if (!rollup?.length) return { ci: "none", failing: [] };
  const failing: string[] = [];
  let pending = false;
  for (const c of rollup) {
    const name = c.name ?? c.context ?? "check";
    const done = c.status ? c.status === "COMPLETED" : true;
    const result = String(c.conclusion ?? c.state ?? "").toUpperCase();
    if (!done || WAIT.has(result)) pending = true;
    else if (!PASS.has(result)) failing.push(name);
  }
  return { ci: failing.length ? "red" : pending ? "pending" : "green", failing };
}

export function github(): Forge {
  return {
    name: "github",
    push(worktree, branch) {
      run(worktree, "git", ["push", "--quiet", "-u", "origin", `HEAD:refs/heads/${branch}`]);
    },
    openPr({ worktree, branch, base, title, body }) {
      const existing = (() => { try { return JSON.parse(run(worktree, "gh", ["pr", "view", branch, "--json", "number,url,state"])); } catch { return null; } })();
      if (existing && existing.state === "OPEN") { this.updatePr(worktree, existing.number, body); return { number: existing.number, url: existing.url }; }
      const url = run(worktree, "gh", ["pr", "create", "--base", base, "--head", branch, "--title", title, "--body", body]).split("\n").pop()!;
      return { number: Number(url.split("/").pop()), url };
    },
    updatePr(worktree, number, body) {
      run(worktree, "gh", ["pr", "edit", String(number), "--body", body]);
    },
    pr(worktree, number) {
      const j = JSON.parse(run(worktree, "gh", ["pr", "view", String(number), "--json", "number,url,state,mergedAt,statusCheckRollup,mergeable,files,headRefOid,baseRefName,changedFiles"]));
      return {
        number: j.number, url: j.url, state: j.state, mergedAt: j.mergedAt ?? null, ...ciOf(j.statusCheckRollup ?? []),
        mergeable: j.mergeable === "MERGEABLE" ? true : j.mergeable === "CONFLICTING" ? false : null,
        files: (j.files ?? []).map((f: any) => f.path),
        changedFiles: typeof j.changedFiles === "number" ? j.changedFiles : undefined,
        head: j.headRefOid ?? undefined,
        base: j.baseRefName ?? undefined,
      };
    },
    merge(worktree, number, sha) {
      run(worktree, "gh", ["pr", "merge", String(number), "--merge", "--match-head-commit", sha]);
    },
    comment(worktree, number, body) {
      run(worktree, "gh", ["pr", "comment", String(number), "--body", body]);
    },
  };
}

export function forgeFor(name: string): Forge | null {
  if (name === "github") return github();
  return null;
}
