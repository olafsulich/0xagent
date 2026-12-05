import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { openSync, readdirSync, readFileSync } from "node:fs";
import { env as brandEnv, isCliScript } from "./brand.mjs";
import * as backends from "./backend/index.mjs";

const TERMINAL = new Set(["done", "failed", "stopped"]);
// One poll interval: the longest the watcher blocks before re-checking its guards.
const WAIT_MS = Number(brandEnv("WATCH_POLL_MS")) > 0 ? Number(brandEnv("WATCH_POLL_MS")) : 30 * 1000;
// M: how long the lead pane may be gone before the watcher gives up.
export const PANE_GONE_MS = Number(brandEnv("WATCH_PANE_GONE_MS")) > 0 ? Number(brandEnv("WATCH_PANE_GONE_MS")) : 5 * 60 * 1000;
const IDLE_GRACE_MS = 60 * 1000;
const RETRY_MIN_MS = 2000;
const RETRY_MAX_MS = 60 * 1000;
const MAX_DISMISSALS = 3;
const HANDOFF_PENDING = new Set(["nudged", "writing"]);

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
const BOX_ONLY = /^[\s─-╿▀-▟]*$/u;

export function extractQuestion(text, max = 1500) {
  const lines = String(text ?? "")
    .replace(ANSI, "")
    .replaceAll("\r", "")
    .split("\n")
    .map((l) => l.replace(/\s+$/, ""));
  // Frame characters around a line (│ ... │) are decoration, not content.
  const cleaned = lines.map((l) => l.replace(/^[\s│┃]+/u, (m) => (/[│┃]/u.test(m) ? "" : m)).replace(/[\s│┃]+$/u, ""));
  const meaningful = cleaned.map((l) => (BOX_ONLY.test(l) ? "" : l));
  while (meaningful.length && !meaningful[meaningful.length - 1].trim()) meaningful.pop();
  const OPTION = /^\s*(?:[❯>›▶→]\s*)?\(?\d+[.)]\s|^\s*[❯>›▶→]\s/u;
  let start = meaningful.length;
  const back = () => {
    while (start > 0 && meaningful[start - 1].trim()) start -= 1;
  };
  back();
  // A block of only options is incomplete: pull in the question above it.
  while (start > 0 && meaningful.slice(start).filter((l) => l.trim()).every((l) => OPTION.test(l))) {
    while (start > 0 && !meaningful[start - 1].trim()) start -= 1;
    back();
  }
  const out = meaningful.slice(start).join("\n").trim();
  return out.length > max ? out.slice(out.length - max) : out;
}

// Claude Code / Pi product popups that are not agent questions. Entry shape:
//   { name, match, keys }
// `match` runs on the ANSI-stripped bottom of the pane only (last
// HOUSEKEEPING_TAIL_LINES non-empty lines, where the active dialog sits), and
// must hit the dialog's own title text, never a loose phrase an agent question
// could contain. `keys` are sent via `herdr agent send-keys`, picking the least
// intrusive option ("Don't show again" > "Not now" > Esc). Update/tip notices
// are deliberately absent: their exact dialog text is unverified, and a loose
// regex would swallow real questions.
export const HOUSEKEEPING_TAIL_LINES = 15;
export const HOUSEKEEPING_POPUPS = [
  { name: "teach-auto-mode", match: /Teach auto mode about your environment\?/i, keys: ["down", "down", "enter"] },
  { name: "session-feedback", match: /How is (?:Claude|Pi) doing this session\?/i, keys: ["0"] },
];

export function matchHousekeeping(text) {
  const lines = String(text ?? "").replace(ANSI, "").split("\n").filter((l) => l.trim());
  const tail = lines.slice(-HOUSEKEEPING_TAIL_LINES).join("\n");
  return HOUSEKEEPING_POPUPS.find((p) => p.match.test(tail)) || null;
}

export function episodeKey(status, question) {
  return createHash("sha256").update(`${status}\n${question}`).digest("hex").slice(0, 16);
}

