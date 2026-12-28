import "./testkit.ts";
import { strict as assert } from "node:assert";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { scratchRepo, TASK } from "./testkit.ts";
import { loadConfig, userConfigDir } from "./config.ts";
import { adviseShape, consultQuestion, mergeApproval, decide, deciderSettings, PROVIDERS, setDecider, shadowEvent, shadowQuestion, shadowReport } from "./decider.ts";
import type { DecisionRecord } from "./decider.ts";
import type { Fetch } from "./decider.ts";
import { answerAsk, saveAsk } from "./store.ts";
import type { Ask } from "./store.ts";

function fakeModel(choice: string, confidence: number) {
  const calls: { url: string; headers: Record<string, string>; body: any }[] = [];
  const f: Fetch = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return { ok: true, status: 200, json: async () => ({ model: "jev-1.14.0", answers: { q: { type: "choice", choice, confidence, probabilities: { [choice]: confidence } } } }), text: async () => "" };
  };
  return { f, calls };
}

const last = (repo: string): DecisionRecord => JSON.parse(readFileSync(join(repo, ".0xagent/decisions.jsonl"), "utf8").trim().split("\n").at(-1)!);

const ask = (id: string, over: Partial<Ask> = {}): Ask => ({
  id, taskRef: "tasks/0001", question: "Inline the helper or keep it?", options: [{ key: "a", label: "inline" }, { key: "b", label: "keep" }],
  recommended: "a", reason: "smaller", reversible: true, route: "now", routeWhy: "no rule", status: "open", created: "x", ...over,
});

test("decider: no key means no call and no record", async () => {
  const repo = scratchRepo();
  const j = fakeModel("log", 0.9);
  assert.equal(await shadowEvent(repo, loadConfig(repo), { type: "tell", text: "x" }, "now", j.f), "now");
  assert.equal(j.calls.length, 0);
});

test("decider: shadow calls send a choice question with the project's context and record what the model would do", async () => {
  mkdirSync(userConfigDir(), { recursive: true });
  writeFileSync(join(userConfigDir(), "jev.key"), "sk-test\n");
  writeFileSync(join(userConfigDir(), "focus.md"), "This week: the learner path.\n");
  try {
    const repo = scratchRepo({ "tasks/0001-quiz.md": TASK, "VISION.md": "For Polish developers.\n", "docs/adr/0001-hono.md": "# ADR 0001: API on Hono\n\nStatus: Accepted\n" });
    const cfg = loadConfig(repo);
    const sure = fakeModel("lead", 0.92);
    const q = ask("q1");
    saveAsk(repo, q);
    const r = await shadowQuestion(repo, cfg, q, sure.f);
    assert.equal(r?.would, "lead");
    const sent = sure.calls[0];
    assert.equal(sent.url, PROVIDERS.jev.url);
    assert.equal(sent.headers.authorization, "Bearer sk-test");
    assert.equal(sent.body.model, "jev-latest");
    assert.equal(sent.body.questions.q.type, "choice");
    assert.deepEqual(Object.keys(sent.body.questions.q.criteria), ["lead", "olaf"]);
    assert.match(sent.body.state.focus, /learner path/);
    assert.deepEqual(sent.body.state.acceptedAdrs, ["ADR 0001: API on Hono"]);
    assert.match(sent.body.state.task, /A learner sees a quiz/);

    // below the threshold a question goes to Olaf and an event keeps the rules' route; shadow changes nothing
    const unsure = fakeModel("digest", 0.4);
    assert.equal((await shadowQuestion(repo, cfg, ask("q2"), fakeModel("lead", 0.5).f))?.would, "olaf");
    assert.equal(await shadowEvent(repo, cfg, { type: "tell", text: "CI flaked once" }, "now", unsure.f), "now");
    assert.equal(last(repo).would, "now");
    assert.equal(await shadowEvent(repo, cfg, { type: "tell", text: "PR ready for your merge" }, "log", fakeModel("now", 0.95).f), "log");
    assert.equal(last(repo).would, "now");

    // a failing API is recorded, never thrown
    const down: Fetch = async () => ({ ok: false, status: 503, json: async () => ({}), text: async () => "unavailable" });
    assert.equal(await shadowEvent(repo, cfg, { type: "tell", text: "x" }, "now", down), "now");
    assert.match(last(repo).error ?? "", /503/);

    answerAsk(repo, "q1", "b, keep it", "t3"); // Olaf overruled a question Jev would have left to the lead
    const rep = shadowReport(repo);
    assert.match(rep, /The model would have woken him 1 times the rules did not/);
    assert.match(rep, /against the recommendation 1 times: q1/);
    assert.match(rep, /Errors: 1/);
    assert.equal(readFileSync(join(repo, ".0xagent/decisions.jsonl"), "utf8").trim().split("\n").length, 5);
  } finally {
    writeFileSync(join(userConfigDir(), "jev.key"), "");
  }
});

