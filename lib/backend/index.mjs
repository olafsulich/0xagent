// The backend interface orka drives its agents through, and the choice of adapter (docs/backends.md).
// An adapter implements METHODS; lib/backend/herdr.mjs is the one for hc and the deprecated herdr,
// both of which speak herdr's verb set through lib/term.mjs. Only lib/backend/ builds backend argv.
//
//   caps                 { screen, keys, pinSessionId, perAgentEnv, structuredQuestions, events }
//   reachable()          { ok, why }
//   openGroup(spec)      a group of panes for one job (herdr: workspace create)
//   start(spec)          an agent in a pane
//   prompt(h, text)      interrupt(h)       status(h)        wait(h, { until, timeoutMs })
//   question(pane)       tail(pane, opts)   session(h)       rename(h, to)
//   list()               close(pane)        closeGroup(group)  pids(h)
// The herdr adapter also has split, keys, submit, panes, pane and startArgv (verbs the list does not
// name). Its methods return term.call's raw { code, text, json }, so behaviour is herdr's as it was.
import * as term from "../term.mjs";
import { createHerdrBackend } from "./herdr.mjs";

export const METHODS = ["reachable", "openGroup", "start", "prompt", "interrupt", "status", "wait", "question", "tail", "session", "rename", "list", "close", "closeGroup", "pids"];

export const BACKENDS = term.BACKENDS;
export const defaultBackend = term.defaultBackend;

const ADAPTERS = { hc: createHerdrBackend, herdr: createHerdrBackend };

// An adapter for the backend term.use() selected; opts go to its factory ({ env, term }).
export function adapter(opts = {}) {
  const make = ADAPTERS[term.backend()] || createHerdrBackend;
  return make(opts);
}

// Selects the backend every later call runs on (hc or herdr); returns the adapter for it.
export function select(name, opts = {}) {
  term.use(name);
  return adapter(opts);
}

export function current() {
  return term.backend();
}