// True when the pane tail reads like a question: a question mark or a numbered/selector option line.
export function paneShowsQuestion(paneText) {
  return /\?|^\s*(?:[❯>›▶→]\s*)?\(?\d+[.)]\s|^\s*[❯>›▶→]\s/mu.test(extractQuestion(paneText));
}

export function needsInputPayload({ job, status, paneText, pane, kind = "needs-input" }) {
  return {
    kind,
    job: job.id,
    title: job.title,
    status: status === "blocked" ? "blocked" : "idle",
    question: extractQuestion(paneText),
    pane,
  };
}

// Never exits because of herdr: a closed worker pane, a re-layout or a missing
// orchestrator agent only produce unknown/error statuses, which are retried with
// backoff (and logged once). It exits when the job is terminal or its file is
// gone. `goneLimit` (default: never) is only for tests.
// Self-guard: also exits when the repo, job file or worktree is gone, or the lead
// pane (deps.paneAlive(pane) === false) has been gone for more than `paneGoneMs`.
// Busy poll (busyMs > 0 and deps.busy): waits run in busyMs slices and the tick also runs after any
// slice in which a watched pane is working, so a pane that grows fast is measured every few seconds.
// With nothing working the tick still runs once per waitMs. busyMs 0 turns this off.
export async function watchJob({ jobId, agent, pane: firstPane, deps, waitMs = WAIT_MS, graceMs = IDLE_GRACE_MS, goneLimit = Infinity, paneGoneMs = PANE_GONE_MS, busyMs = 0 }) {
  const { loadJob, post, log = () => {} } = deps;
  let pane = firstPane;
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const safe = async (fn, fallback) => {
    try {
      return await fn();
    } catch (err) {
      log(`herdr call failed: ${err?.message || err}`);
      return fallback;
    }
  };
  const waitAgent = (a, s, t) => safe(() => deps.waitAgent(a, s, t), "unknown");
  const readPane = (p) => safe(() => deps.readPane(p), "");
  const sendKeys = deps.sendKeys ? (a, k) => safe(() => deps.sendKeys(a, k)) : null;
  let lastKey = null;
  let dismissals = 0;
  let waitingLogged = false;
  // True when the pane shows a known housekeeping popup that we dismissed.
  // After a few dismissals in a row it stops, so a stuck popup still alerts.
  const dismissHousekeeping = async (paneText) => {
    const popup = matchHousekeeping(paneText);
    if (!popup || !sendKeys || dismissals >= MAX_DISMISSALS) return false;
    dismissals += 1;
    await sendKeys(agent, popup.keys);
    log(`housekeeping-dismissed ${jobId} ${popup.name}`);
    return true;
  };
  let gone = 0;
  const isTerminal = (job) => !job || TERMINAL.has(job.status);
  const now = deps.now || (() => Date.now());
  let paneGoneSince = null;
  const tick = async (job) => {
    if (deps.tick) await safe(() => deps.tick(job), null);
  };
  // deps.busy() is re-asked after every slice, so a worker that starts while the lead sits idle is
  // picked up within one slice.
  const sliceMs = busyMs > 0 && deps.busy ? busyMs : 0;
  const waitTicking = async (job, states, total) => {
    let left = total;
    for (;;) {
      const ms = sliceMs ? Math.min(left, sliceMs) : left;
      const status = await waitAgent(agent, states, ms);
      left -= ms;
      if (states.includes(status) || left <= 0 || !status || status === "unknown" || status === "error") return status;
      if (await safe(() => deps.busy(), false)) await tick(job);
    }
  };
  // Returns an exit reason when this watcher has nothing left to watch.
  const guard = async (job) => {
    if (!job) return "job-gone";
    if (deps.repoExists && !(await safe(() => deps.repoExists(), true))) return "repo-gone";
    if (job.worktree && deps.pathExists && !(await safe(() => deps.pathExists(job.worktree), true))) return "worktree-gone";
    if (!deps.paneAlive) return null;
    const alive = await safe(() => deps.paneAlive(pane), null);
    if (alive !== false) {
      paneGoneSince = null;
      return null;
    }
    if (paneGoneSince === null) paneGoneSince = now();
    return now() - paneGoneSince > paneGoneMs ? "pane-gone" : null;
  };

  for (;;) {
    let job = await safe(() => loadJob(jobId), undefined);
    if (job === undefined) {
      await sleep(RETRY_MIN_MS);
      continue;
    }
    if (isTerminal(job)) return { exit: job ? "terminal" : "job-gone" };
    // A context handoff moves the orchestrator (same agent name) to a new pane.
    if (job.pane && job.pane !== pane) {
      log(`orchestrator pane is now ${job.pane} (was ${pane})`);
      pane = job.pane;
      paneGoneSince = null;
    }
    const why = await guard(job);
    if (why) return { exit: why };
    // Housekeeping once per poll (orka: record browser pids, reap a finished verifier round's Chrome).
    if (deps.housekeep) await safe(() => deps.housekeep(job));
    // Per-poll side work (worker context handoff). Its failures are logged, never fatal.
    await tick(job);

    // In an episode we already reported: just wait for the agent to resume working.
    const states = lastKey ? ["working"] : ["blocked", "idle"];
    const status = await waitTicking(job, states, waitMs);

    if (status === "unknown" || status === "error" || !status) {
      gone += 1;
      if (gone >= goneLimit) return { exit: "agent-gone" };
      if (gone === 1) log(`orchestrator agent ${agent} not answering; retrying until the job finishes`);
      // Never sleep past one poll interval, so the guard at the top of the loop still runs on time.
      await sleep(Math.min(waitMs, RETRY_MAX_MS, RETRY_MIN_MS * 2 ** Math.min(gone - 1, 6)));
      continue;
    }
    if (gone) log(`orchestrator agent ${agent} reachable again`);
    gone = 0;

    if (status === "working") {
      lastKey = null;
      dismissals = 0;
      waitingLogged = false;
      continue;
    }
    if (lastKey) continue;

    if (status === "blocked") {
      job = await loadJob(jobId);
      if (isTerminal(job)) return { exit: "terminal" };
      const paneText = await readPane(pane);
      if (await dismissHousekeeping(paneText)) continue;
      const payload = needsInputPayload({ job, status, paneText, pane });
      const key = episodeKey("blocked", payload.question);
      if (key !== lastKey) {
        lastKey = key;
        log(`needs-input blocked ${jobId}`);
        await safe(() => post(payload));
      }
    } else if (status === "idle") {
      // Grace: the orchestrator may be about to call orka done, or resume.
      const after = await waitTicking(job, ["working", "blocked"], graceMs);
      if (after !== "idle") {
        if (after === "working") lastKey = null;
        continue;
      }
      job = await loadJob(jobId);
      if (isTerminal(job)) return { exit: "terminal" };
      // Waiting at the direction gate or in review: orka propose / orka review already notified Olaf; idle is expected.
      if (job?.status === "awaiting-direction" || job?.status === "review") {
        lastKey = job.status;
        continue;
      }
      // Idle while it writes its handoff note, or between the rename and the fresh agent: not a question.
      if (HANDOFF_PENDING.has(job?.lead?.handoff?.state)) continue;
      // Waiting, not stuck: a worker is working or a result wake is still pending. Post nothing.
      // A missing dep or a throw counts as "no live workers" (legacy: post).
      const live = deps.workersLive ? await safe(() => deps.workersLive(job), false) : false;
      if (live === true) {
        if (!waitingLogged) {
          waitingLogged = true;
          log(`waiting ${jobId}: workers live`);
        }
        continue;
      }
      waitingLogged = false;
      const paneText = await readPane(pane);
      if (await dismissHousekeeping(paneText)) continue;
      const kind = deps.workersLive && !paneShowsQuestion(paneText) ? "stuck" : "needs-input";
      const payload = needsInputPayload({ job, status: "idle", paneText, pane, kind });
      lastKey = episodeKey("idle", payload.question);
      log(`${kind} idle ${jobId}`);
      await safe(() => post(payload));
    }
  }
}

