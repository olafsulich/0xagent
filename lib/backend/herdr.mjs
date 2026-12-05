// The herdr adapter: the backend interface (lib/backend/index.mjs) for hc (herdr-core, the default) and
// the deprecated herdr TUI server. Both speak herdr's verb set through lib/term.mjs (term.call runs
// herdr as it is, or translates the verb to hc's JSON-RPC), so one adapter covers both; which one runs
// is term.use(), set by lib/backend/index.mjs select(). This is the only place that builds herdr argv.
//
// Every method returns term.call's raw { code, text, json } in herdr's JSON shape, so callers keep
// reading the fields they always read (json.result.agent.agent_status, ...). A handle is the herdr
// agent name; pane-level methods take the pane id.
import * as termModule from "../term.mjs";

export const CAPS = Object.freeze({ screen: true, keys: true, pinSessionId: true, perAgentEnv: true, structuredQuestions: false, events: false });

const DEFAULT_TIMEOUT_MS = 30000;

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
    prompt(name, text, { timeoutMs = 60000 } = {}) {
      return run(["agent", "prompt", name, text], timeoutMs);
    },
    keys,
    // Enter, for a prompt pasted into the input box but not submitted.
    submit(name, opts) {
      return keys(name, ["Enter"], opts);
    },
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
    // The pane's recent screen, as the watcher reads it for a question (ANSI kept, 80 lines).
    question(pane, { timeoutMs } = {}) {
      return tail(pane, { lines: 80, format: "ansi", timeoutMs });
    },
    tail,
    // herdr has no session lookup: orka pins the session id at start and keeps it in the job.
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
    // orka finds pane processes from /proc (lib/lifecycle.mjs); the adapter has none to add.
    pids() {
      return [];
    },
  };
}
