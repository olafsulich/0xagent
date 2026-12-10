import { execFile, execFileSync, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const OXAGENT = join(import.meta.dirname, "..", "bin", "0xagent.mjs");
const execFileAsync = promisify(execFile);

const APPROACH = [
  "Outcome: Olaf can switch the site to dark mode from the header",
  "Scope: header.js and theme.css; out of scope: per-page themes",
  "Boundaries: no flash on load, because it is the first thing a visitor sees; failure: any page unreadable in dark mode",
  "Proof:",
  "- npm test -- dark prints 3 passing",
  "- GET / after the toggle returns 200 with data-theme=dark",
].join("\n");

// Fake herdr (logs its arguments; a new agent is idle and ready, then working once prompted) and a real git repo.
function scratch() {
  const base = mkdtempSync(join(tmpdir(), "0xagent-gate-"));
  process.on("exit", () => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, "repo");
  const bin = join(base, "bin");
  for (const d of [repo, bin, join(base, "home"), join(base, "run")]) mkdirSync(d, { recursive: true });
  const log = join(base, "calls.log");
  writeFileSync(log, "");
  writeFileSync(
    join(bin, "herdr"),
    `#!/bin/sh
printf 'herdr %s\\n' "$*" >> "${log}"
case "$1 $2" in
  "workspace create") rm -f "${base}/prompted" "${base}"/seen-*; echo '{"result":{"root_pane":{"pane_id":"p-root"}}}';;
  "pane split") echo '{"result":{"pane":{"pane_id":"p-split"}}}';;
  "agent list") echo '{"result":{"agents":[]}}';;
  "agent get")
    if [ ! -e "${base}/prompted" ]; then
      if [ ! -e "${base}/seen-$3" ]; then touch "${base}/seen-$3"; echo '{"error":{"code":"agent_not_found","message":"no"}}'; exit 1; fi
      if [ -e "${base}/done-$3" ]; then echo '{"result":{"agent":{"agent_status":"done","interactive_ready":true,"pane_id":"p-split"}}}'; exit 0; fi
      echo '{"result":{"agent":{"agent_status":"idle","interactive_ready":true,"pane_id":"p-split"}}}'; exit 0
    fi
    echo '{"result":{"agent":{"agent_status":"working","pane_id":"p-split"}}}';;
  "agent prompt") touch "${base}/prompted"; echo '{"result":{}}';;
  *) echo '{"result":{}}';;
esac
`,
  );
  writeFileSync(join(bin, "claude"), `#!/bin/sh\necho "Options:"\necho "  --model <model>   Model alias (e.g. 'sonnet', 'haiku' or 'opus') or full name."\n`);
  writeFileSync(join(bin, "agent-browser"), "#!/bin/sh\necho '{}'\n");
  for (const n of ["herdr", "claude", "agent-browser"]) chmodSync(join(bin, n), 0o755);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: repo });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: join(base, "home"), XDG_RUNTIME_DIR: join(base, "run"), AGENT_BROWSER_SOCKET_DIR: "", OXAGENT_BACKEND: "herdr", OXAGENT_NO_WATCH: "1", OXAGENT_MEMORY_GUARD: "off", OXAGENT_READY_WAIT_MS: "3000", OXAGENT_PROMPT_WAIT_MS: "3000" };
  const oxagent = (args, extra = {}) => spawnSync(process.execPath, [OXAGENT, ...args, "--cwd", repo], { encoding: "utf8", env: { ...env, ...extra } });
  const oxagentAsync = async (args, extra = {}) => {
    try {
      const r = await execFileAsync(process.execPath, [OXAGENT, ...args, "--cwd", repo], { encoding: "utf8", env: { ...env, ...extra } });
      return { status: 0, stdout: r.stdout, stderr: r.stderr };
    } catch (err) {
      return { status: err.code ?? 1, stdout: err.stdout || "", stderr: err.stderr || "" };
    }
  };
  oxagent(["init"]);
  const jobFile = (id) => join(repo, ".0xagent", "jobs", `${id}.json`);
  const read = (id) => JSON.parse(readFileSync(jobFile(id), "utf8"));
  const dir = (id) => join(repo, ".0xagent", "jobs", id);
  const fresh = () => {
    writeFileSync(log, "");
    for (const f of readdirSync(base)) if (f === "prompted" || f.startsWith("seen-")) rmSync(join(base, f));
  };
  // The orchestrator agent exists and is idle and ready (for approve and steer).
  const ready = (agent) => {
    fresh();
    writeFileSync(join(base, `seen-${agent}`), "");
  };
  // Its turn ended and nobody looked: herdr reports done, not idle (what a real paused orchestrator shows).
  const turnDone = (agent) => {
    ready(agent);
    writeFileSync(join(base, `done-${agent}`), "");
  };
  const started = (...extra) => {
    const id = oxagent(["new", "--title", "dark mode", "--goal", "Add a dark mode toggle.", ...extra]).stdout.trim();
    const r = oxagent(["run", id]);
    assert.equal(r.status, 0, r.stderr);
    return id;
  };
  const writeApproach = (id, text = APPROACH) => {
    mkdirSync(dir(id), { recursive: true });
    writeFileSync(join(dir(id), "approach.md"), text);
  };
  const decisions = (id) => (existsSync(join(dir(id), "decisions.tsv")) ? readFileSync(join(dir(id), "decisions.tsv"), "utf8") : "");
  return { base, repo, oxagent, oxagentAsync, read, dir, fresh, ready, turnDone, started, writeApproach, decisions, calls: () => readFileSync(log, "utf8") };
}

