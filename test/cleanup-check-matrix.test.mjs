import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fakePaneProcess, makeJob, scratch } from "./fixtures/hygiene-fakes.mjs";

// The matrix half of the guard tests, in its own file so the runner runs it beside the others. Fake hc only.
// Property: for each way repo A can find repo B's job, whatever pane role holds the pane, what --check lists as a
// finished-job pane, --dry-run says it would close and plain cleanup closes; a second --check is clean. A running
// job's pane is never listed or closed. Matrix: role x registered x tagged x cwd (x repo A with or without a job).
const killed = (t) => t.hcCalls().filter((c) => c.method === "terminal.kill").map((c) => c.params.terminal);

const ROLES = {
  lead: (pane) => ({ pane }),
  worker: (pane) => ({ workers: [{ name: "w1", pane, role: "builder" }] }),
  verifier: (pane) => ({ workers: [{ name: "v1", pane, role: "verifier" }] }),
};

for (const role of Object.keys(ROLES)) {
  for (const registered of [true, false]) {
    for (const tagged of [true, false]) {
      for (const cwdAt of ["worktree", "repo root"]) {
        // Repo A without a job of its own matters only when nothing else leads to B: the pane listing then has to
        // come from the default backend (verifier-8: the worker pane of an unregistered repo's done job was missed).
        const own = !registered && !tagged ? [true, false] : [true];
        for (const hasOwn of own) {
          for (const status of ["done", "running"]) {
            test(`check, dry-run and cleanup agree on repo B's ${status} job, ${role} pane: registered=${registered} tagged=${tagged} cwd=${cwdAt}, repo A ${hasOwn ? "has a job" : "has no job"}`, () => {
              const reposDir = registered ? mkdtempSync(join(tmpdir(), "0xagent-registry-")) : undefined;
              if (reposDir) process.on("exit", () => rmSync(reposDir, { recursive: true, force: true }));
              const a = scratch({ reposDir });
              const ownA = hasOwn ? makeJob(a, "running") : null;
              const b = scratch({ reposDir });
              const pane = `hp-b-${role}`;
              const jb = makeJob(b, status, ROLES[role](pane));
              const wt = join(b.repo, ".0xagent", "worktrees", jb.id);
              mkdirSync(wt, { recursive: true });
              if (tagged) fakePaneProcess(a.proc, 990, { job: jb.id, worker: role === "lead" ? null : "w1", cwd: wt });
              const cwd = cwdAt === "worktree" ? wt : b.repo;
              a.setTerminals([...(ownA ? [ownA.pane] : []), { pane, cwd }]);
              const check = a.oxagent(["cleanup", "--check"]);
              const dry = a.oxagent(["cleanup", "--dry-run"]);
              if (status === "running") {
                assert.equal(check.status, 0, check.stdout);
                assert.doesNotMatch(check.stdout + dry.stdout, new RegExp(pane));
                a.oxagent(["cleanup"]);
                assert.deepEqual(killed(a), []);
                assert.equal(jb.read().status, "running");
                return;
              }
              assert.equal(check.status, 1, check.stdout + check.stderr);
              assert.match(check.stdout, new RegExp(`panes of finished jobs \\(1\\):\\n {2}${jb.id} \\[done\\] .* pane ${pane}`));
              assert.match(dry.stdout, new RegExp(`would close .* pane ${pane}`));
              assert.deepEqual(killed(a), [], "check and dry-run close nothing");
              const r = a.oxagent(["cleanup"]);
              assert.match(r.stdout, new RegExp(`closed .* pane ${pane}`));
              assert.deepEqual(a.livePanes(), ownA ? [ownA.pane] : []);
              assert.equal(a.oxagent(["cleanup", "--check"]).status, 0, "a second check is clean");
            });
          }
        }
      }
    }
  }
}
