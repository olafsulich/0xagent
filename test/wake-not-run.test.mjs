import assert from "node:assert/strict";
import test from "node:test";
import { renderDigest, verifierNotRun } from "../lib/digest.mjs";
import { readResult } from "../lib/wake.mjs";

const lines = (job, files = {}) => renderDigest({ id: "j1", status: "running", goal: "g", ...job }, files).split("\n");

test("digest: a pass with checks NOT run says so, one line per check", () => {
  const out = lines({
    verifier: {
      verdict: "pass",
      rounds: 3,
      notRun: [
        { check: "0xagent verify", reason: "no UI", source: "verifier" },
        { check: "npm run check", reason: "round budget spent", source: "gate" },
      ],
    },
  });
  assert.ok(out.includes("verifier: verdict=pass (2 checks NOT run) rounds=3"), out.join("\n"));
  assert.ok(out.includes("not run: 0xagent verify (no UI)"));
  assert.ok(out.includes("not run: npm run check (round budget spent)"));
});

test("digest: singular, and a clean pass keeps the exact old line", () => {
  assert.ok(lines({ verifier: { verdict: "pass", rounds: 1, notRun: [{ check: "x", reason: "y" }] } }).includes("verifier: verdict=pass (1 check NOT run) rounds=1"));
  const clean = lines({ verifier: { verdict: "pass", rounds: 3 } });
  assert.ok(clean.includes("verifier: verdict=pass rounds=3"));
  assert.ok(!clean.some((l) => l.startsWith("not run:")));
  assert.ok(lines({ verifier: { verdict: "pass", rounds: 3, notRun: [] } }).includes("verifier: verdict=pass rounds=3"));
});

test("digest: falls back to results/verifier.json when job.verifier.notRun is missing", () => {
  const verifier = { verdict: "pass", failures: [], checks: [{ name: "0xagent verify", outcome: "skipped", notes: "no UI" }, { name: "npm test", outcome: "pass" }], notRun: [{ check: "npm run check", reason: "x" }] };
  const out = lines({ verifier: { verdict: "pass", rounds: 2 } }, { verifier });
  assert.ok(out.includes("verifier: verdict=pass (2 checks NOT run) rounds=2"), out.join("\n"));
  assert.ok(out.includes("not run: 0xagent verify (no UI)"));
  assert.ok(out.includes("not run: npm run check (x)"));
  // job.verifier.notRun wins over the file, even when empty.
  assert.ok(lines({ verifier: { verdict: "pass", rounds: 2, notRun: [] } }, { verifier }).includes("verifier: verdict=pass rounds=2"));
});

test("digest: the gate line names skipped gate steps of the latest round", () => {
  const out = lines({ gates: { history: [{ round: 1, verdict: "pass" }, { round: 2, verdict: "pass", skipped: [{ gate: "test", why: "round budget spent" }] }] } });
  const gate = out.find((l) => l.startsWith("gates: "));
  assert.equal(gate, "gates: round 2 pass (skipped: test)");
  const plain = lines({ gates: { history: [{ round: 2, verdict: "pass", skipped: [{ gate: "test", why: "x" }] }, { round: 3, verdict: "pass" }] } }).find((l) => l.startsWith("gates: "));
  assert.equal(plain, "gates: round 3 pass");
});

test("verifierNotRun dedupes by check, skipped checks use notes else 'skipped'", () => {
  assert.deepEqual(verifierNotRun({ checks: [{ name: "a", outcome: "skipped" }, { check: "b", outcome: "skipped", notes: "n" }], notRun: [{ check: "a", reason: "dup" }] }), [
    { check: "a", reason: "skipped" },
    { check: "b", reason: "n" },
  ]);
  assert.deepEqual(verifierNotRun(null), []);
});

test("wake: a verifier pass with skips names the checks NOT run", () => {
  const raw = '{"verdict":"pass","failures":[],"checks":[{"name":"0xagent verify","outcome":"skipped"}],"notRun":[{"check":"npm run check","reason":"x"}]}';
  assert.equal(readResult(raw).state, "verdict pass, 2 checks NOT run: 0xagent verify, npm run check");
  assert.equal(readResult('{"verdict":"pass","failures":[],"notRun":[{"check":"npm run check","reason":"x"}]}').state, "verdict pass, 1 check NOT run: npm run check");
  assert.equal(readResult('{"verdict":"pass","failures":[],"checks":[{"name":"npm test","outcome":"pass"}]}').state, "verdict pass");
});
