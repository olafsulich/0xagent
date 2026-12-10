// Harness-sent finish wake (Limen's completion wake): when a worker's or the verifier's turn has
// ended and its result file exists, 0xagent itself prompts the current orchestrator pane with a short,
// bounded message. The full result stays on disk. One wake per result file: the key is the worker
// name plus the file's mtime and size, so a rewritten result (a new round) wakes again.
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { notRunCount, verifierNotRun } from "./digest.mjs";

export const RESULT_LINES = 15;
export const RESULT_CHARS = 1200;
export const COMMIT_LINES = 10;

export function wakeKey(name, path) {
  try {
    const st = statSync(path);
    return st.size ? `${name}|${Math.round(st.mtimeMs)}|${st.size}` : null;
  } catch {
    return null;
  }
}

// First 15 lines, then 1200 characters; clipped text says where the rest is.
export function excerpt(text, path) {
  const raw = String(text ?? "").trim();
  let out = raw.split("\n").slice(0, RESULT_LINES).join("\n");
  if (out.length > RESULT_CHARS) out = out.slice(0, RESULT_CHARS);
  return out.length < raw.length ? `${out}\n... (full text in ${path})` : out;
}

// What the result file says, as { state, text }. A builder writes {"ok","result"}, the verifier
// {"verdict","summary","failures"}. Anything else is shown raw.
export function readResult(raw) {
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return { state: "unreadable result", text: String(raw ?? "") };
  }
  if (data && typeof data === "object" && "verdict" in data) {
    const failures = Array.isArray(data.failures) ? data.failures.length : 0;
    const notRun = verifierNotRun(data).map((n) => n.check);
    const skipped = notRun.length ? `, ${notRunCount(notRun.length)}: ${notRun.join(", ")}` : "";
    return { state: `verdict ${data.verdict}${failures ? `, ${failures} blocking failure(s)` : ""}${skipped}`, text: String(data.summary ?? "") };
  }
  if (data && typeof data === "object" && "ok" in data) return { state: data.ok === true ? "ok" : "not ok", text: String(data.result ?? "") };
  return { state: "result written", text: JSON.stringify(data) };
}

export function wakeText({ jobId, worker, role, state, text, path, commits, undelivered }) {
  const commitLines = commits == null ? [] : commits.length ? [`Commits:`, ...commits.slice(0, COMMIT_LINES)] : [`Commits: none`];
  return [
    `0xagent wake: ${role === "verifier" ? "verifier" : "worker"} ${worker} finished (${state}).`,
    ...commitLines,
    `Result:`,
    excerpt(text, path) || "(empty)",
    `Full result: ${path}${undelivered ? `. Undelivered steers in the inbox: ${undelivered}` : ""}.`,
    `Run 0xagent digest ${jobId} before you route or start the next step.`,
  ].join("\n");
}

// The steer-after-result gap: a worker whose result is already woken (wakeKey above) and that was steered
// AFTER the file was written must wake the orchestrator again if it ends without rewriting it. Returns the
// ISO time of the newest steer to this worker that is later than the result file, or "". Sources: job.steers
// (failed deliveries do not count) and the files in steer/delivered/<worker>/. A rewritten result is newer
// than the steer, so it returns "" and only the normal finish wake applies.
export function steerAfterResult(job, worker, resultPath, jobDir) {
  let mtime;
  try {
    mtime = statSync(resultPath).mtimeMs;
  } catch {
    return "";
  }
  let best = 0;
  for (const s of job?.steers || []) {
    if (s?.to !== worker || s.delivery === "failed") continue;
    const t = Date.parse(s.at || "");
    if (Number.isFinite(t) && t > mtime && t > best) best = t;
  }
  if (jobDir) {
    const dir = join(jobDir, "steer", "delivered", worker);
    try {
      for (const f of readdirSync(dir)) {
        const t = statSync(join(dir, f)).mtimeMs;
        if (t > mtime && t > best) best = t;
      }
    } catch {}
  }
  return best ? new Date(best).toISOString() : "";
}

// True when that steer has not been woken yet (one gap wake per steer).
export const afterSteerPending = (job, worker, steerAt) => Boolean(steerAt) && Date.parse(job?.wakes?.afterSteer?.[worker]?.steerAt || "") !== Date.parse(steerAt);

export const afterSteerText = ({ jobId, worker, why }) => `0xagent wake: worker ${worker} ended after a steer without a new result (${why}).\nNudge it with 0xagent steer, or run 0xagent digest ${jobId}.`;

// The stale-working gap (ai-course job 0003, builder-2): a worker wrote its result and ended its turn, but the
// backend kept reporting "working" because a background shell it started was still running ("1 shell still
// running"). wakeTick treats working as "waiting", so the wake never came. A result file that has not changed
// for settleMs while the pane still says working is a finished worker: wake once; a later rewrite is a new key.
// Only "working" counts: a blocked pane is a real question and keeps its needs-input path.
export const STALE_WORKING_MS = 5 * 60 * 1000;

export function staleWorking({ status, resultPath, now = Date.now(), settleMs = STALE_WORKING_MS }) {
  if (status !== "working") return false;
  try {
    const st = statSync(resultPath);
    return st.size > 0 && now - st.mtimeMs >= settleMs;
  } catch {
    return false;
  }
}