function listen(hits) {
  const dir = mkdtempSync(join(tmpdir(), "0xagent-cert-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"), "-days", "1", "-nodes", "-subj", "/CN=127.0.0.1"], { stdio: "ignore" });
  // The server needs only the bytes: the folder goes now, so a run killed mid-test leaves nothing in tmp.
  const tls = { cert: readFileSync(join(dir, "cert.pem")), key: readFileSync(join(dir, "key.pem")) };
  rmSync(dir, { recursive: true, force: true });
  const server = createServer(tls, (req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      hits.push({ url: req.url, body: Buffer.concat(chunks).toString("utf8") });
      res.writeHead(204);
      res.end();
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ port: server.address().port, close: () => server.close() })));
}

test("the gate is on for a new feature and off for --no-gate, other playbooks and fixes the intake names", () => {
  const t = scratch();
  const gate = (...args) => t.read(t.oxagent(["new", ...args]).stdout.trim()).gate;
  assert.deepEqual(gate("--title", "dark mode", "--goal", "Add a toggle."), { on: true, reason: "new feature", state: "planning" });
  assert.deepEqual(gate("--title", "dark mode 2", "--goal", "Add a toggle.", "--no-gate"), { on: false, reason: "--no-gate" });
  assert.deepEqual(gate("--title", "crash", "--goal", "g", "--playbook", "bug-fix"), { on: false, reason: "playbook bug-fix" });
  assert.equal(gate("--title", "Fix the header overflow", "--goal", "g").on, false);
  assert.equal(gate("--title", "typo in readme", "--goal", "g").on, false);
  assert.deepEqual(gate("--title", "small", "--goal", "Rename a label.\nKind: trivial"), { on: false, reason: "intake: Kind: trivial" });
  assert.match(t.oxagent(["status", t.oxagent(["new", "--title", "x", "--goal", "g", "--no-gate"]).stdout.trim()]).stdout, /gate: off \(--no-gate\)/);
});

