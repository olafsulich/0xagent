// Paths and configuration: the repo's committed 0xagent.json, the user's ~/.config/0xagent/config.json,
// and model resolution per runtime (docs/design/factory.md §8).
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { readJsonc } from "./fsx.ts";

export const NAME = "0xagent";
export const STATE_DIR = ".0xagent";
export const PROJECT_CONFIG = "0xagent.json";
export const ENV_PREFIX = "OXAGENT_";

export const env = (key: string, source: NodeJS.ProcessEnv = process.env): string | undefined => source[`${ENV_PREFIX}${key}`];

export function repoRoot(cwd: string = process.cwd()): string {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    throw new Error(`${cwd} is not inside a git repo`);
  }
}

export const stateDir = (repo: string): string => join(repo, STATE_DIR);

export function userConfigDir(source: NodeJS.ProcessEnv = process.env): string {
  return env("CONFIG_DIR", source) ?? join(source.XDG_CONFIG_HOME || join(homedir(), ".config"), NAME);
}

export type Runtime = "t3" | "hc" | "headless";
export type ModelClass = "strong" | "fast" | "independent";
export const MODEL_CLASSES: ModelClass[] = ["strong", "fast", "independent"];
export type Tier = "composes" | "extends" | "oneWayDoor";
export type MergeRule = "auto" | "auto-after-review" | "human";
export const MERGE_RULES: MergeRule[] = ["auto", "auto-after-review", "human"];
export const TIER_NAMES: Tier[] = ["composes", "extends", "oneWayDoor"];
// A declarative override of the flat `merge` map: it applies to a PR file when every key it sets matches.
// branch: a glob on the PR's base branch; tier: the PR's tier; paths: globs on the file. Last match wins per file.
export interface MergeRuleEntry { branch?: string; paths?: string[]; tier?: Tier; rule: MergeRule }
// verifier: a verifier run must pass before a PR merges itself. ci-and-review: no verifier; CI and an independent review at the head are the gate.
export type Verify = "verifier" | "ci-and-review";

export interface RuntimeModels { strong?: string; fast?: string; independent?: string; roles?: Record<string, string> }

export interface ProjectConfig {
  runtime: Runtime;
  models: Partial<Record<Runtime, RuntimeModels>>;
  tasks:
    | { source: "files"; dir: string; writes?: "main" | "branch"; index?: string; check?: string }
    | { source: "command"; command: string }
    | { source: "github"; repo: string } // owner/repo: where `list` and `create` go
    | { source: "linear"; team: string }; // a team key such as ENG
  forge: "github" | "none";
  tools: string[];
  risk: { oneWayDoor: string[] };
  light: { paths: string[]; exclude: string[]; maxLines: number }; // the light lane: what a one-agent task may change (src/lane.ts)
  merge: Record<Tier, MergeRule>;
  mergeRules?: MergeRuleEntry[]; // optional, in order; see mergeRuleFor in src/mergepolicy.ts
  verify: Verify;
  maxDepth: number;
  push: boolean;
  minFreeMb: number; // a run starts only when this much memory is available; otherwise it queues
  // A run starts only while the CPU's "some" avg60 pressure (/proc/pressure/cpu, percent) is below this; otherwise it queues.
  // 0 or null turns the gate off. A machine without that file is never held back.
  maxCpuPressureSome60: number | null;
  // Globs on repo paths whose claims never raise a cross-task collision warning (a file many tasks touch by
  // design). Empty = every overlap is told, as before.
  claimIgnorePaths: string[];
  // Ask categories (`ask --category <name>`) only a human answers: the decision model is never asked.
  // "merge" is always human, listed or not. Names are the repo's own; empty = none besides merge.
  humanCategories: string[];
  maxLiveTasks?: number; // auto-start (a task's Depends header) starts no task while this many tasks have a live lead; unset = no limit
}

export type DecisionProvider = "jev" | "openai" | "gemini";
export type DecisionMode = "off" | "shadow" | "live";

export interface UserConfig {
  command?: string; // the command name agents run; "0xagent" unless set
  doors?: (string | { name: string; webhook?: string; envFile?: string })[]; // webhook doors; a Grok Bot wake file needs no entry
  models?: Partial<Record<Runtime, RuntimeModels>>;
  focus?: string;
  // The decision model (§7): Jev, OpenAI's or Gemini's Decisions API. off, shadow (records only) or live.
  decider?: { provider?: DecisionProvider; keyFile?: string; model?: string; mode?: DecisionMode; threshold?: number };
  linear?: { keyFile?: string }; // a personal API key; linear.key in this dir unless set
}