function paneTextOf(got) {
  const r = got.json?.result;
  const t = r?.read?.text ?? r?.text ?? r?.output ?? r?.read;
  return typeof t === "string" ? t : got.text;
}

export function defaultDeps(repo) {
  // The job's backend (lib/backend/; orka watch loads the job, which selects it).
  const bk = backends.adapter();
  return {
    waitAgent(agent, until, timeoutMs) {
      bk.wait(agent, { until, timeoutMs });
      const got = bk.status(agent);
      return got.json?.result?.agent?.agent_status || "unknown";
    },
    readPane(pane) {
      return paneTextOf(bk.question(pane));
    },
    sendKeys(agent, keys) {
      return bk.keys(agent, keys);
    },
    // true/false when herdr answers about the pane, null when it cannot tell.
    paneAlive(pane) {
      const got = bk.pane(pane);
      if (got.code === 0 && !got.json?.error) return true;
      return /not.?found|no such|unknown pane|does not exist/i.test(got.text) ? false : null;
    },
    loadJob: null,
    post: null,
    log: () => {},
    now: () => Date.now(),
  };
}

export function spawnWatcher({ bin, jobId, repo, logPath }) {
  const out = logPath ? openSync(logPath, "a") : "ignore";
  const child = spawn(process.execPath, [bin, "watch", jobId, "--cwd", repo], {
    cwd: repo,
    detached: true,
    stdio: ["ignore", out, out],
  });
  child.unref();
  return child.pid;
}

