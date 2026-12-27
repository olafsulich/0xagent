import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { git, scratchRepo } from "./testkit.ts";
import { coveredBy } from "./coverage.ts";

// An origin with a trunk, and a clone with a reviewed feature commit S on top of it.
function setup() {
  const origin = scratchRepo({ "a.txt": "one\ntwo\nthree\n", "b.txt": "b\n" });
  const work = mkdtempSync(join(tmpdir(), "0xa-clone-"));
  execFileSync("git", ["clone", "--quiet", origin, work], { stdio: "ignore" });
  git(work, "config", "user.email", "t@example.com");
  git(work, "config", "user.name", "t");
  git(work, "config", "commit.gpgsign", "false");
  git(work, "checkout", "--quiet", "-b", "feature");
  writeFileSync(join(work, "a.txt"), "ONE\ntwo\nthree\n");
  git(work, "commit", "-qam", "feature");
  const S = git(work, "rev-parse", "HEAD");
  const onTrunk = (file: string, text: string): void => { writeFileSync(join(origin, file), text); git(origin, "commit", "-qam", `trunk ${file}`); };
  const mergeIn = (): string => { git(work, "fetch", "--quiet", "origin", "main"); git(work, "merge", "--quiet", "--no-edit", "FETCH_HEAD"); return git(work, "rev-parse", "HEAD"); };
  return { origin, work, S, onTrunk, mergeIn };
}

test("coverage: a PASS covers the head when it is the reviewed commit plus a clean merge-in of the target, nothing else", () => {
  const { work, S, onTrunk, mergeIn } = setup();
  assert.equal(coveredBy(work, S, S, "main").covered, true); // the review is at this head
  onTrunk("b.txt", "b changed on trunk\n");
  const H = mergeIn();
  const c = coveredBy(work, S, H, "main");
  assert.equal(c.covered, true, c.why);
  assert.match(c.why, /merged in, nothing else/);
});

test("coverage: the target is fetched afresh, so a merge-in of a stale local branch is not covered once the target moved", () => {
  const { work, S, onTrunk, mergeIn } = setup();
  onTrunk("b.txt", "b2\n");
  const H = mergeIn();
  assert.equal(coveredBy(work, S, H, "main").covered, true);
  onTrunk("b.txt", "b3\n"); // the target moved on after the merge-in; the local `origin/main` is stale
  const c = coveredBy(work, S, H, "main");
  assert.equal(c.covered, false);
  assert.match(c.why, /differs from an automatic merge/);
});

test("coverage: an extra change in the merge-in, or a hand-resolved conflict, is not covered", () => {
  const edited = setup();
  edited.onTrunk("b.txt", "b2\n");
  edited.mergeIn();
  writeFileSync(join(edited.work, "c.txt"), "sneaked in\n"); // extra code in the head
  git(edited.work, "add", "c.txt");
  git(edited.work, "commit", "-qm", "extra");
  assert.equal(coveredBy(edited.work, edited.S, git(edited.work, "rev-parse", "HEAD"), "main").covered, false);

  const amended = setup();
  amended.onTrunk("b.txt", "b2\n");
  amended.mergeIn();
  writeFileSync(join(amended.work, "b.txt"), "hand edited the merge\n");
  git(amended.work, "commit", "-qa", "--amend", "--no-edit");
  assert.equal(coveredBy(amended.work, amended.S, git(amended.work, "rev-parse", "HEAD"), "main").covered, false);

  const conflict = setup();
  conflict.onTrunk("a.txt", "uno\ntwo\nthree\n"); // the same line the feature changed
  git(conflict.work, "fetch", "--quiet", "origin", "main");
  assert.throws(() => git(conflict.work, "merge", "--no-edit", "FETCH_HEAD"));
  writeFileSync(join(conflict.work, "a.txt"), "resolved\ntwo\nthree\n");
  git(conflict.work, "commit", "-qam", "resolve by hand");
  const c = coveredBy(conflict.work, conflict.S, git(conflict.work, "rev-parse", "HEAD"), "main");
  assert.equal(c.covered, false);
  assert.match(c.why, /conflicts/);
});

test("coverage: a head that does not descend from the reviewed commit, or a target that cannot be fetched, is not covered", () => {
  const { work, S, onTrunk, mergeIn } = setup();
  onTrunk("b.txt", "b2\n");
  const H = mergeIn();
  git(work, "checkout", "--quiet", "-b", "other", "main");
  writeFileSync(join(work, "x.txt"), "x\n");
  git(work, "add", "x.txt");
  git(work, "commit", "-qm", "unrelated");
  const O = git(work, "rev-parse", "HEAD");
  assert.match(coveredBy(work, S, O, "main").why, /not an ancestor/);
  assert.match(coveredBy(work, S, H, "no-such-branch").why, /could not fetch/);
});