export const DEFAULTS: ProjectConfig = {
  runtime: "t3",
  models: {
    // Codex is not installed on this T3 server yet, so "independent" is another Claude model for now.
    t3: { strong: "claude/claude-opus-5-5", fast: "claude/claude-sonnet-5-5", independent: "claude/claude-opus-5-5" },
    hc: { strong: "claude-code/opus", fast: "claude-code/sonnet", independent: "openai-codex/gpt-6-luna" }, // through Pi (the ChatGPT plan serves gpt-6-luna); Pi's own default (xAI) is not logged in
    headless: { strong: "claude-code/opus", fast: "claude-code/sonnet", independent: "openai-codex/gpt-6-luna" }, // through Pi (the ChatGPT plan serves gpt-6-luna); Pi's own default (xAI) is not logged in
  },
  tasks: { source: "files", dir: "tasks" },
  forge: "github",
  tools: [],
  risk: { oneWayDoor: [] },
  // Agent instructions and CI are prose too, but they change how the factory and the project behave.
  light: { paths: ["**/*.md", "**/*.mdx"], exclude: ["**/AGENTS.md", "**/CLAUDE.md", "0xagent/**", ".claude/**", ".github/**"], maxLines: 200 },
  merge: { composes: "auto", extends: "human", oneWayDoor: "human" },
  verify: "verifier",
  maxDepth: 3,
  push: false,
  minFreeMb: 1500,
  maxCpuPressureSome60: 70,
  claimIgnorePaths: [],
  humanCategories: [],
};

export interface Config { repo: string; project: ProjectConfig; user: UserConfig; projectFile: string; userFile: string }

function mergeModels(...layers: (Partial<Record<Runtime, RuntimeModels>> | undefined)[]): Partial<Record<Runtime, RuntimeModels>> {
  const out: Partial<Record<Runtime, RuntimeModels>> = {};
  for (const layer of layers) {
    for (const [rt, m] of Object.entries(layer ?? {}) as [Runtime, RuntimeModels][]) {
      const prev = out[rt] ?? {};
      out[rt] = { ...prev, ...m, roles: { ...(prev.roles ?? {}), ...(m.roles ?? {}) } };
    }
  }
  return out;
}

export function validate(p: ProjectConfig, file: string): void {
  const fail = (msg: string): never => { throw new Error(`${file}: ${msg}`); };
  if (!["t3", "hc", "headless"].includes(p.runtime)) fail(`runtime must be t3, hc or headless, not ${JSON.stringify(p.runtime)}`);
  if (p.merge.oneWayDoor !== "human") fail("merge.oneWayDoor is always \"human\"; it cannot be automatic");
  for (const [tier, rule] of Object.entries(p.merge)) if (!MERGE_RULES.includes(rule)) fail(`merge.${tier}: unknown rule ${JSON.stringify(rule)}`);
  if (p.mergeRules !== undefined) {
    if (!Array.isArray(p.mergeRules)) fail("mergeRules must be a list of { branch?, paths?, tier?, rule }");
    for (const [i, e] of (p.mergeRules as unknown[]).entries()) {
      const at = `mergeRules[${i}]`;
      if (!e || typeof e !== "object" || Array.isArray(e)) { fail(`${at} must be an object`); continue; }
      const r = e as Record<string, unknown>;
      for (const k of Object.keys(r)) if (!["branch", "paths", "tier", "rule"].includes(k)) fail(`${at}: unknown key ${JSON.stringify(k)} (use branch, paths, tier, rule)`);
      if (!MERGE_RULES.includes(r.rule as MergeRule)) fail(`${at}.rule must be auto, auto-after-review or human, not ${JSON.stringify(r.rule)}`);
      if (r.branch !== undefined && (typeof r.branch !== "string" || !r.branch.trim())) fail(`${at}.branch must be a glob on the base branch`);
      if (r.tier !== undefined && !TIER_NAMES.includes(r.tier as Tier)) fail(`${at}.tier must be one of ${TIER_NAMES.join(", ")}, not ${JSON.stringify(r.tier)}`);
      if (r.paths !== undefined && (!Array.isArray(r.paths) || !r.paths.length || r.paths.some((x) => typeof x !== "string" || !x.trim()))) fail(`${at}.paths must be a non-empty list of globs`);
      if (r.rule === "auto" && (r.tier === undefined || r.tier === "oneWayDoor")) fail(`${at}: a rule that can apply to oneWayDoor cannot be "auto"; set tier to composes or extends, or use auto-after-review or human`);
      if (r.rule === "auto" && p.verify === "ci-and-review") fail(`${at}: verify: ci-and-review needs every merge rule to be auto-after-review or human`);
    }
  }
  if (p.verify !== "verifier" && p.verify !== "ci-and-review") fail(`verify must be verifier or ci-and-review, not ${JSON.stringify(p.verify)}`);
  if (p.verify === "ci-and-review" && Object.values(p.merge).includes("auto")) fail("verify: ci-and-review needs every merge rule to be auto-after-review or human, so no PR merges itself without an independent review");
  const t = p.tasks as { source?: string; dir?: unknown; writes?: unknown; command?: unknown; repo?: unknown; team?: unknown };
  const named = (v: unknown): boolean => typeof v === "string" && v.trim() !== "";
  if (t.source === "files") {
    if (!named(t.dir)) fail("tasks.dir must name the tasks folder");
    if (t.writes !== undefined && t.writes !== "main" && t.writes !== "branch") fail("tasks.writes must be main or branch");
  } else if (t.source === "command") {
    if (!named(t.command)) fail("tasks.command must name the script that answers the task calls");
  } else if (t.source === "github") {
    if (typeof t.repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(t.repo)) fail(`tasks.repo must be owner/repo, not ${JSON.stringify(t.repo)}`);
  } else if (t.source === "linear") {
    if (typeof t.team !== "string" || !/^[A-Za-z0-9]+$/.test(t.team)) fail(`tasks.team must be a Linear team key such as ENG, not ${JSON.stringify(t.team)}`);
  } else fail(`tasks.source must be files, command, github or linear, not ${JSON.stringify(t.source)}`);
  if (!Array.isArray(p.light.paths) || p.light.paths.some((x) => typeof x !== "string" || !x.trim())) fail("light.paths must be a list of globs");
  if (!Array.isArray(p.light.exclude) || p.light.exclude.some((x) => typeof x !== "string" || !x.trim())) fail("light.exclude must be a list of globs");
  if (!Number.isInteger(p.light.maxLines) || p.light.maxLines < 1) fail("light.maxLines must be a positive whole number");
  const cpu = p.maxCpuPressureSome60 as unknown;
  if (cpu !== null && (typeof cpu !== "number" || !Number.isFinite(cpu) || cpu < 0 || cpu > 100)) fail(`maxCpuPressureSome60 must be a number from 0 to 100 (0 or null turns the gate off), not ${JSON.stringify(cpu)}`);
  if (!Array.isArray(p.claimIgnorePaths) || p.claimIgnorePaths.some((x) => typeof x !== "string" || !x.trim())) fail("claimIgnorePaths must be a list of path globs");
  if (!Array.isArray(p.humanCategories) || p.humanCategories.some((x) => typeof x !== "string" || !/^[\w.-]+$/.test(x))) fail("humanCategories must be a list of category names (letters, digits, . _ -)");
  const cap = p.maxLiveTasks as unknown;
  if (cap !== undefined && cap !== null && (!Number.isInteger(cap) || (cap as number) < 1)) fail(`maxLiveTasks must be a positive whole number, not ${JSON.stringify(cap)}`);
  if (!Number.isInteger(p.maxDepth) || p.maxDepth < 1 || p.maxDepth > 3) fail("maxDepth must be 1, 2 or 3");
}

