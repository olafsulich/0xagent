// The herdr adapter: the backend interface (lib/backend/index.mjs) for hc (herdr-core, the default) and
// the deprecated herdr TUI server. Both speak herdr's verb set through lib/term.mjs (term.call runs
// herdr as it is, or translates the verb to hc's JSON-RPC), so one adapter covers both; which one runs
// is term.use(), set by lib/backend/index.mjs select(). This is the only place that builds herdr argv.
//
// Every method returns term.call's raw { code, text, json } in herdr's JSON shape, so callers keep
// reading the fields they always read (json.result.agent.agent_status, ...). A handle is the herdr
// agent name; pane-level methods take the pane id.
//
// Screen and keys (caps.screen, caps.keys): everything 0xagent does by reading the agent's terminal or
// typing into it lives here, never in bin/0xagent.mjs or lib/watch.mjs: the folder-trust dialog check
// (trustDialog), the Enter nudge for a pasted but unsubmitted prompt (nudge), the "never started"
// proof for a duplicate pane (screenUnused), the needs-input question (question) and the Claude Code
// / Pi housekeeping popups (question().popup, dismiss). Core reaches them through
// lib/backend/index.mjs terminal(adapter), which skips each one when the caps say the backend has no
// screen or no keys.
import * as termModule from "../term.mjs";

export const CAPS = Object.freeze({ screen: true, keys: true, pinSessionId: true, perAgentEnv: true, structuredQuestions: false, events: false });

const DEFAULT_TIMEOUT_MS = 30000;

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
const BOX_ONLY = /^[\s─-╿▀-▟]*$/u;

// The question at the bottom of a pane: ANSI, frames and box lines dropped, the last non-empty block
// (pulling in the question above a block of only options), at most max characters (the tail).
export function extractQuestion(text, max = 1500) {
  const lines = String(text ?? "")
    .replace(ANSI, "")
    .replaceAll("\r", "")
    .split("\n")
    .map((l) => l.replace(/\s+$/, ""));
  // Frame characters around a line (│ ... │) are decoration, not content.
  const cleaned = lines.map((l) => l.replace(/^[\s│┃]+/u, (m) => (/[│┃]/u.test(m) ? "" : m)).replace(/[\s│┃]+$/u, ""));
  const meaningful = cleaned.map((l) => (BOX_ONLY.test(l) ? "" : l));
  while (meaningful.length && !meaningful[meaningful.length - 1].trim()) meaningful.pop();
  const OPTION = /^\s*(?:[❯>›▶→]\s*)?\(?\d+[.)]\s|^\s*[❯>›▶→]\s/u;
  let start = meaningful.length;
  const back = () => {
    while (start > 0 && meaningful[start - 1].trim()) start -= 1;
  };
  back();
  // A block of only options is incomplete: pull in the question above it.
  while (start > 0 && meaningful.slice(start).filter((l) => l.trim()).every((l) => OPTION.test(l))) {
    while (start > 0 && !meaningful[start - 1].trim()) start -= 1;
    back();
  }
  const out = meaningful.slice(start).join("\n").trim();
  return out.length > max ? out.slice(out.length - max) : out;
}

// True when the pane tail reads like a question: a question mark or a numbered/selector option line.
export function paneShowsQuestion(paneText) {
  return /\?|^\s*(?:[❯>›▶→]\s*)?\(?\d+[.)]\s|^\s*[❯>›▶→]\s/mu.test(extractQuestion(paneText));
}

// Claude Code / Pi product popups that are not agent questions. Entry shape:
//   { name, match, keys }
// `match` runs on the ANSI-stripped bottom of the pane only (last
// HOUSEKEEPING_TAIL_LINES non-empty lines, where the active dialog sits), and
// must hit the dialog's own title text, never a loose phrase an agent question
// could contain. `keys` are sent via `herdr agent send-keys` (dismiss), picking the least
// intrusive option ("Don't show again" > "Not now" > Esc). Update/tip notices
// are deliberately absent: their exact dialog text is unverified, and a loose
// regex would swallow real questions.
export const HOUSEKEEPING_TAIL_LINES = 15;
export const HOUSEKEEPING_POPUPS = [
  { name: "teach-auto-mode", match: /Teach auto mode about your environment\?/i, keys: ["down", "down", "enter"] },
  { name: "session-feedback", match: /How is (?:Claude|Pi) doing this session\?/i, keys: ["0"] },
];