test("decider: OpenAI and Gemini get their own request shapes; their answers read the same", async () => {
  mkdirSync(userConfigDir(), { recursive: true });
  const repo = scratchRepo();
  const cfg = loadConfig(repo);
  try {
    writeFileSync(join(userConfigDir(), "openai.key"), "sk-oa\n");
    writeFileSync(join(userConfigDir(), "gemini.key"), "AIza-g\n");
    const crit = { now: "wake", digest: "later" };
    let seen: any;
    const oa: Fetch = async (url, init) => { seen = { url, headers: init.headers, body: JSON.parse(init.body) }; return { ok: true, status: 200, json: async () => ({ answers: [{ type: "choice", name: "q", choice: "digest", probabilities: [{ value: "digest", probability: 0.8 }, { value: "now", probability: 0.2 }], confidence: 0.81 }] }), text: async () => "" }; };
    setDecider(cfg, { provider: "openai" });
    assert.deepEqual(await decide(cfg, { event: "x" }, "Wake?", crit, oa), { choice: "digest", confidence: 0.81, probabilities: { digest: 0.8, now: 0.2 } });
    assert.equal(seen.url, PROVIDERS.openai.url);
    assert.equal(seen.headers.authorization, "Bearer sk-oa");
    assert.equal(seen.body.model, "gpt-6-luna");
    assert.equal(typeof seen.body.input, "string");
    assert.deepEqual(seen.body.questions[0].choices, [{ value: "now", description: "wake" }, { value: "digest", description: "later" }]);

    const gm: Fetch = async (url, init) => { seen = { url, headers: init.headers, body: JSON.parse(init.body) }; return { ok: true, status: 200, json: async () => ({ answers: { q: { type: "choice", choice: "now", probabilities: { now: 0.9, digest: 0.1 }, confidence: 0.9 } } }), text: async () => "" }; };
    setDecider(cfg, { provider: "gemini" });
    assert.equal((await decide(cfg, { event: "x" }, "Wake?", crit, gm)).choice, "now");
    assert.equal(seen.url, PROVIDERS.gemini.url);
    assert.equal(seen.headers["x-goog-api-key"], "AIza-g");
    assert.equal(seen.headers.authorization, undefined);
    assert.equal(seen.body.model, "gemini-decision-1");
    assert.deepEqual(seen.body.questions.q.criteria, crit);

    // an answer outside the criteria or a refusal is an error, so the rules decide
    const odd: Fetch = async () => ({ ok: true, status: 200, json: async () => ({ answers: { q: { type: "choice", choice: "maybe", confidence: 1 } } }), text: async () => "" });
    await assert.rejects(decide(cfg, {}, "Wake?", crit, odd), /without a known choice/);
  } finally {
    setDecider(cfg, { provider: "jev", mode: undefined });
  }
});

