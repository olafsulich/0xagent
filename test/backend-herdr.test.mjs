import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import * as backends from "../lib/backend/index.mjs";
import { createHerdrBackend, startArgv } from "../lib/backend/herdr.mjs";

const ROOT = join(import.meta.dirname, "..");

// A term layer that records every call and answers ok.
function recorder(name, { reachable = true } = {}) {
  const calls = [];
  return {
    calls,
    term: {
      backend: () => name,
      hcReachable: () => reachable,
      hcUnreachable: () => "herdr-core is not running (no socket). ORKA_BACKEND=herdr orka run <id>.",
      call(args, opts) {
        calls.push({ args, timeoutMs: opts.timeoutMs, env: opts.env });
        return { code: 0, text: "{}", json: { result: {} } };
      },
    },
  };
}

// method call -> [argv, timeoutMs] the term layer must get.
const CASES = [
  [(b) => b.openGroup({ cwd: "/w", label: "orka x", env: ["PATH=/p", "ORKA_JOB=j"] }), ["workspace", "create", "--cwd", "/w", "--label", "orka x", "--no-focus", "--env", "PATH=/p", "--env", "ORKA_JOB=j"], 30000],
  [(b) => b.split({ pane: "p1", direction: "right", cwd: "/w", env: ["PATH=/p", "A=1"] }), ["pane", "split", "--pane", "p1", "--direction", "right", "--cwd", "/w", "--no-focus", "--env", "PATH=/p", "--env", "A=1"], 30000],
  [(b) => b.split({ pane: "p1", direction: "down", cwd: "/w", env: [] }), ["pane", "split", "--pane", "p1", "--direction", "down", "--cwd", "/w", "--no-focus"], 30000],
  [(b) => b.start({ name: "jx", kind: "claude", pane: "p2", extra: ["--model", "sonnet", "--session-id", "s1"] }, { timeoutMs: 90000 }), ["agent", "start", "jx", "--kind", "claude", "--pane", "p2", "--timeout", "60000", "--", "--model", "sonnet", "--session-id", "s1"], 90000],
  [(b) => b.start({ name: "jx", kind: "pi", pane: "p2" }), ["agent", "start", "jx", "--kind", "pi", "--pane", "p2", "--timeout", "60000"], 30000],
  [(b) => b.prompt("jx", "hello"), ["agent", "prompt", "jx", "hello"], 60000],
  [(b) => b.submit("jx"), ["agent", "send-keys", "jx", "Enter"], 30000],
  [(b) => b.interrupt("jx"), ["agent", "send-keys", "jx", "ctrl+c"], 30000],
  [(b) => b.keys("jx", ["Down", "Enter"]), ["agent", "send-keys", "jx", "Down", "Enter"], 30000],
  [(b) => b.status("jx"), ["agent", "get", "jx"], 30000],
  [(b) => b.wait("jx", { until: ["done", "blocked"], timeoutMs: 1000 }), ["agent", "wait", "jx", "--timeout", "1000", "--until", "done", "--until", "blocked"], 16000],
  [(b) => b.tail("p2"), ["pane", "read", "p2", "--source", "recent"], 30000],
  [(b) => b.tail("p2", { timeoutMs: 10000 }), ["pane", "read", "p2", "--source", "recent"], 10000],
  [(b) => b.question("p2"), ["pane", "read", "p2", "--source", "recent", "--lines", "80", "--format", "ansi"], 30000],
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
    for (const [run, argv, timeoutMs] of CASES) {
      const r = recorder(name);
      const env = { PATH: "/orka/bin" };
      const got = run(createHerdrBackend({ term: r.term, env: () => env }));
      assert.deepEqual(got, { code: 0, text: "{}", json: { result: {} } }, "returns term.call's raw result");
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

test("no herdr argv or term.call outside lib/backend/ in orka.mjs and watch.mjs", () => {
  for (const file of ["bin/orka.mjs", "lib/watch.mjs"]) {
    const src = readFileSync(join(ROOT, file), "utf8");
    assert.doesNotMatch(src, /term\.call/, file);
    assert.doesNotMatch(src, /\[\s*"(pane|agent|workspace)",\s*"/, file);
  }
});
