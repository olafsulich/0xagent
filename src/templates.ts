// Templates and prompt layers (docs/design/factory.md §3.2, §3.2a).
// A Worker's prompt = principles + template body + a pointer to the project's AGENTS.md + the
// parent's handoff, plus a short generated session block. Every layer is a file you can edit and has
// a word cap, so no layer grows into a wall of text.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MODEL_CLASSES, userConfigDir } from "./config.ts";
import type { ModelClass } from "./config.ts";
import { parseHeaderDoc, words } from "./fsx.ts";

export const BUILTIN_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "templates");
export const PROJECT_DIR = "0xagent"; // committed in the project repo: 0xagent/principles.md, 0xagent/templates/*.md
export const CAPS = { principles: 200, template: 250, handoff: 300 } as const;

// What a Worker may do. A child's list must be a subset of its parent's (narrow, never widen).
export const CAPABILITIES = ["read", "run", "web", "write", "spawn", "ask", "tell", "pr", "review", "plan"] as const;
export type Capability = (typeof CAPABILITIES)[number];

export interface Template {
  name: string;
  file: string;
  origin: "builtin" | "user" | "project";
  title: string;
  role: string;
  model: ModelClass;
  can: Capability[];
  grants: Capability[];
  cannot: string[];
  hooks: string[];
  finish: string;
  body: string;
}

export interface Layer { name: string; source: string; text: string; words: number; cap: number | null; sha: string }

const list = (s: string | undefined): string[] => (s ?? "").split(",").map((x) => x.trim()).filter(Boolean);
export const sha = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 12);

export function parseTemplate(text: string, file: string, origin: Template["origin"]): Template {
  const { title, header, body } = parseHeaderDoc(text);
  const name = basename(file, ".md");
  const fail = (msg: string): never => { throw new Error(`${file}: ${msg}`); };
  const model = (header.Model ?? "") as ModelClass;
  if (!MODEL_CLASSES.includes(model)) fail(`Model must be one of ${MODEL_CLASSES.join(", ")}`);
  const can = list(header.Can);
  const grants = list(header.Grants);
  for (const [field, caps] of [["Can", can], ["Grants", grants]] as const) {
    for (const c of caps) if (!(CAPABILITIES as readonly string[]).includes(c)) fail(`unknown capability "${c}" in ${field} (known: ${CAPABILITIES.join(", ")})`);
  }
  if (grants.length && !can.includes("spawn")) fail("Grants needs spawn in Can");
  if (!header.Finish) fail("Finish is required: what the Worker hands back when it ends");
  return { name, file, origin, title, role: header.Role || name, model, can: can as Capability[], grants: grants as Capability[], cannot: (header.Cannot ?? "").split(";").map((x) => x.trim()).filter(Boolean), hooks: list(header.Hooks), finish: header.Finish, body };
}

// Search order, first hit wins: the project's committed 0xagent/, the user's config dir, built-ins.
export function templateDirs(repo: string | null, source: NodeJS.ProcessEnv = process.env): { dir: string; origin: Template["origin"] }[] {
  const dirs: { dir: string; origin: Template["origin"] }[] = [];
  if (repo) dirs.push({ dir: join(repo, PROJECT_DIR, "templates"), origin: "project" });
  dirs.push({ dir: join(userConfigDir(source), "templates"), origin: "user" });
  dirs.push({ dir: join(BUILTIN_DIR), origin: "builtin" });
  return dirs;
}

export function listTemplates(repo: string | null, source?: NodeJS.ProcessEnv): Template[] {
  const seen = new Map<string, Template>();
  for (const { dir, origin } of templateDirs(repo, source)) {
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".md") && n !== "principles.md").sort()) {
      const name = basename(f, ".md");
      if (!seen.has(name)) seen.set(name, parseTemplate(readFileSync(join(dir, f), "utf8"), join(dir, f), origin));
    }
  }
  return [...seen.values()];
}

export function loadTemplate(repo: string | null, name: string, source?: NodeJS.ProcessEnv): Template {
  const t = listTemplates(repo, source).find((x) => x.name === name);
  if (!t) throw new Error(`no template "${name}" (see: 0xagent template list)`);
  return t;
}

export function principlesFile(repo: string | null, source: NodeJS.ProcessEnv = process.env): string {
  const candidates = [repo && join(repo, PROJECT_DIR, "principles.md"), join(userConfigDir(source), "principles.md"), join(BUILTIN_DIR, "principles.md")];
  for (const c of candidates) if (c && existsSync(c)) return c;
  throw new Error("no principles.md found");
}

// A parent may only narrow: a child's Can and Grants must both be inside the parent's Grants.
// (A lead cannot edit files itself but may grant `write` to a builder.)
export function narrow(parent: Pick<Template, "grants">, child: Pick<Template, "can" | "grants">): { ok: true } | { ok: false; widened: Capability[] } {
  const widened = [...new Set([...child.can, ...child.grants])].filter((c) => !parent.grants.includes(c));
  return widened.length ? { ok: false, widened } : { ok: true };
}

