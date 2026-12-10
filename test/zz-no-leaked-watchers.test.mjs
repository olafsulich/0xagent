import assert from "node:assert/strict";
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import test from "node:test";

// Runs last by name (node --test orders files alphabetically). Other test files run in
// parallel processes, so this only asserts about watchers that outlive their own test file:
// a watcher (0xagent.mjs) still alive whose cwd is a /tmp/0xagent-* scratch dir is a leak.
function tmpWatchers() {
  const found = [];
  for (const pid of readdirSync("/proc").filter((d) => /^\d+$/.test(d))) {
    try {
      const args = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
      if (!args.some((a) => /0xagent\.mjs$/.test(a)) || !args.includes("watch")) continue;
      const cwd = readlinkSync(`/proc/${pid}/cwd`);
      const flag = args[args.indexOf("--cwd") + 1] || "";
      if (/^\/tmp\/0xagent-/.test(cwd) || /^\/tmp\/0xagent-/.test(flag)) found.push(`${pid} ${cwd}`);
    } catch {
      // process exited or not ours
    }
  }
  return found;
}

test("no 0xagent watch process with a /tmp/0xagent-* cwd survives the suite", async () => {
  // npm test runs files with --test-concurrency, so slower sibling files can still be running (and legitimately
  // holding a watcher) when this one starts. Give them time to finish; a real leak never goes away, so it still fails.
  const deadline = Date.now() + 120000;
  let leaked = tmpWatchers();
  while (leaked.length && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    leaked = tmpWatchers();
  }
  assert.deepEqual(leaked, []);
});