export function matchHousekeeping(text) {
  const lines = String(text ?? "").replace(ANSI, "").split("\n").filter((l) => l.trim());
  const tail = lines.slice(-HOUSEKEEPING_TAIL_LINES).join("\n");
  return HOUSEKEEPING_POPUPS.find((p) => p.match.test(tail)) || null;
}

// What question() returns for one screen: the extracted question, whether the screen shows one, and
// the housekeeping popup on it ({ name, keys } or null). Pure, for tests and the watcher's fakes.
export function readQuestion(paneText) {
  const popup = matchHousekeeping(paneText);
  return { question: extractQuestion(paneText), shown: paneShowsQuestion(paneText), popup: popup ? { name: popup.name, keys: popup.keys } : null };
}

// The pane text in a pane read reply (herdr and hc put it in different places).
export function paneTextOf(got) {
  const r = got.json?.result;
  const t = r?.read?.text ?? r?.text ?? r?.output ?? r?.read;
  return typeof t === "string" ? t : got.text;
}

// Claude Code's folder-trust dialog (it stops a new session in a repo it has not trusted yet).
export const TRUST_DIALOG = /Quick safety check: Is this a project you created or one you trust|Do you trust the files in this folder|Yes, I trust this folder/i;

// What the pane shows: the text still sitting in the input box (after the last prompt line), if any.
export function unsubmittedInput(paneText) {
  const lines = String(paneText || "").split(/\r?\n/);
  const tail = lines.slice(-25).join("\n");
  if (/\[(?:Pasted text|\.\.\.Truncated text)[^\]]*\]/i.test(tail)) return true;
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /^\s*[│|]?\s*[❯>]\s?(.*?)\s*[│|]?\s*$/.exec(lines[i]);
    if (m) return m[1].trim().length > 0;
  }
  return false;
}

// Conversation activity in a pane: an assistant/tool marker line (⏺, ⎿) or any prompt line that
// holds text (a submitted prompt echo; the live input box is checked separately).
export function paneShowsActivity(paneText) {
  return String(paneText || "").split(/\r?\n/).some((l) => /^\s*[│|]?\s*(?:[⏺⎿●]|[❯>]\s+[^\s│|])/.test(l));
}

export function promptSeenInPane(paneText, text) {
  const probe = String(text).split(/\r?\n/).find((l) => l.trim().length >= 20)?.trim().slice(0, 40);
  return Boolean(probe) && String(paneText).includes(probe);
}

// "K=V" pairs as herdr --env flags.
export function envFlags(pairs = []) {
  return pairs.flatMap((p) => ["--env", p]);
}

// herdr agent start argv. extra goes after `--` to the agent's own command line.
export function startArgv({ name, kind, pane, extra = [] }) {
  const args = ["agent", "start", name, "--kind", kind, "--pane", pane, "--timeout", "60000"];
  if (extra.length) args.push("--", ...extra);
  return args;
}