test("the orchestrator is told to plan, write approach.md and 0xagent propose; an ungated job is not", () => {
  const t = scratch();
  const id = t.started();
  assert.match(t.calls(), /DIRECTION GATE \(on: this is a new feature\)/);
  assert.match(t.calls(), new RegExp(`Write ${t.dir(id)}/approach\\.md as the agreement Olaf approves: a few lines, one labelled field each \\(Outcome: Scope: Boundaries: Proof:\\)\\.`));
  assert.match(t.calls(), /Outcome: what Olaf can do afterwards\. Scope: the files or areas that change, and what is out of scope\. Boundaries: the principles to keep, each with its reason, and what counts as failure\./);
  assert.match(t.calls(), /Proof: one line per outcome, how it will be shown, by the same rule as a checkable ACCEPTANCE line \(an outside proof preferred[^\n]*"no external proof: <what is subjective>" when it is taste\)\./);
  assert.match(t.calls(), /0xagent approve sends you "Direction approved" with the Proof lines, which 0xagent copies into the job: then split and build as below, and put every Proof line into the verifier --task with its proof\./);
  assert.doesNotMatch(t.calls(), /What \(the outcome\)|Files \(what will change\)|Risks\./);
  assert.match(t.calls(), new RegExp(`Run 0xagent propose ${id}\\.`));
  t.fresh();
  t.started("--no-gate");
  assert.doesNotMatch(t.calls(), /DIRECTION GATE/);
});

test("before approval only research workers start; builders and the verifier are refused", () => {
  const t = scratch();
  const id = t.started();
  t.fresh();
  const b = t.oxagent(["worker", "--job", id, "--name", "builder", "--task", "GOAL: x\nSCOPE: a\nACCEPTANCE: b"]);
  assert.notEqual(b.status, 0);
  assert.match(b.stderr, /direction gate: job .* has no approved approach yet; only research workers/);
  const v = t.oxagent(["worker", "--job", id, "--name", "verifier", "--role", "verifier", "--task", "t"]);
  assert.match(v.stderr, /direction gate/);
  const r = t.oxagent(["worker", "--job", id, "--name", "research-css", "--task", "find the theme code"]);
  assert.equal(r.status, 0, r.stderr);
});

test("propose pauses the job, notifies once with the approach, and done is refused while it waits", async () => {
  const t = scratch();
  const id = t.started();
  assert.match(t.oxagent(["propose", id]).stderr, /no approach\.md/);
  t.writeApproach(id);
  const hits = [];
  const receiver = await listen(hits);
  try {
    const secrets = join(t.repo, ".0xagent", "secrets");
    writeFileSync(join(secrets, "finish-webhook.env"), `WEBHOOK_URL=https://127.0.0.1:${receiver.port}/gate\nWEBHOOK_KEY=k\n`, { mode: 0o600 });
    const r = await t.oxagentAsync(["propose", id], { NODE_TLS_REJECT_UNAUTHORIZED: "0" });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /awaiting-direction \(proposal 1\); notification: accepted \(HTTP 204\)/);
  } finally {
    receiver.close();
  }
  assert.equal(hits.length, 1);
  const body = JSON.parse(hits[0].body);
  assert.equal(body.kind, "awaiting-direction");
  assert.equal(body.status, "awaiting-direction");
  assert.equal(body.job, id);
  assert.match(body.approach, /^Outcome: Olaf can switch the site to dark mode from the header\nScope: header\.js/);
  assert.match(body.question, new RegExp(`0xagent approve ${id}`));
  const job = t.read(id);
  assert.equal(job.status, "awaiting-direction");
  assert.equal(job.gate.state, "awaiting");
  const status = t.oxagent(["status", id]).stdout;
  assert.match(status, /gate: awaiting direction since .* \(proposal 1\)/);
  assert.match(status, /\n    Outcome: Olaf can switch the site to dark mode from the header\n/);
  assert.match(t.oxagent(["propose", id]).stderr, /already awaiting direction/);
  const done = t.oxagent(["done", id]);
  assert.notEqual(done.status, 0);
  assert.match(done.stderr, /waiting at the direction gate/);
  assert.match(t.oxagent(["worker", "--job", id, "--name", "research-2", "--task", "x"]).stderr, /waits at the direction gate/);
  assert.match(t.decisions(id), /\tgate\tproposal 1: awaiting direction\t/);
});

