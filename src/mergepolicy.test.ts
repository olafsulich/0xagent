import { strict as assert } from "node:assert";
import { test } from "node:test";
import { scratchRepo } from "./testkit.ts";
import { DEFAULTS, loadConfig } from "./config.ts";
import type { MergeRuleEntry, ProjectConfig } from "./config.ts";
import { mergeRuleFor } from "./mergepolicy.ts";

// Branch and path names below are fixtures: the engine knows none of them.
const project = (mergeRules?: MergeRuleEntry[], merge: ProjectConfig["merge"] = DEFAULTS.merge): Pick<ProjectConfig, "merge" | "mergeRules"> => ({ merge, mergeRules });
const pr = (tier: "composes" | "extends" | "oneWayDoor", files: string[], base = "trunk") => ({ tier, base, files });

test("merge policy: with no mergeRules the flat merge map decides, as before", () => {
  for (const [tier, rule] of Object.entries(DEFAULTS.merge)) assert.equal(mergeRuleFor(project(), pr(tier as any, ["a.ts"])), rule);
  assert.equal(mergeRuleFor(project(), pr("composes", [])), "auto");
  assert.equal(mergeRuleFor(project([]), pr("oneWayDoor", ["a.ts"])), "human");
  assert.equal(mergeRuleFor(project(undefined, { composes: "auto-after-review", extends: "auto", oneWayDoor: "human" }), pr("extends", ["a.ts"])), "auto");
});

test("merge policy: a rule matches by base branch glob, tier and file paths; no match falls back to the flat map", () => {
  const rules: MergeRuleEntry[] = [
    { branch: "stage", tier: "oneWayDoor", paths: ["docs/**"], rule: "auto-after-review" },
  ];
  assert.equal(mergeRuleFor(project(rules), pr("oneWayDoor", ["docs/a.md"], "stage")), "auto-after-review");
  assert.equal(mergeRuleFor(project(rules), pr("oneWayDoor", ["docs/a.md"], "trunk")), "human"); // other branch
  assert.equal(mergeRuleFor(project(rules), pr("extends", ["docs/a.md"], "stage")), "human"); // other tier (flat extends is human)
  assert.equal(mergeRuleFor(project(rules), pr("oneWayDoor", ["src/a.md"], "stage")), "human"); // other path
  const globbed: MergeRuleEntry[] = [{ branch: "release/*", rule: "human" }];
  assert.equal(mergeRuleFor(project(globbed), pr("composes", ["a.ts"], "release/1.2")), "human");
  assert.equal(mergeRuleFor(project(globbed), pr("composes", ["a.ts"], "release")), "auto");
  assert.equal(mergeRuleFor(project(globbed), pr("composes", ["a.ts"], "feature/x")), "auto");
});

test("merge policy: per file the last matching rule wins; the PR gets the strictest of its files", () => {
  const rules: MergeRuleEntry[] = [
    { tier: "oneWayDoor", paths: ["db/**"], rule: "auto-after-review" }, // the whole area is relaxed ...
    { tier: "oneWayDoor", paths: ["db/locked/**"], rule: "human" }, // ... except one corner, later so it wins
  ];
  assert.equal(mergeRuleFor(project(rules), pr("oneWayDoor", ["db/a.sql"])), "auto-after-review");
  assert.equal(mergeRuleFor(project(rules), pr("oneWayDoor", ["db/locked/b.sql"])), "human");
  assert.equal(mergeRuleFor(project(rules), pr("oneWayDoor", ["db/a.sql", "db/locked/b.sql"])), "human"); // strictest file
  assert.equal(mergeRuleFor(project(rules), pr("oneWayDoor", ["db/a.sql", "other/c.ts"])), "human"); // an unmatched file is the flat human
  // Order matters, not specificity: reversed, the broad rule is last and wins on the locked file too.
  const reversed = [rules[1], rules[0]];
  assert.equal(mergeRuleFor(project(reversed), pr("oneWayDoor", ["db/locked/b.sql"])), "auto-after-review");
  // auto < auto-after-review < human
  const mixed: MergeRuleEntry[] = [{ tier: "composes", paths: ["a/**"], rule: "auto" }, { tier: "composes", paths: ["b/**"], rule: "auto-after-review" }];
  assert.equal(mergeRuleFor(project(mixed, { ...DEFAULTS.merge }), pr("composes", ["a/1", "b/2"])), "auto-after-review");
  assert.equal(mergeRuleFor(project(mixed), pr("composes", ["a/1"])), "auto");
});