// term: the term layer (tests pass a recorder). env: a function giving the env for each call, or
// undefined to let term.call use process.env.
export function createHerdrBackend({ term = termModule, env } = {}) {
  const run = (args, timeoutMs = DEFAULT_TIMEOUT_MS) => term.call(args, { timeoutMs, env: typeof env === "function" ? env() : env });
  const keys = (name, list, { timeoutMs } = {}) => run(["agent", "send-keys", name, ...list], timeoutMs);
  // Enter, for a prompt pasted into the input box but not submitted.
  const submit = (name, opts) => keys(name, ["Enter"], opts);
  const tail = (pane, { lines, format, timeoutMs } = {}) =>
    run(["pane", "read", pane, "--source", "recent", ...(lines != null ? ["--lines", String(lines)] : []), ...(format ? ["--format", format] : [])], timeoutMs);
  return {
    get name() {
      return term.backend();
    },
    caps: CAPS,
    reachable() {
      if (term.backend() !== "hc" || term.hcReachable()) return { ok: true, why: "" };
      return { ok: false, why: term.hcUnreachable() };
    },
    // A group of panes for one job: a herdr workspace with its root pane.
    openGroup({ cwd, label, env: pairs = [] }, { timeoutMs } = {}) {
      return run(["workspace", "create", "--cwd", cwd, "--label", label, "--no-focus", ...envFlags(pairs)], timeoutMs);
    },
    // An empty pane next to another one, for the next agent.
    split({ pane, direction, cwd, env: pairs = [] }, { timeoutMs } = {}) {
      return run(["pane", "split", "--pane", pane, "--direction", direction, "--cwd", cwd, "--no-focus", ...envFlags(pairs)], timeoutMs);
    },
    startArgv,
    envFlags,
    start({ name, kind, pane, extra = [] }, { timeoutMs } = {}) {
      return run(startArgv({ name, kind, pane, extra }), timeoutMs);
    },
    // term's raw reply plus delivered: null. herdr cannot tell at send time whether the prompt
    // took; 0xagent confirms it from status() (working) and nudge(). An adapter that knows says
    // delivered: true or false.
    prompt(name, text, { timeoutMs = 60000 } = {}) {
      return { ...run(["agent", "prompt", name, text], timeoutMs), delivered: null };
    },
    keys,
    submit,
    // One ctrl+c (callers send two for Claude Code).
    interrupt(name, opts) {
      return keys(name, ["ctrl+c"], opts);
    },
    // herdr agent get: json.result.agent { agent_status, interactive_ready, pane_id, ... }.
    status(name, { timeoutMs } = {}) {
      return run(["agent", "get", name], timeoutMs);
    },
    // herdr agent wait; the call itself gets 15 s more than the wait. Read status() afterwards.
    wait(name, { until = [], timeoutMs }) {
      const args = ["agent", "wait", name, "--timeout", String(timeoutMs)];
      for (const s of until) args.push("--until", s);
      return run(args, timeoutMs + 15000);
    },
    // The needs-input question on the pane's recent screen (ANSI kept, 80 lines), never the raw
    // text: { question, shown, popup } (readQuestion). A failed read is parsed like the old pane
    // text was (paneTextOf falls back to the reply text).
    question(pane, { timeoutMs } = {}) {
      return readQuestion(paneTextOf(tail(pane, { lines: 80, format: "ansi", timeoutMs })));
    },
    // Sends a housekeeping popup's dismiss keys (question().popup) to the agent.
    dismiss(name, popup, opts) {
      return keys(name, popup.keys, opts);
    },
    // True when the pane shows Claude's folder-trust dialog. 0xagent never answers it.
    trustDialog(pane, { timeoutMs = 10000 } = {}) {
      if (!pane) return false;
      const got = tail(pane, { timeoutMs });
      return got.code === 0 && TRUST_DIALOG.test(got.text);
    },
    // Presses Enter when a prompt sits pasted but unsubmitted in the agent's input box.
    nudge(name, pane, opts) {
      if (!pane || !unsubmittedInput(tail(pane).text)) return { nudged: false };
      submit(name, opts);
      return { nudged: true };
    },
    // True only when the screen proves the agent never started: the read succeeds, and it shows no
    // conversation activity, an empty input box and no echo of task. Any doubt is false.
    screenUnused(pane, task) {
      const read = tail(pane);
      if (read.code !== 0 || read.json?.error || typeof read.text !== "string") return false;
      if (paneShowsActivity(read.text) || unsubmittedInput(read.text)) return false;
      return !promptSeenInPane(read.text, task);
    },
    tail,
    // herdr has no session lookup: 0xagent pins the session id at start and keeps it in the job.
    session() {
      return null;
    },
    rename(name, to, { timeoutMs } = {}) {
      return run(["agent", "rename", name, to], timeoutMs);
    },
    // Every agent the backend knows (all jobs).
    list({ timeoutMs } = {}) {
      return run(["agent", "list"], timeoutMs);
    },
    panes({ timeoutMs } = {}) {
      return run(["pane", "list"], timeoutMs);
    },
    pane(pane, { timeoutMs } = {}) {
      return run(["pane", "get", pane], timeoutMs);
    },
    close(pane, { timeoutMs } = {}) {
      return run(["pane", "close", pane], timeoutMs);
    },
    closeGroup(workspace, { timeoutMs } = {}) {
      return run(["workspace", "close", workspace], timeoutMs);
    },
    // 0xagent finds pane processes from /proc (lib/lifecycle.mjs); the adapter has none to add.
    pids() {
      return [];
    },
  };
}
