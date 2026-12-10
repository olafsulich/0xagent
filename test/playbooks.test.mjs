import { execFileSync, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync as rmScratch } from "node:fs";
import test from "node:test";

const OXAGENT = join(import.meta.dirname, "..", "bin", "0xagent.mjs");

// herdr and claude are stubs on PATH. herdr logs its arguments and reports a working agent.
function scratch() {
  const base = mkdtempSync(join(tmpdir(), "0xagent-playbooks-"));
  process.on("exit", () => rmScratch(base, { recursive: true, force: true }));
  const repo = join(base, "repo");
  const bin = join(base, "bin");
  for (const d of [repo, bin, join(base, "home"), join(base, "run")]) mkdirSync(d, { recursive: true });
  const log = join(base, "calls.log");
  writeFileSync(log, "");
  writeFileSync(
    join(bin, "herdr"),
    `#!/bin/sh
echo "herdr $*" >> "${log}"
case "$1 $2" in
  "workspace create") rm -f "${base}/prompted" "${base}"/seen-*; echo '{"result":{"root_pane":{"pane_id":"p-root"}}}';;
  "pane split") echo '{"result":{"pane":{"pane_id":"p-split"}}}';;
  "agent list") echo '{"result":{"agents":[]}}';;
  "agent get")
    if [ ! -e "${base}/prompted" ]; then
      # The first get is the free-name check (not found); once the agent exists it is idle and ready.
      if [ ! -e "${base}/seen-$3" ]; then touch "${base}/seen-$3"; echo '{"error":{"code":"agent_not_found","message":"no"}}'; exit 1; fi
      echo '{"result":{"agent":{"agent_status":"idle","interactive_ready":true,"pane_id":"p-split"}}}'; exit 0
    fi
    echo '{"result":{"agent":{"agent_status":"working","pane_id":"p-split"}}}';;
  "agent prompt") touch "${base}/prompted"; echo '{"result":{}}';;
  *) echo '{"result":{}}';;
esac
`,
  );
  writeFileSync(
    join(bin, "claude"),
    `#!/bin/sh
echo "Options:"
echo "  --model <model>   Model alias (e.g. 'sonnet' or 'opus') or full name."
echo "  -h, --help        help"
`,
  );
  writeFileSync(join(bin, "agent-browser"), "#!/bin/sh\necho '{}'\n");
  for (const n of ["herdr", "claude", "agent-browser"]) chmodSync(join(bin, n), 0o755);
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: repo });
  const env = { PATH: `${bin}:${process.env.PATH}`, HOME: join(base, "home"), XDG_RUNTIME_DIR: join(base, "run"), AGENT_BROWSER_SOCKET_DIR: "", OXAGENT_BACKEND: "herdr", OXAGENT_NO_WATCH: "1", OXAGENT_MEMORY_GUARD: "off" };
  const oxagent = (args) => spawnSync(process.execPath, [OXAGENT, ...args, "--cwd", repo], { encoding: "utf8", env: { ...process.env, ...env } });
  oxagent(["init"]);
  const config = (patch) => {
    const path = join(repo, ".0xagent", "config.json");
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), ...patch }));
  };
  const jobFile = (id) => join(repo, ".0xagent", "jobs", `${id}.json`);
  const read = (id) => JSON.parse(readFileSync(jobFile(id), "utf8"));
  const mk = (...extra) => oxagent(["new", "--kind", "claude", "--title", "rf", "--goal", "g", "--no-gate", ...extra]);
  return { repo, log, oxagent, config, read, jobFile, mk, calls: () => readFileSync(log, "utf8") };
}

function running(t, id) {
  const job = t.read(id);
  Object.assign(job, { status: "running", signoff: { round: 1, at: "2026-10-23T00:00:00Z" }, pane: "p-1", agent: "orch", worktree: join(t.repo, "wt") });
  writeFileSync(t.jobFile(id), JSON.stringify(job));
}



// The prompt text a run call sent to herdr, ids masked so two jobs compare.
function promptOf(t, id) {
  const log = t.calls();
  return log.slice(log.indexOf("herdr agent prompt")).replaceAll(OXAGENT, "BIN").replaceAll(t.repo, "REPO").replaceAll(id, "JOB").replace(/\bj\d+rf\b/g, "AGENT").replace(/\b[0-9a-f]{40}\b/g, "SHA").replace(/0xagent-[0-9a-f]{8}-/g, "0xagent-BROWSER-").replace(/\b[2-6]\d{4}\b/g, "PORT");
}

