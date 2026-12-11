// Remote task sources (docs/design/factory.md §4a): GitHub issues through the `gh` CLI, Linear issues
// through its GraphQL API. Refs carry everything needed to reach the task (`gh:owner/repo#12`,
// `lin:ENG-12`), so one adapter serves any repo or team; the project's configured repo or team is only
// where `list` and `create` go. The TaskSource calls are synchronous, so both shell out.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { userConfigDir } from "./config.ts";
import type { UserConfig } from "./config.ts";
import { readJsonc } from "./fsx.ts";
import type { Draft, Outcome, Task, TaskSource } from "./tasks.ts";

// `cmd args` with optional stdin; returns stdout. Tests inject a fake.
export type Runner = (cmd: string, args: string[], input?: string) => string;

export const execRunner: Runner = (cmd, args, input) => {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", input, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"], timeout: 60000 });
  } catch (e) {
    const x = e as { stderr?: string; message: string };
    throw new Error(`${cmd} ${args[0]} failed: ${(x.stderr ?? "").trim() || x.message}`);
  }
};

// ---- GitHub issues ----

export const ACTIVE = "0xagent:active";
const FIELDS = "number,title,body,url,state,labels";

interface GhIssue { number: number; title: string; body: string; url: string; state: string; labels: { name: string }[] }

// Closed (or MERGED: `gh issue view` answers for a PR number too) wins; then the labels 0xagent and
// people set; an open issue with none of them is just open.
export function ghStatus(i: Pick<GhIssue, "state" | "labels">): string {
  const labels = new Set((i.labels ?? []).map((l) => l.name));
  if (["CLOSED", "MERGED"].includes(i.state.toUpperCase())) return "done";
  if (labels.has("blocked")) return "blocked";
  if (labels.has(ACTIVE)) return "active";
  if (labels.has("ready")) return "ready";
  return "open";
}

