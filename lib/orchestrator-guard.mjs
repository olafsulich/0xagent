// Orchestrator write guard: the lead pane only communicates, delegates and tracks, so product edits
// are refused there. Claude Code runs this file as a PreToolUse hook
// (node lib/orchestrator-guard.mjs claude <job dir> <worktree>, hook JSON on stdin); exit 2 blocks the
// tool and feeds stderr to the model. Pi loads piGuardExtension() and blocks on tool_call.
// Every refusal is a row in <job dir>/decisions.tsv (same shape as the autonomy refusals).
// Verifier mode (--verifier / { verifier: true }) inverts the rule: the verifier pane may write only
// <job dir>/results/, <job dir>/notes/ and the worktree's checks/feature-map files; everything else,
// inside or outside the worktree, is refused. Bash is not guarded.
// Identity (lib/agents.mjs): ORKA_JOB/ORKA_WORKER, else T3CODE_THREAD_ID through <job dir>/agents.json.
// A T3 agent cannot get its own argv, so with a map identity the role picks the mode: orchestrator gets
// the lead guard, verifier the verifier guard, a worker none. --verifier always means verifier mode.
import { appendFileSync, existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import * as agents from "./agents.mjs";

const CLAUDE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const PI_TOOLS = new Set(["edit", "write"]);
const DECISION_HEADER = "ts\tphase\tdecision\twhy\tevidence\tresult\n";
const WHY = "orchestrator pane may only communicate, delegate and track; product edits go to a worker";

const VERIFIER_WHY = "verifier pane may only write results/, notes/ and the checks file; product edits go to a builder";
const VERIFIER_FILES = ["orka.verify.json", "orka.features.md", "orca.verify.json", "orca.features.md"];

const tsvCell = (value) => String(value ?? "").replace(/\r\n|\r|\n/g, "\\n").replace(/\t/g, "\\t");

// realpath of the nearest existing ancestor, with the missing tail re-appended.
function realish(path) {
  let head = path;
  const tail = [];
  for (;;) {
    try {
      return join(realpathSync(head), ...tail.reverse());
    } catch {
      const up = dirname(head);
      if (up === head) return path;
      tail.push(head.slice(up.length).replace(/^[\\/]+/, ""));
      head = up;
    }
  }
}

// realish that also follows a dangling symlink at the leaf (a write through it creates its target).
function realTarget(path, depth = 0) {
  const got = realish(path);
  if (depth > 40) return got;
  try {
    if (lstatSync(got).isSymbolicLink()) return realTarget(resolve(dirname(got), readlinkSync(got)), depth + 1);
  } catch {
    // missing leaf: nothing to follow
  }
  return got;
}

function inside(root, target) {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

function refusalReason(tool, path) {
  return `orka: the orchestrator pane may not ${tool} product files (${path}). Start or steer a worker instead (orka worker / orka steer) and let it make the edit.`;
}

function targetOf(input) {
  const v = input?.file_path ?? input?.notebook_path ?? input?.path;
  return typeof v === "string" && v ? v : "";
}

// The decision for one Claude Code tool call. { ok: true } or { ok: false, path, reason }.
export function checkToolCall({ tool, input, cwd, worktree }) {
  if (!CLAUDE_TOOLS.has(tool)) return { ok: true };
  const raw = targetOf(input);
  if (!raw || !worktree) return { ok: true };
  const path = realish(resolve(cwd || worktree, raw));
  if (!inside(realish(resolve(worktree)), path)) return { ok: true };
  return { ok: false, path, reason: refusalReason(tool, path) };
}

function verifierReason(tool, path) {
  return `orka: the verifier pane may not ${tool} ${path}. It may write only the job's results/ and notes/ dirs and orka.verify.json / orka.features.md; product edits go to a builder (report them in your result).`;
}

// Verifier decision for one tool target, given a raw path. Fails closed without jobDir/worktree.
function verifierAllows(raw, cwd, worktree, jobDir) {
  if (!raw || !worktree || !jobDir) return false;
  const path = realTarget(resolve(cwd || worktree, raw));
  const job = realish(resolve(jobDir));
  for (const dir of ["results", "notes"]) {
    const root = join(job, dir);
    if (path !== root && inside(root, path)) return true;
  }
  const wt = realish(resolve(worktree));
  return VERIFIER_FILES.some((name) => path === join(wt, name));
}

// The verifier decision for one Claude Code tool call. { ok: true } or { ok: false, path, reason }.
export function checkVerifierToolCall({ tool, input, cwd, worktree, jobDir }) {
  if (!CLAUDE_TOOLS.has(tool)) return { ok: true };
  const raw = targetOf(input);
  if (verifierAllows(raw, cwd, worktree, jobDir)) return { ok: true };
  const path = raw ? realTarget(resolve(cwd || worktree || ".", raw)) : "";
  return { ok: false, path, reason: verifierReason(tool, path) };
}

export function logRefusal(jobDir, tool, path, { verifier = false } = {}) {
  const file = join(jobDir, "decisions.tsv");
  mkdirSync(dirname(file), { recursive: true });
  if (!existsSync(file)) writeFileSync(file, DECISION_HEADER);
  const cells = [new Date().toISOString(), "guard", `refused ${tool}`, verifier ? VERIFIER_WHY : WHY, path, "refused"];
  appendFileSync(file, `${cells.map(tsvCell).join("\t")}\n`);
}

// Pi: a factory for the per-job extension. tool_call carries { toolName, input: { path } }.
export function piGuardExtension({ jobDir, worktree, verifier = false }) {
  return function orkaGuard(pi) {
    pi.on("tool_call", (event, ctx) => {
      if (verifier) return piVerifierCall(event, ctx, jobDir, worktree);
      try {
        if (!PI_TOOLS.has(event?.toolName)) return undefined;
        const raw = targetOf(event.input);
        if (!raw) return undefined;
        const path = realish(resolve(ctx?.cwd || worktree, raw));
        if (!inside(realish(resolve(worktree)), path)) return undefined;
        logRefusal(jobDir, event.toolName, path);
        return { block: true, reason: refusalReason(event.toolName, path) };
      } catch {
        return undefined;
      }
    });
  };
}

function piVerifierCall(event, ctx, jobDir, worktree) {
  if (!PI_TOOLS.has(event?.toolName)) return undefined;
  const tool = event.toolName;
  let path = "";
  try {
    const raw = targetOf(event.input);
    if (verifierAllows(raw, ctx?.cwd, worktree, jobDir)) return undefined;
    path = raw ? realTarget(resolve(ctx?.cwd || worktree || ".", raw)) : "";
  } catch {
    // fail closed: an unreadable target is refused
  }
  try {
    logRefusal(jobDir, tool, path, { verifier: true });
  } catch {
    // the refusal still stands when the log cannot be written
  }
  return { block: true, reason: verifierReason(tool, path) };
}

async function readStdin() {
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

// Which guard applies: "lead", "verifier" or null (none). Without an identity the argv decides, as before.
export function guardMode({ verifierFlag = false, identity = null } = {}) {
  if (verifierFlag) return "verifier";
  if (!identity) return "lead";
  if (identity.role === "orchestrator") return "lead";
  if (identity.role === "verifier") return "verifier";
  return null;
}

function identify(jobDir, input, env = process.env) {
  try {
    const id = agents.resolveIdentity({ env, jobDir: resolve(jobDir) });
    if (id?.key && input?.session_id) agents.recordSession(resolve(jobDir), id.key, { sessionId: input.session_id, transcriptPath: input.transcript_path || "" });
    return id;
  } catch {
    return null;
  }
}

async function main(argv) {
  const verifierFlag = argv.includes("--verifier");
  const [kind, jobDir, worktree] = argv.filter((a) => a !== "--verifier");
  if (kind !== "claude" || !jobDir || !worktree) return 0;
  let input;
  try {
    input = JSON.parse(await readStdin());
  } catch {
    return 0;
  }
  if (!input || typeof input !== "object") return 0;
  const mode = guardMode({ verifierFlag, identity: identify(jobDir, input) });
  if (!mode) return 0;
  const verifier = mode === "verifier";
  const args = { tool: input.tool_name, input: input.tool_input, cwd: input.cwd, worktree, jobDir };
  let got;
  try {
    got = verifier ? checkVerifierToolCall(args) : checkToolCall(args);
  } catch {
    if (!verifier || !CLAUDE_TOOLS.has(input.tool_name)) return 0;
    got = { ok: false, path: "", reason: verifierReason(input.tool_name, "") };
  }
  if (got.ok) return 0;
  try {
    logRefusal(resolve(jobDir), input.tool_name, got.path, { verifier });
  } catch {
    // the refusal still stands when the log cannot be written
  }
  process.stderr.write(`${got.reason}\n`);
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => process.exit(code), () => process.exit(0));
}
