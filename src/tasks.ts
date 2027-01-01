// Task sources (docs/design/factory.md §4a). 0xagent never knows a task's format: it holds a ref and
// makes six calls. Local task files are updated straight on main, at the moment something happens;
// when that is not safe (main not checked out, the file has uncommitted edits) the update waits in
// .0xagent/outbox/ and is retried, never forced.
// A project whose main only moves through PRs (ai-course) sets tasks.writes = "branch": the task's own
// branch moves the task forward (active, then done with its Result at PR time) and regenerates the
// index with tasks.index, so the merge itself makes the task done on main.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { stateDir } from "./config.ts";
import type { ProjectConfig } from "./config.ts";
import { parseHeaderDoc, readJson, withLock, writeJson } from "./fsx.ts";
import { newId, now } from "./store.ts";
import { GitHubIssues, LinearIssues } from "./tasksources.ts";
import type { Runner } from "./tasksources.ts";
import { getWorkspace, workspaceKey } from "./workspace.ts";

export interface Task { ref: string; title: string; body: string; url: string; status: string; file?: string; depends?: string[] }
export interface Outcome { status: "done" | "failed"; summary: string; pr?: string }
export interface Draft { title: string; body: string }

export interface TaskSource {
  // Set when the PR must carry the task's done state: `pr` then needs the result rows.
  readonly needsResult?: boolean;
  close?(ref: string, result: string): void;
  // Around the PR's push: until the returned release runs, nothing else commits to the task branch.
  holdBranch?(ref: string): () => void;
  // The project's own task check on the task branch, run before a PR is pushed; null when it passes.
  checkBranch?(ref: string): string | null;
  // Bring the task branch up to date with the base; an index-only conflict is regenerated, never hand-merged.
  syncBranch?(ref: string, base: string): string | null;
  get(ref: string): Task;
  start(ref: string, runId: string): void;
  comment(ref: string, text: string): void;
  finish(ref: string, outcome: Outcome): void;
  list(filter?: { status?: string }): Task[];
  create(draft: Draft): string;
}

// A task's "Depends:" header: refs of the tasks that must be done first, separated by commas or spaces.
// "-", empty or missing means none. 0xagent only stores and enforces it; who depends on what is the project's call.
export function parseDepends(value: string | undefined): string[] {
  const refs = (value ?? "").split(/[\s,]+/).filter((r) => r && !/^[-–—]+$/.test(r));
  return [...new Set(refs)];
}

// A task's "Paths:" header: the globs of the files the task means to change, separated by commas.
// "-", empty or missing means none declared.
export function parseTaskPaths(body: string): string[] {
  const value = new RegExp("^Paths:[ \\t]*(.+?)[ \\t]*$", "mi").exec(body)?.[1];
  return (value ?? "").split(",").map((x) => x.trim()).filter((x) => x && !/^[-–—]+$/.test(x));
}

