import "./testkit.ts";
import { strict as assert } from "node:assert";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { scratchRepo, TASK } from "./testkit.ts";
import { loadConfig, userConfigDir } from "./config.ts";
import { JEV_URL, shadowEvent, shadowQuestion, shadowReport } from "./jev.ts";
import type { Fetch } from "./jev.ts";
import { answerAsk, saveAsk } from "./store.ts";
import type { Ask } from "./store.ts";

function fakeJev(choice: string, confidence: number) {
  const calls: { url: string; headers: Record<string, string>; body: any }[] = [];
  const f: Fetch = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return { ok: true, status: 200, json: async () => ({ model: "jev-1.14.0", answers: { q: { type: "choice", choice, confidence, probabilities: { [choice]: confidence } } } }), text: async () => "" };
  };
  return { f, calls };
}

const ask = (id: string, over: Partial<Ask> = {}): Ask => ({
  id, taskRef: "tasks/0001", question: "Inline the helper or keep it?", options: [{ key: "a", label: "inline" }, { key: "b", label: "keep" }],
  recommended: "a", reason: "smaller", reversible: true, route: "now", routeWhy: "no rule", status: "open", created: "x", ...over,
});

test("jev: no key means no call and no record", async () => {
  const repo = scratchRepo();
  const j = fakeJev("log", 0.9);
  assert.equal(await shadowEvent(repo, loadConfig(repo), { type: "tell", text: "x" }, "now", j.f), null);
  assert.equal(j.calls.length, 0);
});

test("jev: shadow calls send a choice question with the project's context and record what Jev would do", async () => {
  mkdirSync(userConfigDir(), { recursive: true });
  writeFileSync(join(userConfigDir(), "jev.key"), "sk-test\n");
  writeFileSync(join(userConfigDir(), "focus.md"), "This week: the learner path.\n");
  try {
    const repo = scratchRepo({ "tasks/0001-quiz.md": TASK, "VISION.md": "For Polish developers.\n", "docs/adr/0001-hono.md": "# ADR 0001: API on Hono\n\nStatus: Accepted\n" });
    const cfg = loadConfig(repo);
    const sure = fakeJev("reversible", 0.92);
    const q = ask("q1");
    saveAsk(repo, q);
    const r = await shadowQuestion(repo, cfg, q, sure.f);
    assert.equal(r?.would, "reversible");
    const sent = sure.calls[0];
    assert.equal(sent.url, JEV_URL);
    assert.equal(sent.headers.authorization, "Bearer sk-test");
    assert.equal(sent.body.model, "jev-latest");
    assert.equal(sent.body.questions.q.type, "choice");
    assert.deepEqual(Object.keys(sent.body.questions.q.criteria), ["answered", "reversible", "olaf"]);
    assert.match(sent.body.state.focus, /learner path/);
    assert.deepEqual(sent.body.state.acceptedAdrs, ["ADR 0001: API on Hono"]);
    assert.match(sent.body.state.task, /A learner sees a quiz/);

    // below the threshold a question goes to Olaf and an event to the digest, never "now"
    const unsure = fakeJev("now", 0.4);
    assert.equal((await shadowQuestion(repo, cfg, ask("q2"), fakeJev("reversible", 0.5).f))?.would, "olaf");
    assert.equal((await shadowEvent(repo, cfg, { type: "tell", text: "CI flaked once" }, "now", unsure.f))?.would, "digest");
    assert.equal((await shadowEvent(repo, cfg, { type: "tell", text: "PR ready for your merge" }, "log", fakeJev("now", 0.95).f))?.would, "now");

    // a failing API is recorded, never thrown
    const down: Fetch = async () => ({ ok: false, status: 503, json: async () => ({}), text: async () => "unavailable" });
    assert.match((await shadowEvent(repo, cfg, { type: "tell", text: "x" }, "now", down))?.error ?? "", /503/);

    answerAsk(repo, "q1", "b, keep it", "t3"); // Olaf overruled a question Jev would have left to the lead
    const rep = shadowReport(repo);
    assert.match(rep, /Jev would have woken him 1 times the rules did not/);
    assert.match(rep, /against the recommendation 1 times: q1/);
    assert.match(rep, /Errors: 1/);
    assert.equal(readFileSync(join(repo, ".0xagent/jev.jsonl"), "utf8").trim().split("\n").length, 5);
  } finally {
    writeFileSync(join(userConfigDir(), "jev.key"), "");
  }
});
