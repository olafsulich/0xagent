import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import * as backends from "../lib/backend/index.mjs";
import { createHerdrBackend, paneShowsActivity, paneShowsQuestion, paneTextOf, promptSeenInPane, readQuestion, startArgv, TRUST_DIALOG, unsubmittedInput } from "../lib/backend/herdr.mjs";
import { defaultDeps, watchJob } from "../lib/watch.mjs";

const ROOT = join(import.meta.dirname, "..");

// A term layer that records every call and answers ok.
function recorder(name, { reachable = true } = {}) {
  const calls = [];
  return {
    calls,
    term: {
      backend: () => name,
      hcReachable: () => reachable,
      hcUnreachable: () => "herdr-core is not running (no socket). OXAGENT_BACKEND=herdr 0xagent run <id>.",
      call(args, opts) {
        calls.push({ args, timeoutMs: opts.timeoutMs, env: opts.env });
        return { code: 0, text: "{}", json: { result: {} } };
      },
    },
  };
}

const RAW = { code: 0, text: "{}", json: { result: {} } };

// method call -> [argv, timeoutMs] the term layer must get, and what the method returns (default:
// term.call's raw result).
const CASES = [
  [(b) => b.openGroup({ cwd: "/w", label: "0xagent x", env: ["PATH=/p", "OXAGENT_JOB=j"] }), ["workspace", "create", "--cwd", "/w", "--label", "0xagent x", "--no-focus", "--env", "PATH=/p", "--env", "OXAGENT_JOB=j"], 30000],
  [(b) => b.split({ pane: "p1", direction: "right", cwd: "/w", env: ["PATH=/p", "A=1"] }), ["pane", "split", "--pane", "p1", "--direction", "right", "--cwd", "/w", "--no-focus", "--env", "PATH=/p", "--env", "A=1"], 30000],
  [(b) => b.split({ pane: "p1", direction: "down", cwd: "/w", env: [] }), ["pane", "split", "--pane", "p1", "--direction", "down", "--cwd", "/w", "--no-focus"], 30000],
  [(b) => b.start({ name: "jx", kind: "claude", pane: "p2", extra: ["--model", "sonnet", "--session-id", "s1"] }, { timeoutMs: 90000 }), ["agent", "start", "jx", "--kind", "claude", "--pane", "p2", "--timeout", "60000", "--", "--model", "sonnet", "--session-id", "s1"], 90000],
  [(b) => b.start({ name: "jx", kind: "pi", pane: "p2" }), ["agent", "start", "jx", "--kind", "pi", "--pane", "p2", "--timeout", "60000"], 30000],
  [(b) => b.prompt("jx", "hello"), ["agent", "prompt", "jx", "hello"], 60000, { ...RAW, delivered: null }],
  [(b) => b.submit("jx"), ["agent", "send-keys", "jx", "Enter"], 30000],
  [(b) => b.interrupt("jx"), ["agent", "send-keys", "jx", "ctrl+c"], 30000],
  [(b) => b.keys("jx", ["Down", "Enter"]), ["agent", "send-keys", "jx", "Down", "Enter"], 30000],
  [(b) => b.status("jx"), ["agent", "get", "jx"], 30000],
  [(b) => b.wait("jx", { until: ["done", "blocked"], timeoutMs: 1000 }), ["agent", "wait", "jx", "--timeout", "1000", "--until", "done", "--until", "blocked"], 16000],
  [(b) => b.tail("p2"), ["pane", "read", "p2", "--source", "recent"], 30000],
  [(b) => b.tail("p2", { timeoutMs: 10000 }), ["pane", "read", "p2", "--source", "recent"], 10000],
  [(b) => b.question("p2"), ["pane", "read", "p2", "--source", "recent", "--lines", "80", "--format", "ansi"], 30000, { question: "{}", shown: false, popup: null }],
  [(b) => b.dismiss("jx", { name: "teach-auto-mode", keys: ["down", "down", "enter"] }), ["agent", "send-keys", "jx", "down", "down", "enter"], 30000],
  [(b) => b.trustDialog("p2"), ["pane", "read", "p2", "--source", "recent"], 10000, false],
  [(b) => b.nudge("jx", "p2"), ["pane", "read", "p2", "--source", "recent"], 30000, { nudged: false }],
  [(b) => b.screenUnused("p2", "a task long enough to have a probe line"), ["pane", "read", "p2", "--source", "recent"], 30000, true],
  [(b) => b.rename("jx", "jx-r1"), ["agent", "rename", "jx", "jx-r1"], 30000],
  [(b) => b.list(), ["agent", "list"], 30000],
  [(b) => b.panes({ timeoutMs: 10000 }), ["pane", "list"], 10000],
  [(b) => b.pane("p2"), ["pane", "get", "p2"], 30000],
  [(b) => b.pane("p2", { timeoutMs: 10000 }), ["pane", "get", "p2"], 10000],
  [(b) => b.close("p2"), ["pane", "close", "p2"], 30000],
  [(b) => b.closeGroup("w1"), ["workspace", "close", "w1"], 30000],
];