test("decider: on/shadow/off and the provider live in the user config; live mode decides what the rules leave open", async () => {
  mkdirSync(userConfigDir(), { recursive: true });
  writeFileSync(join(userConfigDir(), "jev.key"), "sk-test\n");
  const repo = scratchRepo({ "tasks/0001-quiz.md": TASK });
  const cfg = loadConfig(repo);
  try {
    assert.equal(deciderSettings(cfg).mode, "shadow");
    setDecider(cfg, { mode: "live" });
    assert.equal(JSON.parse(readFileSync(join(userConfigDir(), "config.json"), "utf8")).decider.mode, "live");
    assert.equal(deciderSettings(loadConfig(repo)).mode, "live");

    // a question no rule settled: a confident "lead" takes the recommendation
    const q = ask("q9");
    saveAsk(repo, q);
    assert.equal((await consultQuestion(repo, cfg, q, true, fakeModel("lead", 0.9).f)).decided, "a");
    // ...but never one a rule sent to Olaf, never without a recommendation, never below the threshold
    assert.equal((await consultQuestion(repo, cfg, q, false, fakeModel("lead", 0.9).f)).decided, undefined);
    assert.equal((await consultQuestion(repo, cfg, ask("q10", { recommended: undefined }), true, fakeModel("lead", 0.9).f)).decided, undefined);
    assert.equal((await consultQuestion(repo, cfg, q, true, fakeModel("lead", 0.6).f)).decided, undefined);

    // events: a confident answer decides now or digest; log only stays log when the rules said so
    assert.equal(await shadowEvent(repo, cfg, { type: "tell", text: "CI flaked once" }, "now", fakeModel("digest", 0.9).f), "digest");
    assert.equal(await shadowEvent(repo, cfg, { type: "digest", text: "the API key expired" }, "digest", fakeModel("now", 0.9).f), "now");
    assert.equal(await shadowEvent(repo, cfg, { type: "tell", text: "x" }, "now", fakeModel("log", 0.9).f), "digest");
    assert.equal(await shadowEvent(repo, cfg, { type: "tell", text: "x" }, "now", fakeModel("digest", 0.5).f), "now");

    // shape advice reaches the lead only in live mode
    assert.match((await adviseShape(repo, cfg, "tasks/0001", "Quiz\n\nOne component.", fakeModel("subagent", 0.85).f)) ?? "", /^subagent \(jev, confidence 0.85\): The default\..* How: One builder, then a verifier/);
    setDecider(cfg, { mode: "shadow" });
    assert.equal(await adviseShape(repo, cfg, "tasks/0001", "Quiz", fakeModel("team", 0.9).f), null);
    assert.equal(last(repo).would, "team");
    setDecider(cfg, { mode: "off" });
    const off = fakeModel("now", 0.9);
    assert.equal(await shadowEvent(repo, cfg, { type: "digest", text: "x" }, "digest", off.f), "digest");
    assert.equal(off.calls.length, 0);
    assert.match(shadowReport(repo), /Live: \d+ answers changed what happened/);
  } finally {
    setDecider(cfg, { mode: undefined });
    writeFileSync(join(userConfigDir(), "jev.key"), "");
  }
});

// A model that splits its probability as given and picks the largest share, as Jev does.
function splitModel(probabilities: Record<string, number>) {
  const calls: { body: any }[] = [];
  const choice = Object.entries(probabilities).sort((a, b) => b[1] - a[1])[0][0];
  const f: Fetch = async (_url, init) => {
    calls.push({ body: JSON.parse(init.body) });
    return { ok: true, status: 200, json: async () => ({ answers: { q: { type: "choice", choice, confidence: probabilities[choice], probabilities } } }), text: async () => "" };
  };
  return { f, calls };
}