export function loadConfig(repo: string, source: NodeJS.ProcessEnv = process.env): Config {
  const projectFile = join(repo, PROJECT_CONFIG);
  const userFile = join(userConfigDir(source), "config.json");
  const raw = readJsonc<Partial<ProjectConfig>>(projectFile, {});
  const user = readJsonc<UserConfig>(userFile, {});
  const project: ProjectConfig = {
    ...DEFAULTS,
    ...raw,
    merge: { ...DEFAULTS.merge, ...(raw.merge ?? {}) },
    risk: { ...DEFAULTS.risk, ...(raw.risk ?? {}) },
    light: { ...DEFAULTS.light, ...(raw.light ?? {}) },
    models: mergeModels(DEFAULTS.models, raw.models, user.models),
  };
  validate(project, projectFile);
  return { repo: resolve(repo), project, user, projectFile, userFile };
}

export interface ModelChoice { provider: string; model: string; source: string }

export function parseModel(spec: string): { provider: string; model: string } {
  const i = spec.indexOf("/");
  if (i <= 0 || i === spec.length - 1) throw new Error(`model "${spec}" must be <provider>/<model>`);
  return { provider: spec.slice(0, i), model: spec.slice(i + 1) };
}

// First match wins: the parent's class at spawn, a role pinned on this runtime, the template's
// class on this runtime, the runtime's strong model.
export function resolveModel(cfg: ProjectConfig, opts: { runtime?: Runtime; role: string; templateClass: ModelClass; parentClass?: ModelClass }): ModelChoice {
  const runtime = opts.runtime ?? cfg.runtime;
  const m = cfg.models[runtime] ?? {};
  const pinned = m.roles?.[opts.role];
  if (opts.parentClass && m[opts.parentClass]) return { ...parseModel(m[opts.parentClass] as string), source: `parent class ${opts.parentClass}` };
  if (pinned) return { ...parseModel(pinned), source: `models.${runtime}.roles.${opts.role}` };
  const byClass = m[opts.templateClass];
  if (byClass) return { ...parseModel(byClass), source: `models.${runtime}.${opts.templateClass}` };
  if (m.strong) return { ...parseModel(m.strong), source: `models.${runtime}.strong (fallback)` };
  throw new Error(`no model configured for runtime ${runtime}`);
}