for (const name of ["hc", "herdr"]) {
  test(`herdr adapter on ${name}: each method passes the exact argv and timeout to the term layer`, () => {
    for (const [run, argv, timeoutMs, expected = RAW] of CASES) {
      const r = recorder(name);
      const env = { PATH: "/0xagent/bin" };
      const got = run(createHerdrBackend({ term: r.term, env: () => env }));
      assert.deepEqual(got, expected, `${argv}: returns term.call's raw result unless the method parses it`);
      assert.equal(r.calls.length, 1, String(argv));
      assert.deepEqual(r.calls[0].args, argv);
      assert.equal(r.calls[0].timeoutMs, timeoutMs, String(argv));
      assert.equal(r.calls[0].env, env, "the env function is called per call");
    }
  });

  test(`herdr adapter on ${name}: no env given leaves term.call its default (process.env)`, () => {
    const r = recorder(name);
    createHerdrBackend({ term: r.term }).status("jx");
    assert.equal(r.calls[0].env, undefined);
  });
}

test("herdr adapter: name, caps, session, pids, reachable", () => {
  const hc = createHerdrBackend({ term: recorder("hc").term });
  assert.equal(hc.name, "hc");
  assert.deepEqual(Object.keys(hc.caps).sort(), ["events", "keys", "perAgentEnv", "pinSessionId", "screen", "structuredQuestions"]);
  assert.equal(hc.session("jx"), null);
  assert.deepEqual(hc.pids("jx"), []);
  assert.deepEqual(hc.reachable(), { ok: true, why: "" });
  const down = createHerdrBackend({ term: recorder("hc", { reachable: false }).term }).reachable();
  assert.equal(down.ok, false);
  assert.match(down.why, /herdr-core is not running/);
  assert.deepEqual(createHerdrBackend({ term: recorder("herdr", { reachable: false }).term }).reachable(), { ok: true, why: "" });
});

test("startArgv and envFlags build herdr argv", () => {
  assert.deepEqual(startArgv({ name: "a", kind: "claude", pane: "<pane>", extra: [] }), ["agent", "start", "a", "--kind", "claude", "--pane", "<pane>", "--timeout", "60000"]);
  assert.deepEqual(createHerdrBackend({ term: recorder("hc").term }).envFlags(["A=1", "B=2"]), ["--env", "A=1", "--env", "B=2"]);
});

test("backend index: every interface method is on the adapter; select picks hc or herdr", () => {
  const b = backends.adapter();
  for (const m of backends.METHODS) assert.equal(typeof b[m], "function", m);
  assert.ok(b.caps);
  const before = backends.current();
  try {
    assert.equal(backends.select("herdr").name, "herdr");
    assert.equal(backends.current(), "herdr");
    assert.equal(backends.select("hc").name, "hc");
  } finally {
    backends.select(before);
  }
});