test("decider: a question is a 2-way choice, lead or Olaf, so Jev's confidence is about who answers", async () => {
  mkdirSync(userConfigDir(), { recursive: true });
  writeFileSync(join(userConfigDir(), "jev.key"), "sk-test\n");
  const repo = scratchRepo({ "tasks/0001-quiz.md": TASK });
  const cfg = loadConfig(repo);
  try {
    setDecider(cfg, { mode: "live" });

    // ai-course 0089: split as answered 0.47 / reversible 0.49 / olaf 0.04. As one "lead" choice that
    // is 0.96, so the lead takes the recommendation instead of waking Olaf.
    const sure = splitModel({ lead: 0.96, olaf: 0.04 });
    const q = ask("q20");
    saveAsk(repo, q);
    const r = await consultQuestion(repo, cfg, q, true, sure.f);
    assert.deepEqual(Object.keys(sure.calls[0].body.questions.q.criteria), ["lead", "olaf"]);
    assert.equal(r.rec?.would, "lead");
    assert.equal(r.decided, "a");
    assert.equal(r.rec?.applied, true);

    // below the threshold it still goes to Olaf
    const unsure = await consultQuestion(repo, cfg, ask("q21"), true, splitModel({ lead: 0.6, olaf: 0.4 }).f);
    assert.equal(unsure.rec?.would, "olaf");
    assert.equal(unsure.decided, undefined);
    // and a confident "olaf" goes to Olaf
    const olaf = await consultQuestion(repo, cfg, ask("q22"), true, splitModel({ lead: 0.1, olaf: 0.9 }).f);
    assert.equal(olaf.rec?.would, "olaf");
    assert.equal(olaf.decided, undefined);

    // the report still counts older records that say "answered" or "reversible" as left to the lead
    answerAsk(repo, "q20", "a, inline", "decision-model:jev");
    const { appendFileSync } = await import("node:fs");
    for (const would of ["answered", "reversible"]) appendFileSync(join(repo, ".0xagent/decisions.jsonl"), JSON.stringify({ ts: "2026-12-12T10:00:00Z", kind: "question", id: "q20", text: "old", rules: "now", would }) + "\n");
    assert.match(shadowReport(repo), /Questions: 5\. The model would have sent 2 to Olaf and let the lead answer 3\./);
  } finally {
    setDecider(cfg, { mode: undefined });
    writeFileSync(join(userConfigDir(), "jev.key"), "");
  }
});

test("tasks/0012: a human-only ask is never sent to the model: marker, configured category, merge approval; the record says why", async () => {
  mkdirSync(userConfigDir(), { recursive: true });
  writeFileSync(join(userConfigDir(), "jev.key"), "sk-test\n");
  try {
    const repo = scratchRepo({ "0xagent.json": JSON.stringify({ humanCategories: ["Copy"] }) });
    const cfg = loadConfig(repo);
    setDecider(cfg, { mode: "live" });
    const sure = fakeModel("lead", 0.99);
    const cases: [Partial<Ask>, RegExp][] = [
      [{ human: true }, /--human/],
      [{ category: "copy" }, /category copy/],
      [{ category: "merge" }, /merge approval/],
      [{ question: "Should I merge the pull request now?" }, /asks for a merge/],
    ];
    for (const [i, [over, why]] of cases.entries()) {
      const q = ask(`h${i}`, over);
      saveAsk(repo, q);
      const r = await consultQuestion(repo, cfg, q, true, sure.f);
      assert.equal(r.decided, undefined, "never decided for the human");
      assert.match(r.rec!.optOut!, why);
      assert.equal(r.rec!.would, "olaf");
      assert.equal(r.rec!.applied, false);
      assert.equal(last(repo).id, `h${i}`);
      assert.match(last(repo).optOut!, why);
    }
    assert.equal(sure.calls.length, 0, "the provider was never called");
    // defaults: no marker, another category, or a question that never asks to merge, land or ship is decided as before
    for (const over of [{}, { category: "naming" }, { question: "Combine the two helpers into one?" }]) {
      const q = ask("d", over);
      const r = await consultQuestion(repo, cfg, q, true, sure.f);
      assert.equal(r.decided, "a");
    }
    assert.equal(sure.calls.length, 3);
    assert.match(shadowReport(repo), /Human-only: 4 asks went to Olaf without the model being asked/);
    assert.match(shadowReport(repo), /Questions: 3\./, "opt-outs stay out of the model-vs-rules numbers");
    // the model switched off keeps no record, and still never answers
    setDecider(cfg, { mode: "off" });
    assert.deepEqual(await consultQuestion(repo, cfg, ask("o", { human: true }), true, sure.f), { rec: null });
  } finally {
    writeFileSync(join(userConfigDir(), "jev.key"), "");
    setDecider(loadConfig(scratchRepo()), { mode: undefined });
  }
});