// Watcher processes (`orka.mjs watch <id> --cwd <repo>`, or `orca.mjs watch` from before the rename) read from /proc.
// ORKA_FAKE_WATCHERS (or ORCA_FAKE_WATCHERS)=<json file> replaces the listing in tests (and then nothing is really killed).
export function listWatchers() {
  const fake = brandEnv("FAKE_WATCHERS");
  if (fake) {
    try {
      return JSON.parse(readFileSync(fake, "utf8"));
    } catch {
      return [];
    }
  }
  const out = [];
  let pids = [];
  try {
    pids = readdirSync("/proc").filter((p) => /^\d+$/.test(p));
  } catch {
    return out;
  }
  for (const p of pids) {
    try {
      const args = readFileSync(`/proc/${p}/cmdline`, "utf8").split("\0");
      const at = args.findIndex(isCliScript);
      if (at < 0 || args[at + 1] !== "watch" || !args[at + 2]) continue;
      const c = args.indexOf("--cwd", at);
      out.push({ pid: Number(p), jobId: args[at + 2], cwd: c >= 0 ? args[c + 1] || "" : "" });
    } catch {
      // vanished or unreadable
    }
  }
  return out;
}

// Pure. procs: [{pid, jobId, cwd}]. jobs: this repo's job records. Orphans are watchers of this
// repo (or of a repo directory that no longer exists) whose job is missing or terminal, or whose
// pid is not the job's recorded watcherPid. A live job's recorded watcher is never selected.
export function selectOrphanWatchers(procs, { repo, jobs, exists = () => true, selfPid = process.pid }) {
  const byId = new Map(jobs.map((j) => [j.id, j]));
  const out = [];
  for (const p of procs) {
    if (!Number.isInteger(p.pid) || p.pid <= 1 || p.pid === selfPid) continue;
    if (p.cwd !== repo && exists(p.cwd)) continue;
    const job = p.cwd === repo ? byId.get(p.jobId) : null;
    let why = null;
    if (!job) why = "job missing";
    else if (TERMINAL.has(job.status)) why = `job ${job.status}`;
    else if (Number(job.watcherPid) !== p.pid) why = "not the recorded watcher";
    if (why) out.push({ ...p, why });
  }
  return out;
}