test("no herdr argv or term.call outside lib/backend/ in 0xagent.mjs and watch.mjs", () => {
  for (const file of ["bin/0xagent.mjs", "lib/watch.mjs"]) {
    const src = readFileSync(join(ROOT, file), "utf8");
    assert.doesNotMatch(src, /term\.call/, file);
    assert.doesNotMatch(src, /\[\s*"(pane|agent|workspace)",\s*"/, file);
  }
});

// A term layer whose pane read answers the given screen text; records every call.
function screenTerm(screen, { code = 0 } = {}) {
  const calls = [];
  return {
    calls,
    term: {
      backend: () => "hc",
      call(args, opts) {
        calls.push({ args, timeoutMs: opts.timeoutMs });
        if (args[0] === "pane" && args[1] === "read") return { code, text: screen, json: code === 0 ? { result: { read: { text: screen } } } : null };
        return RAW;
      },
    },
  };
}

test("unsubmittedInput: pasted-text marker or text after the last prompt line, empty box is false", () => {
  assert.equal(unsubmittedInput("hello\n> [Pasted text #1 +40 lines]\n"), true);
  assert.equal(unsubmittedInput("❯ do the thing\n"), true);
  assert.equal(unsubmittedInput("│ ❯ do the thing │"), true);
  assert.equal(unsubmittedInput("⏺ worked\n❯ \n"), false);
  assert.equal(unsubmittedInput("> earlier prompt\n❯\n"), false);
  assert.equal(unsubmittedInput(""), false);
});

test("paneShowsActivity, promptSeenInPane and paneShowsQuestion read a screen", () => {
  assert.equal(paneShowsActivity("⏺ Bash(ls)\n  ⎿ ok"), true);
  assert.equal(paneShowsActivity("> do the thing"), true);
  assert.equal(paneShowsActivity("welcome to Claude Code\n❯ "), false);
  const task = "short\nbuild the parser for the config file format";
  assert.equal(promptSeenInPane("❯ build the parser for the config file format", task), true);
  assert.equal(promptSeenInPane("welcome", task), false);
  assert.equal(promptSeenInPane("anything", "short"), false, "no probe line, no echo");
  assert.equal(paneShowsQuestion("Should I proceed?"), true);
  assert.equal(paneShowsQuestion("❯ 1. Yes\n  2. No"), true);
  assert.equal(paneShowsQuestion("builder finished\nnothing more to do"), false);
});

test("question() returns the extracted question, shown and popup, never the raw screen", () => {
  const screen = "\x1b[2m● Bash(ls)\x1b[0m\n\n╭────╮\n│ Keep going? │\n│ ❯ 1. Yes │\n╰────╯";
  const t = screenTerm(screen);
  const got = createHerdrBackend({ term: t.term }).question("p1");
  assert.deepEqual(Object.keys(got), ["question", "shown", "popup"]);
  assert.equal(got.question, "Keep going?\n❯ 1. Yes");
  assert.equal(got.shown, true);
  assert.equal(got.popup, null);
  assert.deepEqual(readQuestion("● Done.\n\n● How is Claude doing this session? (optional)\n  1: Bad 0: Dismiss").popup, { name: "session-feedback", keys: ["0"] });
  assert.equal(paneTextOf({ code: 1, text: "pane not found", json: null }), "pane not found", "a failed read is parsed as its text, as before");
});

test("trustDialog() is true only for a successful read showing Claude's dialog; no pane reads nothing", () => {
  for (const dialog of ["Quick safety check: Is this a project you created or one you trust?", "Do you trust the files in this folder?", "❯ 1. Yes, I trust this folder"]) {
    assert.ok(TRUST_DIALOG.test(dialog));
    assert.equal(createHerdrBackend({ term: screenTerm(dialog).term }).trustDialog("p1"), true, dialog);
  }
  assert.equal(createHerdrBackend({ term: screenTerm("❯ ").term }).trustDialog("p1"), false);
  assert.equal(createHerdrBackend({ term: screenTerm("Do you trust the files in this folder?", { code: 1 }).term }).trustDialog("p1"), false);
  const none = screenTerm("Do you trust the files in this folder?");
  assert.equal(createHerdrBackend({ term: none.term }).trustDialog(""), false);
  assert.equal(none.calls.length, 0);
});

test("nudge() presses Enter only when a prompt sits unsubmitted; no pane reads nothing", () => {
  const pasted = screenTerm("⏺ hi\n> [Pasted text #1 +12 lines]");
  assert.deepEqual(createHerdrBackend({ term: pasted.term }).nudge("jx", "p1"), { nudged: true });
  assert.deepEqual(pasted.calls.map((c) => c.args), [["pane", "read", "p1", "--source", "recent"], ["agent", "send-keys", "jx", "Enter"]]);
  const empty = screenTerm("⏺ working\n❯ ");
  assert.deepEqual(createHerdrBackend({ term: empty.term }).nudge("jx", "p1"), { nudged: false });
  assert.equal(empty.calls.length, 1);
  const none = screenTerm("> [Pasted text #1]");
  assert.deepEqual(createHerdrBackend({ term: none.term }).nudge("jx", ""), { nudged: false });
  assert.equal(none.calls.length, 0);
});

test("screenUnused() is true only for a clean startup screen; activity, input, echo or a failed read keep the pane", () => {
  const task = "build the parser for the config file format";
  const unused = (screen, opts) => createHerdrBackend({ term: screenTerm(screen, opts).term }).screenUnused("p1", task);
  assert.equal(unused("Welcome to Claude Code\n\n❯ "), true);
  assert.equal(unused("⏺ Read(file)\n  ⎿ ok\n❯ "), false);
  assert.equal(unused("Welcome\n❯ half typed"), false);
  assert.equal(unused(`Welcome\n  ${task}\n❯ `), false);
  assert.equal(unused("Welcome\n❯ ", { code: 1 }), false);
});

// An adapter with neither a screen nor keys (a future t3): every screen/keys method throws if called.
function blindAdapter() {
  const touched = [];
  const boom = (m) => () => {
    touched.push(m);
    throw new Error(`${m} called on a backend without screen/keys`);
  };
  return { touched, bk: { caps: { screen: false, keys: false }, trustDialog: boom("trustDialog"), screenUnused: boom("screenUnused"), nudge: boom("nudge"), dismiss: boom("dismiss"), tail: boom("tail"), keys: boom("keys"), question: () => ({ question: "Which database?", shown: true, popup: { name: "teach-auto-mode", keys: ["down"] } }) } };
}

test("caps.screen and caps.keys false: core skips the trust check, Enter nudge, unused-pane proof and popup dismiss without throwing", async () => {
  const { touched, bk } = blindAdapter();
  const t = backends.terminal(bk);
  assert.equal(t.screen, false);
  assert.equal(t.keys, false);
  assert.equal(t.trustDialog("p1"), false, "no screen: no trust dialog seen");
  assert.deepEqual(t.nudge("jx", "p1"), { nudged: false }, "no screen/keys: no Enter nudge");
  assert.equal(t.screenUnused("p1", "task"), false, "no screen: nothing proven unused, the pane is kept");
  assert.equal(t.dismiss("jx", { name: "x", keys: ["0"] }), null, "no keys: no popup dismissed");
  // The watcher's deps from such a backend: no dismiss, so a popup the backend reports is posted.
  const deps = defaultDeps("/repo", bk);
  assert.equal(deps.dismiss, undefined);
  const posts = [];
  const statuses = ["blocked", "unknown", "unknown", "unknown"];
  const r = await watchJob({ jobId: "j1", agent: "a", pane: "p", goneLimit: 3, graceMs: 1, deps: { ...deps, waitAgent: async () => statuses.shift() ?? "unknown", loadJob: async () => ({ id: "j1", title: "T", status: "running" }), post: async (p) => void posts.push(p), sleep: async () => {}, log: () => {}, now: () => 0 } });
  assert.equal(r.exit, "agent-gone");
  assert.equal(posts.length, 1);
  assert.equal(posts[0].question, "Which database?");
  assert.deepEqual(touched, [], "no screen/keys method was called");
});

test("caps true (hc, herdr): terminal() passes through to the adapter", () => {
  const t = backends.terminal(createHerdrBackend({ term: screenTerm("Do you trust the files in this folder?").term }));
  assert.equal(t.screen && t.keys && t.canDismiss, true);
  assert.equal(t.trustDialog("p1"), true);
});

test("0xagent.mjs and watch.mjs never read the screen or send keys for trust, nudge, activity, popups or questions", () => {
  for (const file of ["bin/0xagent.mjs", "lib/watch.mjs"]) {
    const src = readFileSync(join(ROOT, file), "utf8");
    assert.doesNotMatch(src, /unsubmittedInput|trustDialogShown|TRUST_DIALOG|paneShowsActivity|extractQuestion|paneShowsQuestion|matchHousekeeping|\bbk\.(?:submit|keys)\(/, file);
  }
  const oxagent = readFileSync(join(ROOT, "bin/0xagent.mjs"), "utf8");
  assert.doesNotMatch(oxagent, /bk\.(trustDialog|nudge|screenUnused|dismiss)\(/, "core goes through backends.terminal(), which checks caps");
});