export function parseGhRef(ref: string): { repo: string; number: number } {
  const m = ref.match(/^gh:([\w.-]+\/[\w.-]+)#(\d+)$/);
  if (!m) throw new Error(`not a GitHub issue ref: ${ref} (expected gh:owner/repo#123)`);
  return { repo: m[1], number: Number(m[2]) };
}

export class GitHubIssues implements TaskSource {
  readonly repo?: string;
  private readonly run: Runner;
  constructor(repo?: string, run: Runner = execRunner) { this.repo = repo; this.run = run; }

  private gh(args: string[], input?: string): string { return this.run("gh", args, input); }
  private home(): string {
    if (!this.repo) throw new Error('no GitHub repo configured: set tasks {"source": "github", "repo": "owner/repo"}');
    return this.repo;
  }
  private task(repo: string, i: GhIssue): Task {
    return { ref: `gh:${repo}#${i.number}`, title: i.title, body: i.body ?? "", url: i.url, status: ghStatus(i) };
  }

  get(ref: string): Task {
    const { repo, number } = parseGhRef(ref);
    return this.task(repo, JSON.parse(this.gh(["issue", "view", String(number), "-R", repo, "--json", FIELDS])));
  }

  // `--add-label` fails on a label the repo lacks: create it once and retry.
  private edit(repo: string, number: number, add: string[], remove: string[]): void {
    const args = ["issue", "edit", String(number), "-R", repo, ...add.flatMap((l) => ["--add-label", l]), ...remove.flatMap((l) => ["--remove-label", l])];
    try { this.gh(args); } catch (e) {
      if (!add.length) throw e;
      for (const l of add) { try { this.gh(["label", "create", l, "-R", repo]); } catch { /* exists already */ } }
      this.gh(args);
    }
  }

  private labels(ref: string): Set<string> {
    const { repo, number } = parseGhRef(ref);
    const i: GhIssue = JSON.parse(this.gh(["issue", "view", String(number), "-R", repo, "--json", "labels,state"]));
    return new Set(i.labels.map((l) => l.name));
  }

  // Taken: no longer `ready`, so a Swarm does not pick it up twice. Only labels it has are removed.
  start(ref: string, runId: string): void {
    const { repo, number } = parseGhRef(ref);
    this.edit(repo, number, [ACTIVE], this.labels(ref).has("ready") ? ["ready"] : []);
    this.comment(ref, `Taken by 0xagent run ${runId}.`);
  }

  comment(ref: string, text: string): void {
    const { repo, number } = parseGhRef(ref);
    this.gh(["issue", "comment", String(number), "-R", repo, "--body-file", "-"], text);
  }

  // Done closes the issue; failed keeps it open and labelled `blocked` for a person to look at.
  finish(ref: string, outcome: Outcome): void {
    const { repo, number } = parseGhRef(ref);
    const had = this.labels(ref);
    if (outcome.status === "done") {
      this.comment(ref, `Done by 0xagent: ${outcome.summary}${outcome.pr ? `\n\nPR: ${outcome.pr}` : ""}`);
      if (had.has(ACTIVE)) this.edit(repo, number, [], [ACTIVE]);
      this.gh(["issue", "close", String(number), "-R", repo, "--reason", "completed"]);
    } else {
      this.comment(ref, `0xagent run failed: ${outcome.summary}${outcome.pr ? `\n\nPR: ${outcome.pr}` : ""}`);
      this.edit(repo, number, ["blocked"], had.has(ACTIVE) ? [ACTIVE] : []);
    }
  }

  list(filter: { status?: string } = {}): Task[] {
    const repo = this.home();
    const s = filter.status;
    const narrow = s === "ready" || s === "blocked" ? ["--label", s] : s === "active" ? ["--label", ACTIVE] : [];
    const state = s === "done" ? "closed" : s ? "open" : "all";
    const out: GhIssue[] = JSON.parse(this.gh(["issue", "list", "-R", repo, "--state", state, ...narrow, "--limit", "100", "--json", FIELDS]));
    return out.map((i) => this.task(repo, i)).filter((t) => !s || t.status === s);
  }

  create(draft: Draft): string {
    const repo = this.home();
    const url = this.gh(["issue", "create", "-R", repo, "--title", draft.title, "--body-file", "-"], draft.body).trim();
    const n = url.match(/\/issues\/(\d+)\s*$/)?.[1];
    if (!n) throw new Error(`gh issue create printed no issue URL: ${url}`);
    return `gh:${repo}#${n}`;
  }
}

// ---- Linear issues ----

export const LINEAR_URL = "https://api.linear.app/graphql";

// Linear's state types, in the local files' words.
const LIN_STATUS: Record<string, string> = { triage: "draft", backlog: "draft", unstarted: "ready", started: "active", completed: "done", canceled: "dropped" };
const LIN_TYPE: Record<string, string> = { ready: "unstarted", active: "started", done: "completed", dropped: "canceled" };

interface LinIssue { id: string; identifier: string; title: string; description: string | null; url: string; state: { type: string; name: string } }
const ISSUE = "id identifier title description url state { type name }";

export function parseLinRef(ref: string): string {
  const m = ref.match(/^lin:([A-Za-z0-9]+-\d+)$/);
  if (!m) throw new Error(`not a Linear issue ref: ${ref} (expected lin:ENG-12)`);
  return m[1];
}

// The key file: user config `linear.keyFile`, else linear.key in the user config dir. Read per call.
export function linearKeyFile(source: NodeJS.ProcessEnv = process.env): string {
  const user = readJsonc<UserConfig>(join(userConfigDir(source), "config.json"), {});
  return user.linear?.keyFile ?? join(userConfigDir(source), "linear.key");
}

export class LinearIssues implements TaskSource {
  readonly team?: string;
  private readonly run: Runner;
  private readonly keyFile: () => string;
  constructor(team?: string, opts: { run?: Runner; keyFile?: () => string } = {}) {
    this.team = team;
    this.run = opts.run ?? execRunner;
    this.keyFile = opts.keyFile ?? (() => linearKeyFile());
  }

  // The key goes in a private header file and the body on stdin, so neither shows in `ps` or a log.
  gql<T>(query: string, variables: Record<string, unknown>): T {
    const file = this.keyFile();
    let key: string;
    try { key = readFileSync(file, "utf8").trim(); } catch { throw new Error(`no Linear API key: put a personal API key in ${file}`); }
    const dir = mkdtempSync(join(tmpdir(), "0xa-lin-"));
    try {
      writeFileSync(join(dir, "h"), `Authorization: ${key}\n`, { mode: 0o600 });
      const out = this.run("curl", ["-sS", "-X", "POST", LINEAR_URL, "-H", "Content-Type: application/json", "-H", `@${join(dir, "h")}`, "--data-binary", "@-"], JSON.stringify({ query, variables }));
      let res: { data?: T; errors?: { message: string }[] };
      try { res = JSON.parse(out); } catch { throw new Error(`Linear answered with no JSON: ${out.slice(0, 200)}`); }
      if (res.errors?.length || !res.data) throw new Error(`Linear: ${res.errors?.map((e) => e.message).join("; ") ?? "no data"}`);
      return res.data;
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  private task(i: LinIssue): Task {
    return { ref: `lin:${i.identifier}`, title: i.title, body: i.description ?? "", url: i.url, status: LIN_STATUS[i.state.type] ?? i.state.name };
  }
  private home(): string {
    if (!this.team) throw new Error('no Linear team configured: set tasks {"source": "linear", "team": "ENG"}');
    return this.team;
  }

  get(ref: string): Task {
    return this.task(this.gql<{ issue: LinIssue }>(`query($id: String!) { issue(id: $id) { ${ISSUE} } }`, { id: parseLinRef(ref) }).issue);
  }

  // Into the issue's own team's first state of the given type ("In Progress" for started).
  private move(ref: string, type: string): void {
    const q = `query($id: String!, $type: String!) { issue(id: $id) { id team { states(filter: { type: { eq: $type } }) { nodes { id name position } } } } }`;
    const { issue } = this.gql<{ issue: { id: string; team: { states: { nodes: { id: string; name: string; position: number }[] } } } }>(q, { id: parseLinRef(ref), type });
    const state = issue.team.states.nodes.sort((a, b) => a.position - b.position)[0];
    if (!state) throw new Error(`the team of ${ref} has no "${type}" state`);
    this.gql(`mutation($id: String!, $stateId: String!) { issueUpdate(id: $id, input: { stateId: $stateId }) { success } }`, { id: issue.id, stateId: state.id });
  }

  start(ref: string, runId: string): void {
    this.move(ref, "started");
    this.comment(ref, `Taken by 0xagent run ${runId}.`);
  }

  // commentCreate wants the issue's id, not its identifier.
  comment(ref: string, text: string): void {
    const { issue } = this.gql<{ issue: { id: string } }>(`query($id: String!) { issue(id: $id) { id } }`, { id: parseLinRef(ref) });
    this.gql(`mutation($issueId: String!, $body: String!) { commentCreate(input: { issueId: $issueId, body: $body }) { success } }`, { issueId: issue.id, body: text });
  }

  // Failed only comments: the issue stays in progress for a person to look at.
  finish(ref: string, outcome: Outcome): void {
    if (outcome.status === "done") {
      this.move(ref, "completed");
      this.comment(ref, `Done by 0xagent: ${outcome.summary}${outcome.pr ? `\n\nPR: ${outcome.pr}` : ""}`);
    } else this.comment(ref, `0xagent run failed: ${outcome.summary}${outcome.pr ? `\n\nPR: ${outcome.pr}` : ""}`);
  }

  list(filter: { status?: string } = {}): Task[] {
    const type = filter.status ? LIN_TYPE[filter.status] : undefined;
    if (filter.status && !type) return []; // a status Linear has no state type for (draft, blocked)
    const q = `query($team: String!${type ? ", $type: String!" : ""}) { issues(first: 100, filter: { team: { key: { eq: $team } }${type ? ", state: { type: { eq: $type } }" : ""} }) { nodes { ${ISSUE} } } }`;
    return this.gql<{ issues: { nodes: LinIssue[] } }>(q, { team: this.home(), ...(type ? { type } : {}) }).issues.nodes.map((i) => this.task(i));
  }

  create(draft: Draft): string {
    const { teams } = this.gql<{ teams: { nodes: { id: string }[] } }>(`query($key: String!) { teams(filter: { key: { eq: $key } }) { nodes { id } } }`, { key: this.home() });
    if (!teams.nodes[0]) throw new Error(`no Linear team ${this.home()}`);
    const q = `mutation($teamId: String!, $title: String!, $description: String!) { issueCreate(input: { teamId: $teamId, title: $title, description: $description }) { success issue { identifier } } }`;
    const r = this.gql<{ issueCreate: { success: boolean; issue: { identifier: string } } }>(q, { teamId: teams.nodes[0].id, title: draft.title, description: draft.body });
    return `lin:${r.issueCreate.issue.identifier}`;
  }
}