test("merge policy: a PR with no files is judged by the rules that name no paths", () => {
  const rules: MergeRuleEntry[] = [{ tier: "extends", paths: ["x/**"], rule: "auto" }, { branch: "stage", tier: "extends", rule: "auto-after-review" }];
  assert.equal(mergeRuleFor(project(rules), pr("extends", [], "stage")), "auto-after-review");
  assert.equal(mergeRuleFor(project(rules), pr("extends", [], "trunk")), "human");
  assert.equal(mergeRuleFor(project([{ paths: ["x/**"], rule: "auto-after-review" }]), pr("extends", [])), "human");
});

test("merge policy: a branch can stay human for everything while another relaxes some one-way-door paths", () => {
  const rules: MergeRuleEntry[] = [
    { branch: "stage", tier: "oneWayDoor", paths: ["content/**", "docs/**"], rule: "auto-after-review" },
    { branch: "prod", rule: "human" },
  ];
  assert.equal(mergeRuleFor(project(rules), pr("oneWayDoor", ["content/a.md", "docs/b.md"], "stage")), "auto-after-review");
  assert.equal(mergeRuleFor(project(rules), pr("oneWayDoor", ["content/a.md", "schema/c.sql"], "stage")), "human");
  assert.equal(mergeRuleFor(project(rules), pr("oneWayDoor", ["content/a.md"], "prod")), "human");
  assert.equal(mergeRuleFor(project(rules), pr("composes", ["a.ts"], "prod")), "human");
});

test("config: mergeRules are validated; oneWayDoor can never be auto, nor can anything under ci-and-review", () => {
  const load = (cfg: object): ReturnType<typeof loadConfig> => loadConfig(scratchRepo({ "0xagent.json": JSON.stringify(cfg) }));
  const ok = load({ mergeRules: [{ branch: "stage", tier: "oneWayDoor", paths: ["docs/**"], rule: "auto-after-review" }, { tier: "composes", paths: ["docs/**"], rule: "auto" }] });
  assert.equal(ok.project.mergeRules?.length, 2);
  assert.equal(load({}).project.mergeRules, undefined);
  assert.throws(() => load({ mergeRules: {} }), /must be a list/);
  assert.throws(() => load({ mergeRules: ["x"] }), /mergeRules\[0\] must be an object/);
  assert.throws(() => load({ mergeRules: [{ rule: "human", colour: "red" }] }), /unknown key "colour"/);
  assert.throws(() => load({ mergeRules: [{ rule: "maybe" }] }), /rule must be auto, auto-after-review or human/);
  assert.throws(() => load({ mergeRules: [{}] }), /rule must be/);
  assert.throws(() => load({ mergeRules: [{ rule: "human", tier: "huge" }] }), /tier must be one of/);
  assert.throws(() => load({ mergeRules: [{ rule: "human", paths: [] }] }), /paths must be a non-empty list/);
  assert.throws(() => load({ mergeRules: [{ rule: "human", paths: [3] }] }), /paths must be a non-empty list/);
  assert.throws(() => load({ mergeRules: [{ rule: "human", branch: "" }] }), /branch must be a glob/);
  assert.throws(() => load({ mergeRules: [{ tier: "oneWayDoor", rule: "auto" }] }), /oneWayDoor cannot be "auto"/);
  assert.throws(() => load({ mergeRules: [{ paths: ["a/**"], rule: "auto" }] }), /oneWayDoor cannot be "auto"/); // no tier: it can apply to oneWayDoor
  assert.throws(() => load({ merge: { oneWayDoor: "auto-after-review" } }), /always "human"/);
  assert.throws(() => load({ verify: "ci-and-review", merge: { composes: "auto-after-review", extends: "auto-after-review" }, mergeRules: [{ tier: "composes", rule: "auto" }] }), /ci-and-review/);
});