function orchestratorLog(...flags) {
  const t = scratch();
  const id = t.mk(...flags).stdout.trim();
  const r = t.oxagent(["run", id]);
  assert.equal(r.status, 0, r.stderr);
  return { t, id, prompt: promptOf(t, id) };
}

const lines = (name) => orchestratorLog(...(name ? ["--playbook", name] : [])).prompt.split("\n");

// Lines of the playbook prompt that are not in the feature prompt, and the other way round, as multisets.
function diffLines(name) {
  const plain = lines();
  const other = lines(name);
  const minus = (a, b) => {
    const rest = [...b];
    return a.filter((l) => {
      const i = rest.indexOf(l);
      if (i < 0) return true;
      rest.splice(i, 1);
      return false;
    });
  };
  return { added: minus(other, plain), removed: minus(plain, other) };
}

const added = (name) => {
  const { added: extra, removed } = diffLines(name);
  assert.deepEqual(removed, [], `${name} prompt dropped or changed a feature line`);
  return extra;
};

test("all four playbooks are accepted and stored; default is feature", () => {
  for (const name of ["feature", "bug-fix", "investigation", "hillclimb"]) {
    const t = scratch();
    const id = t.mk("--playbook", name).stdout.trim();
    assert.equal(t.read(id).playbook, name);
  }
  const t = scratch();
  assert.equal(t.read(t.mk().stdout.trim()).playbook, "feature");
});

test("an invalid --playbook lists all four valid values, in new and run", () => {
  const t = scratch();
  const bad = t.mk("--playbook", "nope");
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /--playbook must be one of: feature, bug-fix, investigation, hillclimb/);
  const id = t.mk().stdout.trim();
  const run = t.oxagent(["run", id, "--playbook", "nope"]);
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /feature, bug-fix, investigation, hillclimb/);
});

test("--playbook feature matches the default prompt byte for byte", () => {
  assert.equal(orchestratorLog("--playbook", "feature").prompt, orchestratorLog().prompt);
  assert.deepEqual(added("feature"), []);
});

test("each non-default playbook adds only its own block to the feature prompt", () => {
  const bug = added("bug-fix");
  assert.equal(bug.length, 2);
  assert.match(bug.join("\n"), /Playbook bug-fix \(repro first\)/);
  const hill = added("hillclimb");
  assert.equal(hill.length, 2);
  assert.match(hill.join("\n"), /Playbook hillclimb/);
  assert.match(hill.join("\n"), /metric/);
  assert.match(hill.join("\n"), /baseline/);
  assert.match(hill.join("\n"), /only when the metric improves/);
  for (const block of [bug, hill]) assert.doesNotMatch(block.join("\n"), /Playbook feature/);
});

test("playbook blocks do not leak into other playbooks", () => {
  assert.doesNotMatch(added("hillclimb").join("\n"), /repro|citation/);
  assert.doesNotMatch(diffLines("investigation").added.join("\n"), /repro|baseline/);
  assert.doesNotMatch(added("bug-fix").join("\n"), /baseline|citation/);
});

test("the investigation prompt has no verifier flow: no verifier worker, no rounds, no verdict", () => {
  const prompt = lines("investigation").join("\n");
  assert.match(prompt, /Playbook investigation/);
  assert.match(prompt, /RESEARCH REPORT FORMAT/);
  assert.match(prompt, /check the research summaries yourself/);
  assert.match(prompt, /re-run each cited command/);
  assert.match(prompt, /0xagent done /);
  assert.doesNotMatch(prompt, /--role verifier/);
  assert.doesNotMatch(prompt, /verifier|verdict|verifier round|round ceiling|stall/i);
  assert.doesNotMatch(prompt, /start ONE verifier|0xagent strategy/);
});

test("a non-feature prompt differs from the feature prompt only in its playbook section", () => {
  const plain = lines();
  const verifyStart = plain.findIndex((l) => l.startsWith("When every builder has reported"));
  const stop = plain.findIndex((l) => l.startsWith("Then stop working."));
  for (const name of ["bug-fix", "hillclimb"]) assert.deepEqual(diffLines(name).removed, [], name);
  // investigation swaps only the verifier-and-finish section: every removed line sits between the
  // worker setup and "Then stop working", and the lines around it are unchanged
  const inv = lines("investigation");
  const head = plain.findIndex((l) => l.startsWith("Worker names must match"));
  assert.deepEqual(inv.slice(0, 1), plain.slice(0, 1));
  assert.deepEqual(inv.slice(-(plain.length - stop)), plain.slice(stop));
  const removed = diffLines("investigation").removed;
  assert.ok(removed.length > 0);
  for (const l of removed) {
    const at = plain.indexOf(l);
    assert.ok(at > head - 1 || /^Start each worker|^Write every|^When 0xagent.features/.test(l) === false, `unexpected removal: ${l}`);
    assert.ok(at >= head && at < stop, `removed line outside the verifier/finish section: ${l}`);
  }
  assert.ok(verifyStart > head && verifyStart < stop);
});