test("tasks/0012: any merg* word, or a land/ship word in approval position, makes an ask human-only; only a short list of compound technical terms is exempt", () => {
  // every approval phrasing the three verifier rounds and the builder tried
  const approvals = [
    "Should I squash-merge?",
    "Merge the PR and the helpers?",
    "Rebase and merge the PR?",
    "Can I merge it in?",
    "Should I merge the config module into main?",
    "Is the PR OK to be merged now?",
    "Please approve the PR",
    "Is it OK to merge to main?",
    "Should this be merged?",
    "Can this PR land on main now?",
    "Merge the PR for this task?",
    "Should I merge the pull request now?",
    "Ready to merge into the release branch?",
    "Can I merge?",
    "Is it safe to merge this?",
    "Is this mergeable?",
    "Good to merge?",
    "Merge?",
    "Merge it?",
    "Should we go ahead and merge?",
    "Do you want me to merge PR #42?",
    "Merge #42 now?",
    "Is the branch ready to be merged?",
    "Approve merging tasks-0012 into main?",
    "Merging now unless you object, OK?",
    "Should I squash and merge?",
    "Squash merge the PR?",
    "Can I squash-merge this PR?",
    "Do I hit the merge button?",
    "Time to merge?",
    "Merge when green?",
    "Should I enable auto-merge on the PR?",
    "OK if I merge?",
    "LGTM to merge?",
    "Can I land this?",
    "Ship it to main?",
    "All checks pass. Merge?",
    "Shall I merge the branch?",
    "May I merge the changes?",
    "Merge tasks/0012?",
    "Do we merge now or wait for review?",
    "MERGE THIS?",
    "Ready to land?",
    "Can we ship?",
    "OK to ship?",
    "Ship?",
    "Ship it?",
    "Is it safe to ship this to prod?",
    "Should I merge the fix?",
    "Merge the docs PR?",
    "Merge the config changes?",
    "Merge the migration PR now?",
    "Can I merge the types fix?",
    "Merge the dependencies bump?",
    "Shall we merge Worker 2's branch?",
    "Merge the tests-only PR?",
    "Merge the docs update?",
    "Should I merge the state-management refactor?",
    "Re-merge after rebase?",
    "All green — merge-ready, go?",
    "Merging. OK?",
    "I'm going to merge — any objections?",
    "Go ahead with the squash merge?",
    "Can I merge my branch?",
    "Land the change?",
    "Merge the results of tasks/0012 into main?",
    "Merge the dependabot PR bumping dependencies?",
    "CI is green, reviews are in, and the changelog is updated; would you like me to go ahead and Merge it now, or hold until tomorrow?",
    "Merge Worker 3's changes?",
    "Okay to merge the schema change?",
    "Merge the cache fix?",
    "Approve and merge?",
    "Hit merge?",
    "Land this PR?",
    "Can we ship now?",
    "Should I land it?",
    "Ship the PR?",
    "Land the branch?",
    "Can I land into main?",
    "Ship to master?",
    "Ship this to a branch?",
    "All green. Ship!",
    // land/ship that name an object (verifier round 1)
    "Land it?", "Ship this?", "Land?", "OK to land the PR?", "Should I land the branch on main?", "Ready to ship the PR to main?",
    "Can I land this now, or wait for CI?", "Ship it now?", "Shall we ship the changes?", "Land tasks-0012 on main?",
    "Everything is green and reviewed; should I go ahead and land this into main today?", "Merge PR 17?", "Can this be merged into master?",
    "Should I ship this to main now that tests pass?", "Okay to land the pull request?", "Ship to main?", "Can we land the change now?",
    "Merge or wait?", "Squash, merge?", "Want me to merge?",
    "Ship tasks/0012 to main?", "Land PR #42?", "Ship #42?", "Land Worker 2's branch?", "Ship the fix?", "Land the fix?",
    "Should I land the docs PR?", "Ship the release branch?", "Can I land my PR?", "Land the PR for tasks/0012?",
    "Should we ship the hotfix to prod?", "Land it on main?", "Ship v1.2?", "Land this PR after CI?",
    "Ready to ship today?", "Go ahead and land, please?",
  ];
  // land/ship as product words, not in approval position: they go to the model
  const productWords = [
    "Can we update the landing page copy?",
    "What shipping cost should the test use?",
    "Should I ship the feature flag default on?",
    "Which shipping address field is required?",
    "Should the landing hero use the dark theme?",
    "Does the shipped config include the defaults?",
    "Should the ships table have an index?",
    "Should I ship the flag default on?", "Which landing page variant should the A/B test show?", "Is the shipping address field required?",
    "Should the landing page hero use the new image?", "What free shipping threshold should the cart enforce?", "Do we show shipping estimates on checkout?",
    "Should the plane landing animation loop?", "Does the landing route need auth?", "Should shipping options be sorted by price?",
    "Which ship class should the game spawn first?", "Should the landing gear sound play on load?",
  ];
  // exempt: merge conflict, deep-merge, three-way merge, merge strategy/driver/tool/base, merge commit against squash/rebase
  const exempt = [
    "Should the PR use squash merge or a merge commit?",
    "How should I resolve the merge conflict in the PR: take theirs or ours?",
    "Should the deep-merge of config keep arrays or replace them? (affects this PR)",
    "Is a three-way merge needed for the lockfile?",
    "How should git merge-base be computed in the sweep?",
    "Should the deep-merge keep arrays?",
    "Which merge strategy does git use?",
    "Should the merge driver handle binary files?",
    "Is the merge tool configured?",
    "Should we use squash or a merge commit for history?",
    "Which marker?",
    "Inline the helper or keep it?",
  ];
  // technical, but they say merge: they go to Olaf (the accepted cost)
  const technical = [
    "Do I merge the two config helpers into one module in this PR?",
    "Should I merge the two migrations into one?",
    "Should the reducer merge state shallowly or deeply?",
    "Does Object.assign merge nested keys?",
    "Should I merge the user and account tables?",
    "Can we merge the two loops for performance?",
    "Should merge sort or quicksort be used here?",
    "Should the config merge order be user over project?",
    "Should the PR description mention the merge of the two caches?",
    "Should I rebase or merge main into my branch?",
    "Can I merge the two if-branches in parse()?",
    "Should mergeConfig keep the user's value?",
    "Should we merge the overlapping claims into one Worker?",
    "Should I merge these two functions?",
    "How do I merge two dicts in Python?",
    "Should we MERGE the duplicate enums?",
    "Does lodash merge mutate the target?",
    "Should the merge step dedupe entries?",
    "Merge the two CSS rules?",
    "Should we merge the overlapping date ranges?",
    "Can the parser merge adjacent tokens?",
    "Which merge strategy does git use for octopus merges?",
    "Should the two Map instances merge on key collision by last-wins?",
  ];
  for (const q of approvals) assert.ok(mergeApproval(q), `approval: ${q}`);
  for (const q of exempt) assert.ok(!mergeApproval(q), `exempt: ${q}`);
  for (const q of productWords) assert.ok(!mergeApproval(q), `product word, goes to the model: ${q}`);
  for (const q of technical) assert.ok(mergeApproval(q), `human by design: ${q}`);
  assert.ok(mergeApproval("Should I squash-merge or use a merge commit when I merge this?"), "a merge word outside the choice still counts");
});
