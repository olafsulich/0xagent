import { execFileSync, spawn, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { enqueue, guardLimits, guardVerdict, liveQueue, memAvailableMb, memPressure, oxagentPaneCount, oxagentPanes, swapTotalMb, DEFAULT_LIMITS } from "../lib/guard.mjs";

const OXAGENT = join(import.meta.dirname, "..", "bin", "0xagent.mjs");

test("guardLimits: defaults, config, env override, off", () => {
  const none = () => undefined;
  assert.deepEqual(guardLimits({}, none), { off: false, minAvailableMb: 1024, perPaneMb: 600, maxPanes: 40, maxMemPsi: 10, waitMs: 480000, pollMs: 15000 });
  const cfg = { minAvailableMb: 2048, perPaneMb: 300, maxPanes: 6, maxMemPsi: 25, wait: "2m", poll: "5s" };
  assert.deepEqual(guardLimits(cfg, none), { off: false, minAvailableMb: 2048, perPaneMb: 300, maxPanes: 6, maxMemPsi: 25, waitMs: 120000, pollMs: 5000 });
  assert.equal(guardLimits(cfg, (k) => (k === "MAX_MEM_PSI" ? "0" : undefined)).maxMemPsi, 0);
  const env = { MIN_MEM_MB: "999999", GUARD_WAIT: "1s" };
  const got = guardLimits(cfg, (k) => env[k]);
  assert.equal(got.minAvailableMb, 999999);
  assert.equal(got.waitMs, 1000);
  assert.equal(guardLimits({ enabled: false }, none).off, true);
  assert.equal(guardLimits({}, (k) => (k === "MEMORY_GUARD" ? "off" : undefined)).off, true);
});

test("guardVerdict: memory and panes; an unknown reading never blocks", () => {
  const limits = { minAvailableMb: 1024, maxPanes: 4 };
  assert.deepEqual(guardVerdict({ availableMb: 2000, panes: 3 }, limits), { ok: true, reasons: [] });
  assert.match(guardVerdict({ availableMb: 500, panes: 3 }, limits).reasons[0], /MemAvailable 500MB - 0MB for one more pane < 1024MB/);
  assert.match(guardVerdict({ availableMb: 2000, panes: 4 }, limits).reasons[0], /4 live panes >= 4/);
  assert.equal(guardVerdict({ availableMb: null, panes: null }, limits).ok, true);
  const psi = { ...limits, maxMemPsi: 10 };
  assert.match(guardVerdict({ availableMb: 2000, panes: 1, psi: 12.5 }, psi).reasons[0], /memory pressure 12\.5% > 10%/);
  assert.equal(guardVerdict({ availableMb: 2000, panes: 1, psi: 9 }, psi).ok, true);
  assert.equal(guardVerdict({ availableMb: 2000, panes: 1, psi: 90 }, { ...psi, maxMemPsi: 0 }).ok, true, "0 turns the pressure check off");
  assert.equal(guardVerdict({ availableMb: 2000, panes: 1, psi: null }, psi).ok, true, "no PSI never blocks");
});

test("swapTotalMb and memPressure read meminfo and PSI; null when missing", () => {
  const dir = mkdtempSync(join(tmpdir(), "0xagent-guard-psi-"));
  writeFileSync(join(dir, "meminfo"), "MemTotal: 8000000 kB\nSwapTotal:       2097152 kB\n");
  mkdirSync(join(dir, "pressure"));
  writeFileSync(join(dir, "pressure", "memory"), "some avg10=3.25 avg60=1.00 avg300=0.10 total=1\nfull avg10=1.00 avg60=0.00 avg300=0.00 total=1\n");
  assert.equal(swapTotalMb(dir), 2048);
  assert.equal(memPressure(dir), 3.25);
  assert.equal(swapTotalMb(join(dir, "nope")), null);
  assert.equal(memPressure(join(dir, "nope")), null);
  rmSync(dir, { recursive: true, force: true });
});

test("memAvailableMb reads meminfo; the queue is oldest first and drops dead waiters", () => {
  const dir = mkdtempSync(join(tmpdir(), "0xagent-guard-"));
  writeFileSync(join(dir, "meminfo"), "MemTotal: 8000000 kB\nMemAvailable:    2097152 kB\n");
  assert.equal(memAvailableMb(dir), 2048);
  assert.equal(memAvailableMb(join(dir, "nope")), null);
  const q = join(dir, "queue");
  const a = enqueue(q, { job: "j", name: "a", pid: 11 });
  enqueue(q, { job: "j", name: "dead", pid: 12 });
  const live = liveQueue(q, (pid) => pid === 11);
  assert.deepEqual(live.map((e) => e.name), ["a"]);
  assert.equal(live[0].file, a);
  assert.equal(liveQueue(q, () => true).length, 1, "the dead waiter's file is gone");
  rmSync(dir, { recursive: true, force: true });
});

// A fake /proc: pid -> { ppid, cmdline, env }.
function fakeProcs(root, procs) {
  for (const [pid, p] of Object.entries(procs)) {
    mkdirSync(join(root, pid), { recursive: true });
    writeFileSync(join(root, pid, "status"), `Name:\tx\nPPid:\t${p.ppid}\n`);
    writeFileSync(join(root, pid, "cmdline"), p.cmdline.split(" ").join("\0"));
    writeFileSync(join(root, pid, "environ"), Object.entries(p.env || {}).map(([k, v]) => `${k}=${v}`).join("\0"));
  }
}

test("oxagentPaneCount counts only OXAGENT_JOB-tagged pane shells, once per pane", () => {
  const dir = mkdtempSync(join(tmpdir(), "0xagent-guard-proc-"));
  fakeProcs(dir, {
    10: { ppid: 1, cmdline: "/home/x/.local/bin/herdr server" },
    11: { ppid: 10, cmdline: "/bin/bash", env: { OXAGENT_JOB: "j1" } },
    12: { ppid: 11, cmdline: "claude --model opus", env: { OXAGENT_JOB: "j1" } },
    13: { ppid: 10, cmdline: "/bin/bash", env: { OXAGENT_JOB: "j2", OXAGENT_WORKER: "w" } },
    17: { ppid: 10, cmdline: "/bin/bash", env: { ORKA_JOB: "old" } },
    14: { ppid: 10, cmdline: "/bin/bash", env: { HOME: "/home/x" } },
    15: { ppid: 14, cmdline: "claude", env: { HOME: "/home/x" } },
    16: { ppid: 1, cmdline: "agent-browser-chrome", env: { OXAGENT_JOB: "j1" } },
  });
  assert.equal(oxagentPaneCount(dir), 2, "two tagged panes; Olaf's own pane, an old ORKA_JOB pane and a detached tagged browser do not count");
  assert.equal(oxagentPaneCount(join(dir, "nope")), null);
  rmSync(dir, { recursive: true, force: true });
});

// 0xagent worker against a herdr stub; memory comes from a fake meminfo (OXAGENT_PROC_ROOT).
function scratch() {
  const base = mkdtempSync(join(tmpdir(), "0xagent-guard-cli-"));
  process.on("exit", () => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, "repo");
  const bin = join(base, "bin");
  const proc = join(base, "proc");
  for (const d of [repo, bin, proc, join(base, "home"), join(base, "run")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(bin, "herdr"), `#!/bin/sh
case "$1 $2" in
  "agent start") echo "$3" >> "${base}/agents"; echo '{"result":{}}';;
  "agent get") if ! grep -qx "$3" "${base}/agents" 2>/dev/null; then echo '{"error":{"message":"not found"}}'; exit 1; fi
    if [ -e "${base}/prompted-$3" ]; then echo '{"result":{"agent":{"agent_status":"working","interactive_ready":true}}}'; else echo '{"result":{"agent":{"agent_status":"idle","interactive_ready":true}}}'; fi;;
  "agent prompt") touch "${base}/prompted-$3"; echo '{"result":{}}';;
  "pane split") echo '{"result":{"pane":{"pane_id":"p-split"}}}';;
  *) echo '{}';;
esac
`);
  writeFileSync(join(bin, "agent-browser"), "#!/bin/sh\necho '{}'\n");
  for (const n of ["herdr", "agent-browser"]) chmodSync(join(bin, n), 0o755);
  execFileSync("git", ["init", "-q"], { cwd: repo });
  const meminfo = (mb) => writeFileSync(join(proc, "meminfo"), `MemAvailable: ${mb * 1024} kB\n`);
  meminfo(4096);
  // One 0xagent pane and one of Olaf's own panes: the guard counts 1.
  fakeProcs(proc, {
    10: { ppid: 1, cmdline: "herdr server" },
    11: { ppid: 10, cmdline: "bash", env: { OXAGENT_JOB: "j" } },
    12: { ppid: 10, cmdline: "bash" },
  });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: join(base, "home"), XDG_RUNTIME_DIR: join(base, "run"), AGENT_BROWSER_SOCKET_DIR: "", OXAGENT_NO_WATCH: "1", OXAGENT_PROMPT_POLL_MS: "50", OXAGENT_PROC_ROOT: proc, OXAGENT_GUARD_POLL: "0.2s" };
  const oxagent = (args, extra = {}) => spawnSync("timeout", ["60", process.execPath, OXAGENT, ...args, "--cwd", repo], { encoding: "utf8", env: { ...env, ...extra } });
  oxagent(["init"]);
  const id = oxagent(["new", "--kind", "pi", "--title", "g", "--goal", "g", "--no-gate"]).stdout.trim();
  const path = join(repo, ".0xagent", "jobs", `${id}.json`);
  const job = JSON.parse(readFileSync(path, "utf8"));
  Object.assign(job, { status: "running", pane: "p-1", agent: "orch", worktree: join(repo, "wt") });
  writeFileSync(path, JSON.stringify(job));
  const decisions = () => readFileSync(join(repo, ".0xagent", "jobs", id, "decisions.tsv"), "utf8");
  return { repo, id, oxagent, env, meminfo, decisions };
}

const TASK = "SCOPE: a ACCEPTANCE: b";

test("a worker start past the memory limit queues, then gives up and logs it", () => {
  const t = scratch();
  const r = t.oxagent(["worker", "--job", t.id, "--name", "w1", "--task", TASK], { OXAGENT_MIN_MEM_MB: "999999", OXAGENT_GUARD_WAIT: "1s" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /memory guard: MemAvailable 4096MB - 600MB for one more pane < 999999MB; builder w1 queued/);
  assert.match(r.stderr, /w1 not started after [0-9]+s/);
  const log = t.decisions();
  assert.match(log, /memory-guard\tqueued builder w1\tMemAvailable 4096MB - 600MB for one more pane < 999999MB\t.*\twaiting/);
  assert.match(log, /memory-guard\tdid not start builder w1 after [0-9]+s\t.*\tnot started/);
  assert.equal(t.oxagent(["worker", "--job", t.id, "--name", "w1", "--task", TASK]).status, 0, "room: starts at once");
});

test("memory pressure over the limit queues a worker start; status shows the pressure", () => {
  const t = scratch();
  const proc = t.env.OXAGENT_PROC_ROOT;
  mkdirSync(join(proc, "pressure"), { recursive: true });
  writeFileSync(join(proc, "pressure", "memory"), "some avg10=42.00 avg60=20.00 avg300=5.00 total=1\n");
  assert.match(t.oxagent(["status", t.id]).stdout, /host: memory 4096MB available \(pressure 42%\), live panes 1/);
  const r = t.oxagent(["worker", "--job", t.id, "--name", "w1", "--task", TASK], { OXAGENT_GUARD_WAIT: "1s" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /memory guard: memory pressure 42% > 10%; builder w1 queued/);
  assert.match(t.decisions(), /memory-guard\tqueued builder w1\tmemory pressure 42% > 10%\t.*pressure 42%\/10%\twaiting/);
  assert.equal(t.oxagent(["worker", "--job", t.id, "--name", "w1", "--task", TASK], { OXAGENT_MAX_MEM_PSI: "0" }).status, 0, "0 turns the check off");
});

test("a queued worker shows in status and starts once memory frees up", async () => {
  const t = scratch();
  t.meminfo(200);
  const child = spawn(process.execPath, [OXAGENT, "worker", "--job", t.id, "--name", "w1", "--task", TASK, "--cwd", t.repo], { env: { ...t.env, OXAGENT_GUARD_WAIT: "30s" } });
  let err = "";
  child.stderr.on("data", (d) => (err += d));
  const exited = new Promise((res) => child.on("exit", res));
  for (let i = 0; i < 100 && !err.includes("queued"); i++) await new Promise((r) => setTimeout(r, 50));
  const status = t.oxagent(["status", t.id]).stdout;
  assert.match(status, /host: memory 200MB available, live panes 1, queue 1 \(guard: min 1024MB, 600MB per pane, max 40 panes\)/);
  assert.match(status, new RegExp(`queued: ${t.id} w1 \\(builder\\) since `));
  assert.match(t.oxagent(["status"]).stdout, /queue 1/);
  t.meminfo(4096);
  assert.equal(await exited, 0, err);
  assert.match(err, /memory guard: room again after [0-9]+s; starting w1/);
  assert.match(t.decisions(), /memory-guard\tstarted builder w1 after [0-9]+s\troom again\t.*\tstarted/);
  assert.match(t.oxagent(["status"]).stdout, /queue 0/);
});

test("defaults: maxPanes 40, perPaneMb 600; perPaneMb from config and env", () => {
  assert.equal(DEFAULT_LIMITS.maxPanes, 40);
  assert.equal(DEFAULT_LIMITS.perPaneMb, 600);
  assert.equal(DEFAULT_LIMITS.minAvailableMb, 1024);
  assert.equal(guardLimits({ perPaneMb: 800 }, () => undefined).perPaneMb, 800);
  assert.equal(guardLimits({ perPaneMb: 800 }, (k) => (k === "PANE_MB" ? "250" : undefined)).perPaneMb, 250);
});

test("guardVerdict: memory is primary; one more pane must not cross the floor; count cap 40", () => {
  const limits = { ...DEFAULT_LIMITS };
  assert.equal(guardVerdict({ availableMb: 11000, panes: 20 }, limits).ok, true, "20 live panes with 11 GB free passes");
  assert.equal(guardVerdict({ availableMb: 1623, panes: 1 }, limits).ok, false, "1623 - 600 < 1024");
  assert.equal(guardVerdict({ availableMb: 1624, panes: 1 }, limits).ok, true);
  const r = guardVerdict({ availableMb: 1500, panes: 1 }, limits).reasons[0];
  assert.match(r, /1500MB/);
  assert.match(r, /600MB/);
  assert.match(r, /1024MB/);
  assert.equal(guardVerdict({ availableMb: 11000, panes: 39 }, limits).ok, true);
  assert.match(guardVerdict({ availableMb: 11000, panes: 40 }, limits).reasons[0], /40 live panes >= 40/);
  assert.equal(guardVerdict({ availableMb: 11000, panes: 400 }, { ...limits, maxPanes: 0 }).ok, true, "maxPanes 0 is off");
  assert.equal(guardVerdict({ availableMb: null, panes: null }, limits).ok, true);
});

test("oxagentPanes reads job and worker; oxagentPaneCount skips done panes", () => {
  const dir = mkdtempSync(join(tmpdir(), "0xagent-guard-panes-"));
  fakeProcs(dir, {
    10: { ppid: 1, cmdline: "herdr server" },
    11: { ppid: 10, cmdline: "bash", env: { OXAGENT_JOB: "j", OXAGENT_WORKER: "w1" } },
    12: { ppid: 10, cmdline: "bash", env: { OXAGENT_JOB: "j", OXAGENT_WORKER: "w2" } },
    13: { ppid: 10, cmdline: "bash", env: { OXAGENT_JOB: "j" } },
    14: { ppid: 10, cmdline: "bash", env: { OXAGENT_JOB: "old", OXAGENT_WORKER: "x" } },
    15: { ppid: 10, cmdline: "bash", env: { HOME: "/h" } },
  });
  const byPid = (a, b) => a.pid - b.pid;
  assert.deepEqual(oxagentPanes(dir).sort(byPid), [
    { pid: 11, job: "j", worker: "w1" },
    { pid: 12, job: "j", worker: "w2" },
    { pid: 13, job: "j", worker: null },
    { pid: 14, job: "old", worker: "x" },
  ]);
  assert.equal(oxagentPanes(join(dir, "nope")), null);
  assert.equal(oxagentPaneCount(dir), 4, "no isDone counts all");
  assert.equal(oxagentPaneCount(dir, { isDone: ({ job, worker }) => job === "j" && worker === "w1" }), 3);
  assert.equal(oxagentPaneCount(join(dir, "nope"), { isDone: () => true }), null);
  rmSync(dir, { recursive: true, force: true });
});