test("0xagent done on an investigation job with no verifier round marks it done", () => {
  const t = scratch();
  const id = t.mk("--playbook", "investigation").stdout.trim();
  running(t, id);
  const r = t.oxagent(["done", id, "--dry-run"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /running -> done/);
});

test("a real 0xagent done on an investigation job with no verifier.json marks it done, not failed", () => {
  const t = scratch();
  const id = t.mk("--playbook", "investigation").stdout.trim();
  running(t, id);
  const r = t.oxagent(["done", id]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^done /);
  const job = t.read(id);
  assert.equal(job.status, "done");
  assert.ok(!job.verifier || job.verifier.verdict == null);
});

test("a feature job with a failing verifier.json still ends failed", () => {
  const t = scratch();
  const id = t.mk().stdout.trim();
  running(t, id);
  const job = t.read(id);
  job.verifier = { rounds: 1, verdict: null, history: [] };
  writeFileSync(t.jobFile(id), JSON.stringify(job));
  const dir = join(t.repo, ".0xagent", "jobs", id, "results");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "verifier.json"), JSON.stringify({ name: "verifier", role: "verifier", round: 1, verdict: "fail", checks: [], failures: [{ check: "x", evidence: "boom" }], summary: "no" }));
  const r = t.oxagent(["done", id]);
  assert.match(r.stdout, /^failed /);
  assert.equal(t.read(id).status, "failed");
});

test("status and the finish payload show the playbook", () => {
  for (const name of ["feature", "hillclimb"]) {
    const t = scratch();
    const id = t.mk("--playbook", name).stdout.trim();
    running(t, id);
    assert.match(t.oxagent(["status", id]).stdout, new RegExp(`playbook: ${name}`));
    const done = t.oxagent(["done", id, "--dry-run"]);
    assert.match(done.stdout, new RegExp(`payload: .*"playbook":"${name}"`));
  }
});

test("0xagent run --playbook investigation sets the playbook on a queued job", () => {
  const t = scratch();
  const id = t.mk().stdout.trim();
  assert.equal(t.oxagent(["run", id, "--playbook", "investigation"]).status, 0);
  assert.equal(t.read(id).playbook, "investigation");
  assert.match(promptOf(t, id), /Playbook investigation/);
});

test("every playbook asks for checkable ACCEPTANCE, a 'no external proof' line instead of waiting, and the choices made", () => {
  for (const name of [undefined, "bug-fix", "investigation", "hillclimb"]) {
    const prompt = lines(name).join("\n");
    const label = name || "feature";
    assert.match(prompt, /ACCEPTANCE must be checkable: each line names its proof, preferably one outside the agents \(a command and its expected output, a test, a number or threshold, an HTTP response, a file diff, or the job's reference artifact such as an image or golden file\)\./, label);
    assert.match(prompt, /When the goal, spec or incoming brief already names the proof, copy it as-is; do not re-interpret the goal\./, label);
    assert.match(prompt, /When no outside proof exists \(taste or visual judgement\), do not invent one and do not wait for an answer: make your first status line 0xagent log JOB plan "no external proof: <what is subjective>"/, label);
    assert.match(prompt, /Every REPORT asks the worker to list its choices made: one line each, "chose X over Y because Z"/, label);
    assert.match(prompt, /summary\.txt ends with "Choices made:", one line per decision you or the workers made on Olaf's behalf that the goal left open/, label);
  }
  assert.match(lines().join("\n"), /Build the verifier --task from the builders' ACCEPTANCE lines \(copy them in with their proof, one per builder\)/);
});

test("a proof the goal already names reaches the orchestrator verbatim, with the rule to copy it as-is", () => {
  const t = scratch();
  const goal = "Add a dark mode toggle.\nACCEPTANCE: `npm test -- dark` prints 3 passing; GET /settings returns 200 with data-theme=dark.";
  const id = t.oxagent(["new", "--kind", "claude", "--title", "rf", "--goal", goal, "--no-gate"]).stdout.trim();
  assert.equal(t.oxagent(["run", id]).status, 0);
  const prompt = promptOf(t, id);
  assert.ok(prompt.includes("ACCEPTANCE: `npm test -- dark` prints 3 passing; GET /settings returns 200 with data-theme=dark."), "the goal's proof is passed through unchanged");
  assert.ok(prompt.indexOf("copy it as-is") > 0);
});
