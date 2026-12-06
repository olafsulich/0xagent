// The stale-working wake gap (ai-course job 0003): result written, turn ended, pane still "working" because of a
// leftover background shell. staleWorking says when that working status must not hold the finish wake back.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { staleWorking, wakeKey } from "../lib/wake.mjs";

const dir = mkdtempSync(join(tmpdir(), "stale-working-"));
const result = join(dir, "builder-2.json");
writeFileSync(result, '{"worker":"builder-2","ok":true,"result":"done"}');
const at = Date.now() - 20 * 60 * 1000;
utimesSync(result, at / 1000, at / 1000);

test("working pane with a result unchanged for the settle time is stale", () => {
  assert.equal(staleWorking({ status: "working", resultPath: result }), true);
});
test("a fresh result does not count yet", () => {
  assert.equal(staleWorking({ status: "working", resultPath: result, now: at + 60 * 1000 }), false);
});
test("blocked, idle and unknown are not stale-working", () => {
  for (const status of ["blocked", "idle", "done", "unknown"]) assert.equal(staleWorking({ status, resultPath: result }), false);
});
test("missing or empty result is never stale", () => {
  assert.equal(staleWorking({ status: "working", resultPath: join(dir, "none.json") }), false);
  const empty = join(dir, "empty.json");
  writeFileSync(empty, "");
  utimesSync(empty, at / 1000, at / 1000);
  assert.equal(staleWorking({ status: "working", resultPath: empty }), false);
});
test("a rewritten result gets a new wake key", () => {
  const k1 = wakeKey("builder-2", result);
  writeFileSync(result, '{"worker":"builder-2","ok":true,"result":"round 2 done"}');
  assert.notEqual(wakeKey("builder-2", result), k1);
});
