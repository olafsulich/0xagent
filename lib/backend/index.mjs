// The backend interface 0xagent drives its agents through, and the choice of adapter (docs/backends.md).
// An adapter implements METHODS; lib/backend/herdr.mjs is the one for hc and the deprecated herdr,
// both of which speak herdr's verb set through lib/term.mjs. Only lib/backend/ builds backend argv.
//
//   caps                 { screen, keys, pinSessionId, perAgentEnv, structuredQuestions, events }
//   reachable()          { ok, why }
//   openGroup(spec)      a group of panes for one job (herdr: workspace create)
//   start(spec)          an agent in a pane
//   prompt(h, text)      { ...reply, delivered: true | false | null (null = confirm from status) }
//   interrupt(h)         status(h)          wait(h, { until, timeoutMs })
//   question(pane)       { question, shown, popup }: the needs-input question, never raw pane text
//   tail(pane, opts)     session(h)         rename(h, to)
//   list()               close(pane)        closeGroup(group)  pids(h)
// Screen and keys methods, only called when caps say so (through terminal() below):
//   trustDialog(pane)    caps.screen        Claude's folder-trust dialog is on the pane
//   screenUnused(pane, task)  caps.screen   the pane provably never started its task
//   nudge(h, pane)       caps.screen+keys   Enter for a pasted, unsubmitted prompt -> { nudged }
//   dismiss(h, popup)    caps.keys          the keys that close a housekeeping popup (question().popup)
// The herdr adapter also has split, keys, submit, panes, pane and startArgv (verbs the list does not
// name). Its other methods return term.call's raw { code, text, json }, so behaviour is herdr's as it was.
import * as term from "../term.mjs";
import { createHerdrBackend } from "./herdr.mjs";
import { createT3Backend } from "./t3.mjs";

export const METHODS = ["reachable", "openGroup", "start", "prompt", "interrupt", "status", "wait", "question", "tail", "session", "rename", "list", "close", "closeGroup", "pids"];
// Methods an adapter has only when its caps.screen / caps.keys are true.
export const SCREEN_METHODS = ["trustDialog", "screenUnused", "nudge", "dismiss"];

const NO_POPUP = null;

// The terminal-only behaviour 0xagent core (bin/0xagent.mjs, lib/watch.mjs) may use, gated by the
// adapter's caps. Without caps.screen the trust check and the unused-pane proof are skipped (no
// dialog seen; nothing proven unused, so the pane is kept); without caps.screen and caps.keys the
// Enter nudge is skipped; without caps.keys no popup is dismissed. A skipped call never touches the
// adapter, so an adapter without a screen need not have these methods.
export function terminal(bk) {
  const screen = bk?.caps?.screen === true;
  const keys = bk?.caps?.keys === true;
  return {
    screen,
    keys,
    trustDialog: (pane, opts) => (screen ? bk.trustDialog(pane, opts) === true : false),
    screenUnused: (pane, task) => (screen ? bk.screenUnused(pane, task) === true : false),
    nudge: (name, pane, opts) => (screen && keys ? bk.nudge(name, pane, opts) : { nudged: false }),
    canDismiss: keys,
    dismiss: (name, popup, opts) => (keys && popup ? bk.dismiss(name, popup, opts) : NO_POPUP),
  };
}

export const BACKENDS = term.BACKENDS;
export const defaultBackend = term.defaultBackend;

const ADAPTERS = { hc: createHerdrBackend, herdr: createHerdrBackend, t3: createT3Backend };

// An adapter for the backend term.use() selected; opts go to its factory ({ env, term }).
export function adapter(opts = {}) {
  const make = ADAPTERS[term.backend()] || createHerdrBackend;
  return make(opts);
}

// Selects the backend every later call runs on (hc or herdr; t3 has no term state); returns the adapter for it.
export function select(name, opts = {}) {
  // t3 is not a herdr verb set: its adapter (lib/backend/t3.mjs, async) takes { env, config, client, cli }.
  if (name === "t3") return ADAPTERS.t3(opts);
  term.use(name);
  return adapter(opts);
}