test("approve resumes the orchestrator and unlocks builders", () => {
  const t = scratch();
  const id = t.started();
  t.writeApproach(id);
  assert.equal(t.oxagent(["propose", id]).status, 0);
  t.ready(t.read(id).agent);
  const r = t.oxagent(["approve", id, "keep it under 30 lines"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /approved .*; the orchestrator builds now/);
  assert.match(t.calls(), /herdr agent prompt j\w+ Direction approved by Olaf: keep it under 30 lines\nBuild it now, following .*approach\.md/);
  const job = t.read(id);
  assert.equal(job.status, "running");
  assert.equal(job.gate.state, "approved");
  assert.equal(job.gate.note, "keep it under 30 lines");
  assert.match(t.oxagent(["status", id]).stdout, /gate: approved /);
  t.fresh();
  const b = t.oxagent(["worker", "--job", id, "--name", "builder", "--task", "GOAL: x\nSCOPE: a\nACCEPTANCE: b"]);
  assert.equal(b.status, 0, b.stderr);
  assert.match(t.decisions(id), /\tgate\tapproved\tkeep it under 30 lines\t/);
  assert.match(t.oxagent(["propose", id]).stderr, /already approved/);
});

test("approve copies the Proof lines into the job, sends them to the orchestrator, and the verifier gets them", () => {
  const t = scratch();
  const id = t.started();
  t.writeApproach(id);
  const p = t.oxagent(["propose", id]);
  assert.equal(p.status, 0, p.stderr);
  assert.doesNotMatch(p.stderr, /warning/);
  t.ready(t.read(id).agent);
  assert.equal(t.oxagent(["approve", id]).status, 0);
  const proof = ["npm test -- dark prints 3 passing", "GET / after the toggle returns 200 with data-theme=dark"];
  assert.deepEqual(t.read(id).proof, proof);
  assert.match(t.calls(), /Proof \(from approach\.md; 0xagent copied it into the job as job\.proof and pastes it into the verifier brief\): put each line into the verifier --task as an acceptance criterion, with its proof as written:\n- npm test -- dark prints 3 passing\n- GET \/ after the toggle returns 200 with data-theme=dark/);
  assert.match(t.decisions(id), /\tgate\tapproved\tapproach accepted\t0xagent approve\tbuilding; 2 proof line\(s\) copied/);
  assert.match(t.oxagent(["status", id]).stdout, /gate: approved .*; 2 proof line\(s\) for the verifier/);
  t.fresh();
  const v = t.oxagent(["worker", "--job", id, "--name", "verifier", "--role", "verifier", "--task", "Built: a dark mode toggle"]);
  assert.equal(v.status, 0, v.stderr);
  assert.match(t.calls(), /Built: a dark mode toggle\n\nApproved proof \(Olaf approved these with approach\.md; each is an acceptance criterion, shown by the proof it names\):\n- npm test -- dark prints 3 passing\n- GET \/ after the toggle returns 200 with data-theme=dark\n/);
});

test("approach.md fields may be headings or bold labels; numbered Proof items are copied", () => {
  const t = scratch();
  const id = t.started();
  t.writeApproach(id, "## Outcome\nOlaf can export a PNG\n\n## Scope\nexport.js\n\n## Boundaries\nno new dependency, because installs are slow\n\n**Proof:** 1. `node export.js` writes out.png\n2. no external proof: whether the colours look right\n");
  const p = t.oxagent(["propose", id]);
  assert.equal(p.status, 0, p.stderr);
  assert.doesNotMatch(p.stderr, /warning/);
  t.ready(t.read(id).agent);
  assert.equal(t.oxagent(["approve", id]).status, 0);
  assert.deepEqual(t.read(id).proof, ["`node export.js` writes out.png", "no external proof: whether the colours look right"]);
});

test("an approach with no Proof field approves with no job.proof and says so", () => {
  const t = scratch();
  const id = t.started();
  t.writeApproach(id, "Outcome: x\nScope: a.js\nBoundaries: none");
  assert.match(t.oxagent(["propose", id]).stderr, /has no Proof field/);
  t.ready(t.read(id).agent);
  assert.equal(t.oxagent(["approve", id]).status, 0);
  assert.equal(t.read(id).proof, undefined);
  assert.match(t.calls(), /approach\.md has no Proof lines: build the verifier --task from the builders' ACCEPTANCE lines as usual\./);
});

test("approve and the gate steer reach an orchestrator herdr reports as done (turn ended, not idle)", () => {
  const t = scratch();
  const id = t.started();
  t.writeApproach(id);
  t.oxagent(["propose", id]);
  t.turnDone(t.read(id).agent);
  const s = t.oxagent(["steer", id, "smaller"]);
  assert.equal(s.status, 0, s.stderr);
  t.oxagent(["propose", id]);
  t.turnDone(t.read(id).agent);
  const a = t.oxagent(["approve", id]);
  assert.equal(a.status, 0, a.stderr);
  assert.equal(t.read(id).gate.state, "approved");
});

test("approve refuses a job that is not waiting at the gate", () => {
  const t = scratch();
  const id = t.started();
  const r = t.oxagent(["approve", id]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /0xagent approve needs a job waiting for Olaf: awaiting-direction \(approves the plan\) or review \(signs off the result\); .* is running/);
  const ungated = t.oxagent(["new", "--title", "u", "--goal", "g", "--no-gate"]).stdout.trim();
  assert.match(t.oxagent(["approve", ungated]).stderr, /is queued \(gate off: --no-gate\)/);
});

test("steer at the gate asks for a revised plan and the job proposes again", () => {
  const t = scratch();
  const id = t.started();
  t.writeApproach(id);
  t.oxagent(["propose", id]);
  t.ready(t.read(id).agent);
  const s = t.oxagent(["steer", id, "use a CSS variable, not a class"]);
  assert.equal(s.status, 0, s.stderr);
  assert.match(s.stdout, /direction gate: revising the approach/);
  assert.match(t.calls(), /Direction gate: Olaf asks you to revise the approach, not to build yet\.\nuse a CSS variable, not a class\nUpdate .*approach\.md \(Outcome \/ Scope \/ Boundaries \/ Proof\), run 0xagent propose/);
  let job = t.read(id);
  assert.equal(job.status, "running");
  assert.equal(job.gate.state, "revising");
  assert.match(t.oxagent(["worker", "--job", id, "--name", "builder", "--task", "GOAL: x\nSCOPE: a\nACCEPTANCE: b"]).stderr, /direction gate/);
  // An approach on the older What / How / Files / Risks template is warned about, not refused.
  t.writeApproach(id, "What: a toggle\nHow: a CSS variable\nFiles: theme.css\nRisks: none");
  const again = t.oxagent(["propose", id]);
  assert.match(again.stdout, /proposal 2/);
  assert.match(again.stderr, /warning: .*approach\.md has no Outcome, Scope, Boundaries, Proof field; the approach is Outcome: Scope: Boundaries: Proof: .*Proposed anyway\./);
  job = t.read(id);
  assert.equal(job.gate.proposals, 2);
  assert.match(job.gate.approach, /CSS variable/);
});

test("stop works on a job waiting at the gate", () => {
  const t = scratch();
  const id = t.started();
  t.writeApproach(id);
  t.oxagent(["propose", id]);
  t.ready(t.read(id).agent);
  const r = t.oxagent(["stop", id, "not now"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(t.read(id).status, "stopped");
});

// Result review: 0xagent review parks a finished job for Olaf; 0xagent approve in review is his sign-off; 0xagent done waits for it.
const summary = (t, id, text = "Adds a dark mode toggle in header.js; 3 tests pass.") => {
  mkdirSync(t.dir(id), { recursive: true });
  writeFileSync(join(t.dir(id), "summary.txt"), text);
};
const branchExists = (t, id) => spawnSync("git", ["show-ref", "--verify", "--quiet", `refs/heads/0xagent/${id}`], { cwd: t.repo }).status === 0;

test("review: done is refused until 0xagent approve signs off; then done removes only this job's worktree", () => {
  const t = scratch();
  const id = t.started("--no-gate");
  const other = t.started("--no-gate");
  const wt = t.read(id).worktree;
  assert.ok(existsSync(wt));
  const early = t.oxagent(["done", id]);
  assert.equal(early.status, 1);
  assert.match(early.stderr, /no sign-off from Olaf\. Run 0xagent review .* and wait for 0xagent approve /);
  assert.match(t.oxagent(["done", id, "--dry-run"]).stdout, /REFUSED, no sign-off/);
  assert.match(t.oxagent(["review", id]).stderr, /write .*summary\.txt first/);
  summary(t, id);
  const r = t.oxagent(["review", id]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /review \(round 1\); notification: off/);
  assert.equal(t.read(id).status, "review");
  assert.match(t.decisions(id), /\treview\trequest 1: awaiting sign-off\t/);
  assert.match(t.oxagent(["review", id]).stderr, /already in review/);
  assert.match(t.oxagent(["status", id]).stdout, /review: awaiting Olaf's sign-off since .*0xagent approve .* signs off the result/);
  assert.match(t.oxagent(["digest", id]).stdout, /status: review \(waiting for Olaf: 0xagent approve .* signs off the result/);
  assert.notEqual(t.oxagent(["worker", "--job", id, "--name", "late", "--task", "x"]).status, 0, "no worker starts in review");
  const inReview = t.oxagent(["done", id]);
  assert.equal(inReview.status, 1);
  assert.match(inReview.stderr, /the job is in review, waiting for 0xagent approve/);
  t.ready(t.read(id).agent);
  const a = t.oxagent(["approve", id, "ship it"]);
  assert.equal(a.status, 0, a.stderr);
  assert.match(a.stdout, /signed off the result of .* \(review\); the orchestrator runs 0xagent done now/);
  assert.match(t.calls(), /herdr agent prompt j\w+ Olaf signed off the result: ship it\nRun 0xagent done /);
  let job = t.read(id);
  assert.equal(job.status, "review");
  assert.deepEqual([job.signoff.round, job.signoff.note], [1, "ship it"]);
  assert.match(t.oxagent(["digest", id]).stdout, /status: review, signed off by Olaf: run 0xagent done/);
  const done = t.oxagent(["done", id]);
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stdout, /cleanup: removed worktree .*branch 0xagent\/.* kept/);
  job = t.read(id);
  assert.equal(job.status, "done");
  assert.ok(!existsSync(wt));
  assert.ok(branchExists(t, id));
  assert.equal(t.read(other).status, "running");
  assert.ok(existsSync(t.read(other).worktree), "the other job's worktree is untouched");
});

test("review sends the finish webhook with status review", async () => {
  const hits = [];
  const server = await listen(hits);
  const t = scratch();
  try {
    const id = t.started("--no-gate");
    mkdirSync(join(t.repo, ".0xagent", "secrets"), { recursive: true });
    writeFileSync(join(t.repo, ".0xagent", "secrets", "finish-webhook.env"), `WEBHOOK_URL=https://127.0.0.1:${server.port}/hook\nWEBHOOK_KEY=k\n`, { mode: 0o600 });
    summary(t, id);
    const r = await t.oxagentAsync(["review", id], { NODE_TLS_REJECT_UNAUTHORIZED: "0" });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /notification: accepted \(HTTP 204\)/);
    assert.equal(hits.length, 1);
    const body = JSON.parse(hits[0].body);
    assert.equal(body.kind, "review");
    assert.equal(body.status, "review");
    assert.equal(body.job, id);
    assert.match(body.summary, /dark mode toggle/);
    assert.match(body.question, new RegExp(`0xagent approve ${id}`));
    assert.equal(t.read(id).status, "review");
  } finally {
    server.close();
  }
});

test("review: a steer is a change request; the sign-off is cleared and done is refused again", () => {
  const t = scratch();
  const id = t.started("--no-gate");
  summary(t, id);
  t.oxagent(["review", id]);
  t.turnDone(t.read(id).agent);
  const s = t.oxagent(["steer", id, "make the toggle 24px"]);
  assert.equal(s.status, 0, s.stderr);
  assert.match(s.stdout, /review: changes requested; running again/);
  assert.match(t.calls(), /Review: Olaf asks for changes before he signs off\. No sign-off yet; do not run 0xagent done\.\nmake the toggle 24px\n.*run 0xagent review /);
  const job = t.read(id);
  assert.equal(job.status, "running");
  assert.equal(job.signoff, undefined);
  assert.match(t.decisions(id), /\treview\tsteer: changes requested\tmake the toggle 24px\t/);
  assert.equal(t.oxagent(["done", id]).status, 1);
  const r = t.oxagent(["review", id]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(t.read(id).review.requests, 2);
});

test("review refuses a failing or stale verifier; give-up and stop need no sign-off", () => {
  const t = scratch();
  const id = t.started("--no-gate");
  summary(t, id);
  const job = t.read(id);
  job.verifier = { rounds: 1, verdict: null, history: [] };
  writeFileSync(join(t.repo, ".0xagent", "jobs", `${id}.json`), JSON.stringify(job));
  mkdirSync(join(t.dir(id), "results"), { recursive: true });
  writeFileSync(join(t.dir(id), "results", "verifier.json"), JSON.stringify({ round: 1, verdict: "fail", failures: [{ check: "toggle", evidence: "no data-theme" }] }));
  const r = t.oxagent(["review", id]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /0xagent review: verifier: fail/);
  const g = t.oxagent(["done", id, "--give-up", "needs a design decision"]);
  assert.equal(g.status, 0, g.stderr);
  assert.equal(t.read(id).status, "failed");
  const other = t.started("--no-gate");
  summary(t, other);
  t.oxagent(["review", other]);
  t.ready(t.read(other).agent);
  const stop = t.oxagent(["stop", other]);
  assert.equal(stop.status, 0, stop.stderr);
  assert.equal(t.read(other).status, "stopped");
});

test("approve is refused inside a job pane", () => {
  const t = scratch();
  const id = t.started("--no-gate");
  summary(t, id);
  t.oxagent(["review", id]);
  const r = t.oxagent(["approve", id], { OXAGENT_JOB: id });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /refused inside a job pane/);
  assert.equal(t.read(id).signoff, undefined);
});

test("0xagent new does not sweep: a done job's worktree stays until 0xagent cleanup", () => {
  const t = scratch();
  const id = t.started("--no-gate");
  const job = t.read(id);
  Object.assign(job, { status: "done", finished: new Date().toISOString() });
  writeFileSync(join(t.repo, ".0xagent", "jobs", `${id}.json`), JSON.stringify(job));
  const r = t.oxagent(["new", "--title", "next", "--goal", "g", "--no-gate"]);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /cleanup:/);
  assert.ok(existsSync(job.worktree));
  const c = spawnSync("timeout", ["60", process.execPath, OXAGENT, "cleanup", "--cwd", t.repo], { encoding: "utf8", env: { ...process.env, PATH: `${join(t.base, "bin")}:${process.env.PATH}`, HOME: join(t.base, "home"), XDG_RUNTIME_DIR: join(t.base, "run"), AGENT_BROWSER_SOCKET_DIR: "" } });
  assert.match(c.stdout, /cleanup: removed worktree/);
  assert.ok(!existsSync(job.worktree));
});
