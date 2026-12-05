import assert from "node:assert/strict";
import test from "node:test";
import { SCRIPT_CHANGED, keeps, ratchet } from "../lib/checks-ratchet.mjs";

const file = (...steps) => JSON.stringify({ steps });
const OPEN = ["open", "http://127.0.0.1:29980/"];
const H1 = { visible: "h1" };
const READY = { text: "h1", includes: "Ready now" };
const BASE = file(OPEN, H1, READY);

test("an added step is fine, anywhere", () => {
  assert.deepEqual(ratchet(BASE, file(OPEN, H1, READY, { visible: "#new" })), { ok: true });
  assert.deepEqual(ratchet(BASE, file(OPEN, { visible: "nav" }, H1, READY)), { ok: true });
  assert.deepEqual(ratchet(BASE, BASE), { ok: true });
});

test("a dropped step blocks and the problem names the step", () => {
  const got = ratchet(BASE, file(OPEN, READY, { visible: "#other" }));
  assert.equal(got.ok, false);
  assert.ok(got.problems.some((p) => /step 2 dropped or loosened: \{"visible":"h1"\}/.test(p)), got.problems.join("\n"));
});

test("fewer steps blocks, naming the counts", () => {
  const got = ratchet(BASE, file(OPEN, H1));
  assert.equal(got.ok, false);
  assert.ok(got.problems.includes("fewer steps: 3 before, 2 after"), got.problems.join("\n"));
  assert.ok(got.problems.some((p) => /step 3 /.test(p)));
});

test("a reordered step blocks (order is part of the check)", () => {
  assert.equal(ratchet(BASE, file(H1, OPEN, READY)).ok, false);
});

test("includes shortened ('Ready now' -> 'Ready') blocks", () => {
  const got = ratchet(BASE, file(OPEN, H1, { text: "h1", includes: "Ready" }));
  assert.equal(got.ok, false);
  assert.match(got.problems.join("\n"), /step 3 dropped or loosened: \{"text":"h1","includes":"Ready now"\}/);
});

test("includes lengthened is tighter and kept", () => {
  assert.deepEqual(ratchet(BASE, file(OPEN, H1, { text: "h1", includes: "Ready now, 3 items" })), { ok: true });
  assert.deepEqual(ratchet(file({ titleIncludes: "Dash" }), file({ titleIncludes: "Dashboard" })), { ok: true });
});

test("a changed selector, a changed number or an extra/missing key is not tighter", () => {
  assert.equal(keeps({ text: "h1", includes: "x" }, { text: "body", includes: "x" }), false);
  assert.equal(keeps({ count: "li", equals: 3 }, { count: "li", equals: 2 }), false);
  assert.equal(keeps({ text: "h1", includes: "x" }, { text: "h1" }), false);
  assert.equal(keeps({ visible: "h1" }, { visible: "h1", note: "x" }), false);
  assert.equal(keeps(["open", "http://a/"], ["open", "http://a/x"]), false);
});

test("the file deleted, emptied or made unparseable blocks", () => {
  assert.deepEqual(ratchet(BASE, null), { ok: false, problems: ["checks file deleted"] });
  assert.deepEqual(ratchet(BASE, "  \n"), { ok: false, problems: ["checks file emptied"] });
  assert.equal(ratchet(BASE, "{not json").ok, false);
  assert.equal(ratchet(BASE, JSON.stringify({ note: "no steps" })).ok, false);
});

test("before absent: the verifier may author the file", () => {
  assert.deepEqual(ratchet(null, BASE), { ok: true });
  assert.deepEqual(ratchet(undefined, null), { ok: true });
});

test("a bare steps array works like { steps }", () => {
  assert.deepEqual(ratchet(JSON.stringify([OPEN, H1]), file(OPEN, H1, READY)), { ok: true });
  assert.equal(ratchet(JSON.stringify([OPEN, H1]), JSON.stringify([OPEN])).ok, false);
});

const SCRIPT = "#!/bin/sh\nset -e\nagent-browser open http://127.0.0.1:29980/\n\nagent-browser wait --text Ready\n";

const blocked = { ok: false, problems: [SCRIPT_CHANGED] };

test("script checks file: a removed line blocks", () => {
  assert.deepEqual(ratchet(SCRIPT, "#!/bin/sh\nset -e\nagent-browser open http://127.0.0.1:29980/\n", { format: "script" }), blocked);
});

test("script checks file: an added line blocks too (no line rule is sound for a script)", () => {
  assert.deepEqual(ratchet(SCRIPT, `${SCRIPT}agent-browser wait --text Done\n`, { format: "script" }), blocked);
  assert.deepEqual(ratchet(SCRIPT, `${SCRIPT}echo extra\n`), blocked, "detected as a script without a format");
});

test("script checks file: a prepended or inserted 'exit 0' blocks", () => {
  assert.deepEqual(ratchet("false\n", "exit 0\nfalse\n", { format: "script" }), blocked);
  assert.deepEqual(ratchet(SCRIPT, SCRIPT.replace("set -e\n", "set -e\nexit 0\n"), { format: "script" }), blocked);
});

test("script checks file: unchanged is ok, authoring a new one is ok", () => {
  assert.deepEqual(ratchet(SCRIPT, SCRIPT, { format: "script" }), { ok: true });
  assert.deepEqual(ratchet(null, SCRIPT, { format: "script" }), { ok: true });
  assert.deepEqual(ratchet(SCRIPT, null, { format: "script" }), { ok: false, problems: ["checks file deleted"] });
});