const git = (cwd: string, args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

// The primary worktree: where main is checked out, even when 0xagent runs inside a task worktree.
export function mainWorktree(repo: string): string {
  const first = git(repo, ["worktree", "list", "--porcelain"]).split("\n").find((l) => l.startsWith("worktree "));
  return first ? first.slice("worktree ".length) : repo;
}

export function defaultBranch(repo: string): string {
  try {
    return git(repo, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).replace(/^origin\//, "");
  } catch {
    try { git(repo, ["rev-parse", "--verify", "--quiet", "refs/heads/main"]); return "main"; } catch { return "master"; }
  }
}

// ---- edits on a task file's text ----

const today = (): string => now().slice(0, 10);

export function setHeader(text: string, key: string, value: string): string {
  const lines = text.split("\n");
  const doc = parseHeaderDoc(text);
  const idx = lines.findIndex((l) => l.startsWith(`${key}:`));
  if (idx >= 0) { lines[idx] = `${key}: ${value}`; return lines.join("\n"); }
  // Insert after the last existing header line.
  const keys = Object.keys(doc.header);
  const last = keys.length ? Math.max(...keys.map((k) => lines.findIndex((l) => l.startsWith(`${k}:`)))) : lines.findIndex((l) => l.startsWith("# "));
  lines.splice(last + 1, 0, `${key}: ${value}`);
  return lines.join("\n");
}

export function appendToSection(text: string, section: string, add: string): string {
  const heading = `## ${section}`;
  const lines = text.replace(/\s*$/, "").split("\n");
  const start = lines.findIndex((l) => l.trim() === heading);
  if (start < 0) return `${lines.join("\n")}\n\n${heading}\n\n${add.trim()}\n`;
  let end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  if (end < 0) end = lines.length;
  while (end > start + 1 && !lines[end - 1].trim()) end--;
  lines.splice(end, 0, ...(end === start + 1 ? ["", add.trim()] : [add.trim()]));
  return `${lines.join("\n")}\n`;
}

// Replace a section's body (or add the section): a second `pr` rewrites the Result rows, never doubles them.
export function replaceSection(text: string, section: string, body: string): string {
  const heading = `## ${section}`;
  const lines = text.replace(/\s*$/, "").split("\n");
  const start = lines.findIndex((l) => l.trim() === heading);
  if (start < 0) return appendToSection(text, section, body);
  let end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  if (end < 0) end = lines.length;
  lines.splice(start + 1, end - start - 1, "", body.trim(), ...(end < lines.length ? [""] : []));
  return `${lines.join("\n")}\n`;
}

// ---- a push in a task worktree ----
// A pre-push gate runs for many minutes and refuses the push when HEAD moved meanwhile, so nothing may
// commit in the worktree then. Two signs of a push: the marker `pr` holds from its first change to the
// branch until the push is over (it covers the steps around `git push` too), and, for a push anyone
// else started, a live `git push` or pre-push process whose cwd is inside the worktree.

const PUSHING = "a push is running in the task worktree";
const MARKER_MAX_MS = 2 * 3600 * 1000; // a killed `pr` leaves its marker behind, and pids are reused
const pushMarker = (main: string, worktree: string): string => join(stateDir(main), "pushing", `${basename(worktree)}.json`);

function isPush(argv: string[]): boolean {
  if (argv.some((a) => /(^|\/)pre-push$/.test(a))) return true;
  if (basename(argv[0] ?? "") !== "git") return false;
  let i = 1;
  while (argv[i]?.startsWith("-")) i += /^(-C|-c|--git-dir|--work-tree|--namespace|--config-env)$/.test(argv[i]) ? 2 : 1;
  return argv[i] === "push";
}

// Linux only; elsewhere there is no /proc and only the marker counts.
function pushProcess(worktree: string): boolean {
  if (!existsSync("/proc")) return false;
  const root = realpathSync(worktree);
  return readdirSync("/proc").some((pid) => {
    if (!/^\d+$/.test(pid)) return false;
    try {
      const cwd = readlinkSync(`/proc/${pid}/cwd`);
      return (cwd === root || cwd.startsWith(`${root}/`)) && isPush(readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0"));
    } catch { return false; } // gone, or not ours to read
  });
}

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

function pushRunning(main: string, worktree: string): boolean {
  const mark = readJson<{ pid: number; since: string } | null>(pushMarker(main, worktree), null);
  if (mark && Date.now() - Date.parse(mark.since) < MARKER_MAX_MS && alive(mark.pid)) return true;
  return pushProcess(worktree);
}

// ---- local files ----

type Op = { ref: string; kind: "start"; runId: string } | { ref: string; kind: "comment"; text: string } | { ref: string; kind: "finish"; outcome: Outcome };

// The branch commit's subject after the task number.
const LABEL: Record<Op["kind"], string> = { start: "active", comment: "notes", finish: "done" };

export class LocalTasks implements TaskSource {
  readonly main: string;
  readonly dir: string;
  readonly push: boolean;
  readonly branch: string;
  readonly writes: "main" | "branch";
  readonly index?: string;
  readonly check?: string;
  readonly worktreeOf: (ref: string) => string | null;

  constructor(repo: string, dir: string, opts: { push?: boolean; writes?: "main" | "branch"; index?: string; check?: string; worktreeOf?: (ref: string) => string | null } = {}) {
    this.main = mainWorktree(repo);
    this.dir = dir;
    this.push = opts.push ?? false;
    this.branch = defaultBranch(this.main);
    this.writes = opts.writes ?? "main";
    this.index = opts.index;
    this.check = opts.check;
    this.worktreeOf = opts.worktreeOf ?? (() => null);
  }

  get needsResult(): boolean { return this.writes === "branch"; }

  private abs(): string { return join(this.main, this.dir); }
  // Branch mode: a task filed by 0xagent waits here (not committed to main, which only moves through
  // PRs) until its branch carries it.
  private drafts(): string { return join(stateDir(this.main), "drafts", this.dir); }

  // tasks/0062, 0062 or tasks/0062-some-slug.md all name tasks/0062-*.md.
  fileOf(ref: string): string {
    const id = basename(ref).replace(/\.md$/, "").match(/^(\d+)/)?.[1];
    for (const dir of [this.abs(), this.drafts()]) {
      if (!id || !existsSync(dir)) continue;
      const hit = readdirSync(dir).find((f) => f.startsWith(`${id}-`) && f.endsWith(".md"));
      if (hit) return join(dir, hit);
    }
    throw new Error(`no task ${ref} in ${this.dir}/`);
  }

  refOf(file: string): string { return `${this.dir}/${basename(file, ".md").match(/^(\d+)/)?.[1]}`; }

  get(ref: string): Task {
    const file = this.fileOf(ref);
    const text = readFileSync(file, "utf8");
    const doc = parseHeaderDoc(text);
    return { ref: this.refOf(file), title: doc.title, body: text, url: `${this.dir}/${basename(file)}`, status: doc.header.Status ?? "", file, depends: parseDepends(doc.header.Depends) };
  }

  list(filter: { status?: string } = {}): Task[] {
    const names = new Set<string>();
    for (const dir of [this.abs(), this.drafts()]) if (existsSync(dir)) for (const f of readdirSync(dir)) if (/^\d+-.*\.md$/.test(f)) names.add(f);
    return [...names]
      .sort()
      .map((f) => this.get(`${this.dir}/${f}`))
      .filter((t) => !filter.status || t.status === filter.status);
  }

  start(ref: string, runId: string): void { this.writes === "branch" ? this.onQuietBranch({ ref, kind: "start", runId }) : this.apply({ ref, kind: "start", runId }); }
  comment(ref: string, text: string): void { this.writes === "branch" ? this.onQuietBranch({ ref, kind: "comment", text }) : this.apply({ ref, kind: "comment", text }); }
  // On a branch-mode project the merged PR already carried the done state; a closed PR leaves main as it was.
  finish(ref: string, outcome: Outcome): void {
    if (this.writes === "main") { this.apply({ ref, kind: "finish", outcome }); return; }
    // Merged: main has the task now, so 0xagent's draft copy goes.
    if (outcome.status === "done") for (const f of existsSync(this.drafts()) ? readdirSync(this.drafts()) : []) if (f.startsWith(`${basename(ref).match(/^(\d+)/)?.[1]}-`)) rmSync(join(this.drafts(), f));
  }
  close(ref: string, result: string): void {
    if (this.writes !== "branch") return;
    this.onBranch({ ref, kind: "finish", outcome: { status: "done", summary: result } });
  }

  // Held while a branch is checked for a push and committed to, so `pr` cannot start one in between.
  private pushLock<T>(fn: () => T): T { return withLock(join(stateDir(this.main), "locks", "push"), fn, { waitMs: 60000 }); }

  // Apply on the task branch now, or queue while the branch is being pushed.
  private onQuietBranch(op: Op): void {
    this.pushLock(() => {
      this.drainBranch(); // what already waited goes first
      const wt = this.worktreeOf(op.ref);
      if (wt && pushRunning(this.main, wt)) this.queue(op, PUSHING);
      else if (wt && this.pending().some((p) => this.worktreeOf(p.op.ref) === wt)) this.queue(op, "an earlier update of this task is still waiting");
      else this.onBranch(op);
    });
  }

  // Each task's queued updates in order; a task still being pushed does not hold up the others.
  private drainBranch(): { applied: number; waiting: number; why?: string } {
    let applied = 0;
    let waiting = 0;
    let why: string | undefined;
    const blocked = new Set<string>();
    for (const { file, op } of this.pending()) {
      const task = this.worktreeOf(op.ref) ?? op.ref;
      if (!blocked.has(task)) {
        try {
          const wt = this.worktreeOf(op.ref);
          if (wt && pushRunning(this.main, wt)) throw new Error(PUSHING);
          this.onBranch(op);
          rmSync(file);
          applied++;
          continue;
        } catch (e) { why = (e as Error).message; blocked.add(task); }
      }
      waiting++;
    }
    return { applied, waiting, ...(why ? { why } : {}) };
  }

  holdBranch(ref: string): () => void {
    const wt = this.worktreeOf(ref);
    if (this.writes !== "branch" || !wt) return () => {};
    const marker = pushMarker(this.main, wt);
    this.pushLock(() => {
      if (pushRunning(this.main, wt)) throw new Error(`a push is already running in ${wt} and its pre-push gate checks HEAD; wait for it to end, then run \`pr\` again`);
      this.drainBranch(); // so this push carries what waited
      writeJson(marker, { pid: process.pid, since: now() });
    });
    return () => this.pushLock(() => {
      rmSync(marker, { force: true });
      this.drainBranch();
    });
  }

  syncBranch(ref: string, base: string): string | null {
    const wt = this.worktreeOf(ref);
    if (!wt) return null;
    try { git(wt, ["fetch", "--quiet", "origin"]); } catch { /* no remote: merge the local ref */ }
    try { git(wt, ["rev-parse", "--verify", "--quiet", base]); } catch { return null; } // no such base: nothing to sync
    try {
      git(wt, ["merge", "--quiet", "--no-edit", "--no-verify", base]);
      return null;
    } catch {
      const conflicted = git(wt, ["diff", "--name-only", "--diff-filter=U"]).split("\n").filter(Boolean);
      const index = this.index ? conflicted.filter((f) => f.startsWith(`${this.dir}/`) && !/\/\d+-[^/]+\.md$/.test(f)) : [];
      if (conflicted.length && index.length === conflicted.length) {
        execFileSync("sh", ["-c", this.index!], { cwd: wt, stdio: ["ignore", "pipe", "pipe"] });
        git(wt, ["add", "--", ...index]);
        git(wt, ["commit", "--quiet", "--no-edit", "--no-verify"]);
        return null;
      }
      try { git(wt, ["merge", "--abort"]); } catch {}
      return `merging ${base} into the task branch conflicts in: ${conflicted.join(", ") || "(unknown)"}`;
    }
  }

  checkBranch(ref: string): string | null {
    const wt = this.worktreeOf(ref);
    if (!this.check || !wt) return null;
    try {
      execFileSync("sh", ["-c", this.check], { cwd: wt, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120000 });
      return null;
    } catch (e) {
      const x = e as { stdout?: string; stderr?: string; message: string };
      return `${x.stdout ?? ""}${x.stderr ?? ""}`.trim().split("\n").slice(-15).join("\n") || x.message;
    }
  }

  // Edit the task on its own branch, regenerate the index there, and commit only the tasks folder.
  private onBranch(op: Op): void {
    const wt = this.worktreeOf(op.ref);
    if (!wt) return; // no branch yet: nothing to move
    const src = this.fileOf(op.ref);
    const file = join(wt, this.dir, basename(src));
    if (!existsSync(file)) { mkdirSync(join(wt, this.dir), { recursive: true }); copyFileSync(src, file); }
    let text = readFileSync(file, "utf8");
    if (op.kind === "finish") text = replaceSection(setHeader(setHeader(text, "Status", "done"), "Updated", today()), "Result", op.outcome.summary);
    else text = this.edit(text, op);
    writeFileSync(file, text);
    if (this.index) execFileSync("sh", ["-c", this.index], { cwd: wt, stdio: ["ignore", "pipe", "pipe"] });
    const id = basename(file, ".md").slice(0, 4);
    for (let i = 0; ; i++) {
      try {
        git(wt, ["add", "--", this.dir]);
        if (!git(wt, ["status", "--porcelain", "--", this.dir])) return;
        git(wt, ["commit", "--quiet", "--no-verify", "-m", `${id}: ${LABEL[op.kind]}`, "--", this.dir]);
        return;
      } catch (e) {
        if (i >= 5 || !/index\.lock/.test(String((e as any).stderr ?? (e as Error).message))) throw e;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000); // a Worker is committing; wait
      }
    }
  }

  create(draft: Draft): string {
    return withLock(join(stateDir(this.main), "locks", "main"), () => {
      const id = this.claimNumber();
      const slug = draft.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").split("-").slice(0, 6).join("-");
      const body = draft.body.trim();
      // A body that opens with its own header lines (Kind:, Paths:) continues the header: one block, no blank line.
      const gap = /^[A-Z][A-Za-z-]*: \S/.test(body) ? "\n" : "\n\n";
      const text = `# ${draft.title}\n\nStatus: draft\nCreated: ${today()}\nUpdated: ${today()}${gap}${body}\n`;
      const file = join(this.writes === "branch" ? this.drafts() : this.abs(), `${id}-${slug}.md`);
      mkdirSync(dirname(file), { recursive: true });
      if (this.writes === "branch") writeFileSync(file, text, { flag: "wx" });
      else this.commitFile(file, text, `tasks: ${id} draft`, true);
      return `${this.dir}/${id}`;
    });
  }

  // The lock alone does not keep numbers apart: a holder that looks stuck loses it. A number is taken
  // by creating its marker file exclusively, so two creators never get the same one.
  private claimNumber(): string {
    // Numbers already taken: main's files (Olaf's uncommitted drafts too), 0xagent's drafts, task files
    // written in any worktree (a planner's branch), the remote's main.
    const worktrees = git(this.main, ["worktree", "list", "--porcelain"]).split("\n").filter((l) => l.startsWith("worktree ")).map((l) => join(l.slice("worktree ".length), this.dir));
    const names = [this.abs(), this.drafts(), ...worktrees].flatMap((d) => (existsSync(d) ? readdirSync(d) : []));
    try { names.push(...git(this.main, ["ls-tree", "--name-only", `origin/${this.branch}`, `${this.dir}/`]).split("\n").map((f) => basename(f))); } catch { /* no remote */ }
    const taken = join(stateDir(this.main), "task-numbers", this.dir);
    mkdirSync(taken, { recursive: true });
    let n = Math.max(0, ...names.map((f) => Number(f.match(/^(\d+)-/)?.[1] ?? 0)), ...readdirSync(taken).map(Number));
    for (;;) {
      const id = String(++n).padStart(4, "0");
      try { writeFileSync(join(taken, id), "", { flag: "wx" }); return id; }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
    }
  }

  private edit(text: string, op: Op): string {
    if (op.kind === "start") return setHeader(setHeader(setHeader(text, "Status", "active"), "Owner", `0xagent:${op.runId}`), "Updated", today());
    if (op.kind === "comment") return setHeader(appendToSection(text, "Notes", op.text), "Updated", today());
    const o = op.outcome;
    let t = setHeader(text, "Updated", today());
    if (o.status === "done") t = appendToSection(setHeader(t, "Status", "done"), "Result", `${o.summary}${o.pr ? `\n\nPR: ${o.pr}` : ""}`);
    else t = appendToSection(setHeader(setHeader(t, "Status", "blocked"), "Blocked", o.summary.split("\n")[0]), "Notes", `0xagent run failed: ${o.summary}`);
    return t;
  }

  // Apply now if main is safe to commit to; otherwise queue it in the outbox.
  apply(op: Op): void {
    withLock(join(stateDir(this.main), "locks", "main"), () => {
      const why = this.unsafe(op.ref);
      if (why) { this.queue(op, why); return; }
      const file = this.fileOf(op.ref);
      this.commitFile(file, this.edit(readFileSync(file, "utf8"), op), `tasks: ${basename(file, ".md").slice(0, 4)} ${op.kind}`, false);
    });
  }

  private unsafe(ref: string): string | null {
    const head = git(this.main, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (head !== this.branch) return `the main checkout is on ${head}, not ${this.branch}`;
    const file = this.fileOf(ref);
    if (git(this.main, ["status", "--porcelain", "--", relative(this.main, file)])) return `${relative(this.main, file)} has uncommitted edits`;
    return null;
  }

  private commitFile(file: string, text: string, message: string, isNew: boolean): void {
    const rel = relative(this.main, file);
    writeFileSync(file, text, { flag: isNew ? "wx" : "w" }); // a new file never replaces one
    if (isNew) git(this.main, ["add", "--", rel]);
    // `git commit -- <path>` commits only this path, whatever else is staged.
    git(this.main, ["commit", "--quiet", "--no-verify", "-m", message, "--", rel]);
    if (this.push) { try { git(this.main, ["push", "--quiet", "origin", this.branch]); } catch { /* the next push carries it */ } }
  }

  private outbox(): string { return join(stateDir(this.main), "outbox"); }

  private queue(op: Op, why: string): void {
    writeJson(join(this.outbox(), `${newId("o")}.json`), { op, why, queued: now() });
  }

  pending(): { file: string; op: Op; why: string }[] {
    if (!existsSync(this.outbox())) return [];
    return readdirSync(this.outbox()).filter((f) => f.endsWith(".json")).sort().map((f) => ({ file: join(this.outbox(), f), ...readJson<{ op: Op; why: string }>(join(this.outbox(), f), { op: { ref: "", kind: "comment", text: "" }, why: "" }) }));
  }

  // Retry queued updates in order; stop at the first one that is still unsafe, to keep the order.
  flush(): { applied: number; waiting: number; why?: string } {
    if (this.writes === "branch") return this.pushLock(() => this.drainBranch());
    let applied = 0;
    const items = this.pending();
    for (const item of items) {
      const why = withLock(join(stateDir(this.main), "locks", "main"), () => {
        const w = this.unsafe(item.op.ref);
        if (w) return w;
        const file = this.fileOf(item.op.ref);
        this.commitFile(file, this.edit(readFileSync(file, "utf8"), item.op), `tasks: ${basename(file, ".md").slice(0, 4)} ${item.op.kind}`, false);
        rmSync(item.file);
        return null;
      });
      if (why) return { applied, waiting: items.length - applied, why };
      applied++;
    }
    return { applied, waiting: 0 };
  }
}

// ---- a project's own script: `<command> <call> <json args>` prints JSON on stdout ----

export class CommandTasks implements TaskSource {
  readonly repo: string;
  readonly command: string;
  constructor(repo: string, command: string) { this.repo = repo; this.command = command; }
  private call<T>(name: string, args: unknown): T {
    const out = execFileSync("sh", ["-c", `${this.command} "$0" "$1"`, name, JSON.stringify(args)], { cwd: this.repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return (out.trim() ? JSON.parse(out) : null) as T;
  }
  get(ref: string): Task { return this.call("get", { ref }); }
  start(ref: string, runId: string): void { this.call("start", { ref, runId }); }
  comment(ref: string, text: string): void { this.call("comment", { ref, text }); }
  finish(ref: string, outcome: Outcome): void { this.call("finish", { ref, outcome }); }
  list(filter: { status?: string } = {}): Task[] { return this.call("list", filter) ?? []; }
  create(draft: Draft): string { return this.call<{ ref: string }>("create", draft).ref; }
}

// Routes each call by the ref's prefix (§4a: one project can mix sources): `gh:` to GitHub issues,
// `lin:` to Linear, anything else to the project's own source. `list` and `create` go to the project's
// own source. The branch-mode extras (needsResult, close, checkBranch, syncBranch) belong to one
// source, so callers `pick(ref)` first; `local` is the file source, for its outbox.
export class TaskRouter implements TaskSource {
  readonly home: TaskSource;
  private readonly remotes: Record<string, TaskSource>;
  constructor(home: TaskSource, remotes: Record<string, TaskSource>) { this.home = home; this.remotes = remotes; }
  pick(ref: string): TaskSource { return this.remotes[ref.match(/^([a-z]+):/)?.[1] ?? ""] ?? this.home; }
  get local(): LocalTasks | null { return this.home instanceof LocalTasks ? this.home : null; }
  get(ref: string): Task { return this.pick(ref).get(ref); }
  start(ref: string, runId: string): void { this.pick(ref).start(ref, runId); }
  comment(ref: string, text: string): void { this.pick(ref).comment(ref, text); }
  finish(ref: string, outcome: Outcome): void { this.pick(ref).finish(ref, outcome); }
  list(filter: { status?: string } = {}): Task[] { return this.home.list(filter); }
  create(draft: Draft): string { return this.home.create(draft); }
}

export function taskSource(repo: string, cfg: ProjectConfig, opts: { run?: Runner } = {}): TaskRouter {
  const t = cfg.tasks;
  const gh = new GitHubIssues(t.source === "github" ? t.repo : undefined, opts.run);
  const lin = new LinearIssues(t.source === "linear" ? t.team : undefined, { run: opts.run });
  const home = t.source === "github" ? gh : t.source === "linear" ? lin : t.source === "command" ? new CommandTasks(repo, t.command) : localTasks(repo, cfg);
  return new TaskRouter(home, { gh, lin });
}

function localTasks(repo: string, cfg: ProjectConfig): LocalTasks {
  const t = cfg.tasks as Extract<ProjectConfig["tasks"], { source: "files" }>;
  return new LocalTasks(repo, t.dir, {
    push: cfg.push,
    writes: t.writes,
    index: t.index,
    check: t.check,
    worktreeOf: (ref) => {
      const ws = getWorkspace(mainWorktree(repo), workspaceKey(ref.match(/^\d/) ? `${t.dir}/${ref.match(/^\d+/)![0]}` : ref));
      return ws && !(ws as any).removed && existsSync(ws.worktree) ? ws.worktree : null;
    },
  });
}