export function current() {
  return term.backend();
}

// Backend choice (docs/backends.md). CHOICES are the names a flag, OXAGENT_BACKEND or .0xagent/config.json
// may give; BACKENDS are the ones built. t3 is accepted here and refused by 0xagent's assignBackend until
// its adapter exists. Precedence, highest first: --backend > OXAGENT_BACKEND > config "backend" > hc.
export const CHOICES = ["hc", "t3", "herdr"];
export const DEFAULT_BACKEND = "hc";
export const T3_NOT_BUILT = "the t3 backend is not built yet (docs/backends.md)";
export const T3_DEFAULTS = Object.freeze({ url: "http://127.0.0.1:3773", baseDir: null, provider: "claudeAgent" });

// A backend name from one source, lowercased; throws naming the source when it is not a choice.
export function parseBackend(value, source) {
  const name = String(value ?? "").trim().toLowerCase();
  if (!CHOICES.includes(name)) throw new Error(`${source} must be one of ${CHOICES.join(", ")}, got ${JSON.stringify(String(value ?? ""))}`);
  return name;
}

// The repo config's t3 block with defaults applied; throws on a wrong type or an unknown key.
export function t3Config(block, source = ".0xagent/config.json") {
  if (block === undefined || block === null) return { ...T3_DEFAULTS };
  if (typeof block !== "object" || Array.isArray(block)) throw new Error(`${source} "t3" must be an object with url, baseDir, provider`);
  const unknown = Object.keys(block).filter((k) => !(k in T3_DEFAULTS));
  if (unknown.length) throw new Error(`${source} "t3" has unknown key(s) ${unknown.join(", ")}; allowed: url, baseDir, provider (permissions are not configurable)`);
  const out = { ...T3_DEFAULTS };
  if ("url" in block) {
    if (typeof block.url !== "string" || !block.url.trim()) throw new Error(`${source} "t3.url" must be a non-empty string, such as ${T3_DEFAULTS.url}`);
    out.url = block.url.trim();
  }
  if ("baseDir" in block) {
    if (block.baseDir !== null && (typeof block.baseDir !== "string" || !block.baseDir.trim())) throw new Error(`${source} "t3.baseDir" must be a non-empty string or null (null = the t3 service default)`);
    out.baseDir = block.baseDir === null ? null : block.baseDir.trim();
  }
  if ("provider" in block) {
    if (typeof block.provider !== "string" || !block.provider.trim()) throw new Error(`${source} "t3.provider" must be a non-empty string, such as ${T3_DEFAULTS.provider}`);
    out.provider = block.provider.trim();
  }
  return out;
}

// Every source's backend and which one wins. flag/env/config are raw values (undefined/"" = unset);
// Each set value is parsed even when a higher source wins, so 0xagent doctor can show a bad one.
// Returns { name, source, sources: [{ source, value, set, name, error }] }. When the winning source is
// invalid it throws, or with strict false returns { name: "", source, error, sources }.
export function resolveBackend({ flag, env = process.env, config = {}, configLabel = ".0xagent/config.json", strict = true } = {}) {
  const envValue = env.OXAGENT_BACKEND;
  const sources = [
    { source: "--backend", value: flag },
    { source: "OXAGENT_BACKEND", value: envValue },
    { source: `${configLabel} "backend"`, value: config?.backend },
  ].map((s) => {
    const set = s.value !== undefined && s.value !== null && String(s.value).trim() !== "";
    if (!set) return { ...s, set };
    try {
      return { ...s, set, name: parseBackend(s.value, s.source) };
    } catch (err) {
      return { ...s, set, error: err.message };
    }
  });
  sources.push({ source: "default", value: DEFAULT_BACKEND, set: true, name: DEFAULT_BACKEND });
  const win = sources.find((s) => s.set);
  if (win.error && strict) throw new Error(win.error);
  if (win.error) return { name: "", source: win.source, error: win.error, sources };
  return { name: win.name, source: win.source, sources };
}