export interface SessionInfo { runId: string; taskRef?: string; parentRunId?: string; depth: number; repo: string; worktree?: string; command?: string; notes?: string[] }

function layer(name: string, source: string, text: string, cap: number | null): Layer {
  return { name, source, text: text.trim(), words: words(text), cap, sha: sha(text.trim()) };
}

// The generated block: who this Worker is and how it reaches the rest of the system. Kept short.
function sessionBlock(t: Template, s: SessionInfo, names: string[]): string {
  const cmd = s.command ?? "0xagent";
  const lines = [
    `You are a ${t.role} Worker in 0xagent, run ${s.runId}${s.taskRef ? `, task ${s.taskRef}` : ""}${s.parentRunId ? `, started by run ${s.parentRunId}` : ""}.`,
    s.worktree ? `Work in ${s.worktree}; it is this task's git worktree and branch.` : "",
    ...(s.notes ?? []),
    `You can: ${t.can.join(", ")}.${t.cannot.length ? ` You cannot: ${t.cannot.join("; ")}.` : ""}`,
    t.can.includes("spawn")
      ? `Never use your harness's built-in subagents or task tools. To start a Worker: \`${cmd} spawn <template> --handoff "<brief>" [--claim <path-glob>]...\` (templates: ${names.filter((n) => n !== t.name || n === "lead").join(", ")}; a builder needs claims); it reports back to you in this session when it finishes, so end your turn while you wait. \`${cmd} status\` lists runs; \`${cmd} capabilities\` shows the models, free memory and the project's verification tools.`
      : "Never use your harness's built-in subagents or task tools.",
    `Your run dir, always writable, for notes, drafts and pages: ${s.repo}/.0xagent/runs/${s.runId}/.`,
    t.can.includes("pr") ? `To open or update the task's PR: \`${cmd} pr --title "..." --body-file <file> --tier composes|extends|oneWayDoor --why "..." [--result-file <file>]\` (it tells you when the project needs the result rows). Write the PR body in your run dir.` : "",
    t.can.includes("plan") ? `To file a ready task without starting it: \`${cmd} task create --title "..." --body-file <file>\` (prints its ref). To hold a decision for your one page: \`${cmd} ask ... --batch\`; \`${cmd} tell --link <url-or-file> "<summary>"\` then sends one page with all held decisions.` : "",
    `You never talk to Olaf directly: \`${cmd} ask "<question>" --option a=... --option b=... --recommend a --reason "..."\` for a decision, \`${cmd} tell "<outcome>"\` for news.`,
    `When you are done, run \`${cmd} finish "<result>"\` (or \`--failed\`) with: ${t.finish}. Ending without it counts as failed.`,
  ];
  return lines.filter(Boolean).join("\n");
}

export function assemble(repo: string | null, t: Template, session: SessionInfo, handoff: string, source?: NodeJS.ProcessEnv): Layer[] {
  const pFile = principlesFile(repo, source);
  const agents = repo && existsSync(join(repo, "AGENTS.md")) ? `Read ${join(session.worktree ?? repo, "AGENTS.md")} before you start; it is this project's contract.` : "This project has no AGENTS.md.";
  return [
    layer("principles", pFile, stripTitle(readFileSync(pFile, "utf8")), CAPS.principles),
    layer(`template:${t.name}`, t.file, t.body, CAPS.template),
    layer("project", "AGENTS.md (pointer)", agents, null),
    layer("session", "generated", sessionBlock(t, session, listTemplates(repo, source).map((x) => x.name)), null),
    layer("handoff", "parent", handoff, CAPS.handoff),
  ];
}

const stripTitle = (text: string): string => text.replace(/^\s*# .*\n/, "");

export const render = (layers: Layer[]): string => layers.filter((l) => l.text).map((l) => l.text).join("\n\n");

export const renderMarked = (layers: Layer[]): string =>
  layers.map((l) => `── ${l.name} · ${l.source} · ${l.words}${l.cap ? `/${l.cap}` : ""} words · ${l.sha}\n${l.text || "(empty)"}`).join("\n\n");

export interface LintIssue { file: string; layer: string; words: number; cap: number; biggestParagraph: string }

export function lintText(file: string, layerName: string, text: string, cap: number): LintIssue | null {
  const n = words(text);
  if (n <= cap) return null;
  const biggest = text.split(/\n\s*\n/).sort((a, b) => words(b) - words(a))[0] ?? "";
  return { file, layer: layerName, words: n, cap, biggestParagraph: biggest.trim().slice(0, 160) };
}

export function lint(repo: string | null, source?: NodeJS.ProcessEnv): LintIssue[] {
  const issues: LintIssue[] = [];
  const pFile = principlesFile(repo, source);
  const p = lintText(pFile, "principles", stripTitle(readFileSync(pFile, "utf8")), CAPS.principles);
  if (p) issues.push(p);
  for (const t of listTemplates(repo, source)) {
    const i = lintText(t.file, `template:${t.name}`, t.body, CAPS.template);
    if (i) issues.push(i);
  }
  return issues;
}
