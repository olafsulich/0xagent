// Pure capped snapshot of a job. No herdr, no network, no process spawn, no filesystem.
// The CLI stats and reads, then passes already-clipped snippets in `files`.

export const DIGEST_MAX = 2400;
export const GOAL_MAX = 240;
export const WORKTREE_MAX = 120;
export const SUMMARY_MAX = 400;
export const NOTE_MAX = 160;
export const WORKER_MAX = 8;
export const EVIDENCE_MAX = 200;
export const DECISION_ROWS = 3;
export const DECISION_ROW_MAX = 160;
export const BLOCKING_MAX = 3;
export const STEER_MAX = 200;
export const CONTRACT_MAX = 500;
export const FILE_READ_MAX = 4096;
export const VERIFIER_JSON_MAX = 64 * 1024;

const ELLIPSIS = "\u2026";

export const CONTRACT = [
  "Contract: shared worktree.",
  "Do not implement.",
  "Do not push.",
  "Do not create a branch or worktree.",
  "Do not close panes.",
  "orka done sends the finish webhook.",
  "Do not run orka webhook or orka stop.",
  "A follow-up round must call orka done again.",
  "The verifier stays a fresh worker.",
  "Do not read the job JSON or verify.log into the turn.",
].join(" ");

if (CONTRACT.length > CONTRACT_MAX) {
  throw new Error(`digest contract is ${CONTRACT.length} characters; cap is ${CONTRACT_MAX}`);
}

// stateDir: .orka, or .orca in a repo from before the rename (the CLI passes it in files.stateDir).
export function capSuffix(id, stateDir = ".orka") {
  return `${ELLIPSIS} capped; full records stay in ${stateDir}/jobs/${id}/`;
}

export function steerText(digest, message) {
  return `${digest}\n\nOwner steer:\n${message}`;
}

function clipGoal(goal) {
  const raw = String(goal ?? "");
  const slice = raw.slice(0, 2000).replace(/\s+/g, " ").trim();
  if (!slice) return "goal: none";
  const moreBeyondSlice = raw.length > 2000;
  const mark = slice.search(/[.!?](?:\s|$)/);
  let sentence = mark === -1 ? slice : slice.slice(0, mark + 1);
  let cut = mark === -1 ? moreBeyondSlice || raw.trim().length > sentence.length : mark + 1 < slice.length || moreBeyondSlice;
  if (sentence.length > GOAL_MAX) {
    sentence = sentence.slice(0, GOAL_MAX);
    cut = true;
  }
  if (cut && !sentence.endsWith(ELLIPSIS)) sentence += ELLIPSIS;
  return `goal: ${sentence}`;
}

function capDisplay(text, max) {
  const s = String(text ?? "");
  if (s.length <= max) return s;
  if (max <= 1) return ELLIPSIS.slice(0, max);
  return s.slice(0, max - 1) + ELLIPSIS;
}

function summaryLine(job, files) {
  const has = files && Object.prototype.hasOwnProperty.call(files, "summary");
  const raw = has ? files.summary : job?.summary;
  const text = raw == null ? "" : String(raw).slice(0, SUMMARY_MAX).replace(/[\r\n]+/g, " ").trim();
  if (!text) return "summary: none";
  return `summary: ${text}`;
}

function noteLabel(files, name) {
  const notes = files?.notes;
  if (!notes || !Object.prototype.hasOwnProperty.call(notes, name) || notes[name] == null) return "note missing";
  const raw = String(notes[name]);
  return `note: ${raw.slice(0, NOTE_MAX).replace(/[\r\n]+/g, " ")}`;
}

// A builder's own gate run, from "gates" in results/<name>.json: [{cmd, ok, ownFailures, otherFailures}].
// The failure fields are file lists (or counts). null when the field is missing (a worker from before it).
export function workerGateSummary(gates) {
  if (!Array.isArray(gates) || !gates.length) return null;
  const n = (v) => (Array.isArray(v) ? v.length : Number.isFinite(Number(v)) ? Number(v) : 0);
  const parts = gates.slice(0, 6).map((g) => {
    const cmd = String(g?.cmd ?? "?").replace(/[\r\n]+/g, " ").slice(0, 40);
    if (g?.ok === true) return `${cmd} ok`;
    const own = n(g?.ownFailures);
    const other = n(g?.otherFailures);
    return `${cmd} RED (own ${own}, other ${other})`;
  });
  const ownRed = gates.some((g) => g?.ok !== true && n(g?.ownFailures) > 0);
  return `gates: ${parts.join(", ")}${ownRed ? "; own gates red: not done, steer it back" : ""}`;
}

function workerLines(job, files) {
  const workers = Array.isArray(job?.workers) ? job.workers.filter((w) => w && w.name != null && String(w.name) !== "") : [];
  if (!workers.length) return ["workers: none"];
  const lines = ["workers:"];
  for (const worker of workers.slice(0, WORKER_MAX)) {
    const name = String(worker.name).replace(/[\r\n]+/g, " ").slice(0, 40);
    const role = worker.role === "verifier" ? " role=verifier" : "";
    let ok = files?.ok?.[worker.name] === true ? "ok=true" : "ok not true";
    if (worker.role === "verifier") {
      // results/verifier.json carries `verdict`, not `ok`.
      const verdict = files?.verifier?.verdict ?? job?.verifier?.verdict;
      ok = verdict === "pass" || verdict === "fail" ? `verdict=${verdict}` : "verdict=none";
    }
    // name and role only. Never job.workers[].task.
    if (worker.handedOffTo) {
      const pct = Number.isFinite(worker.handoffPct) ? ` at ${Math.round(worker.handoffPct * 100)}%` : "";
      lines.push(`- ${name}${role} handed off${pct} to ${String(worker.handedOffTo).slice(0, 40)}, pane open`);
      continue;
    }
    lines.push(`- ${name}${role} ${ok} ${noteLabel(files, worker.name)}`);
    const gates = worker.role === "verifier" ? null : workerGateSummary(files?.gates?.[worker.name]);
    if (gates) lines.push(`  ${gates}`);
  }
  const extra = workers.length - WORKER_MAX;
  if (extra > 0) lines.push(`${extra} more workers in notes/`);
  return lines;
}

function blockingOf(parsed) {
  const list = parsed && Array.isArray(parsed.failures) ? parsed.failures : [];
  const out = [];
  for (const item of list) {
    if (out.length >= BLOCKING_MAX) break;
    if (typeof item === "string") {
      const check = item.trim().replace(/\s+/g, " ").slice(0, 80);
      if (!check) continue;
      out.push({ check, evidence: item.slice(0, EVIDENCE_MAX).replace(/[\r\n]+/g, " ") });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const check = String(item.check ?? item.name ?? "").trim().replace(/\s+/g, " ").slice(0, 120);
    if (!check) continue;
    const evidence = String(item.evidence ?? "").slice(0, EVIDENCE_MAX).replace(/[\r\n]+/g, " ");
    out.push({ check, evidence });
  }
  return out;
}

function skippedSize(files) {
  const v = files?.verifierSkipped;
  if (v == null || v === false) return null;
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "object") {
    const n = Number(v.bytes ?? v.size);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

export const NOT_RUN_MAX = 6;

// Checks the verifier did not run, from results/verifier.json: its "notRun" list plus every check
// whose outcome is "skipped" (reason = its notes, else "skipped"). Deduped by check name.
export function verifierNotRun(parsed) {
  if (!parsed || typeof parsed !== "object") return [];
  const out = [];
  const seen = new Set();
  const add = (check, reason) => {
    const name = String(check ?? "").trim().replace(/\s+/g, " ");
    if (!name || seen.has(name)) return;
    seen.add(name);
    out.push({ check: name, reason: String(reason ?? "").trim().replace(/[\r\n]+/g, " ") });
  };
  for (const c of Array.isArray(parsed.checks) ? parsed.checks : []) {
    if (c && typeof c === "object" && c.outcome === "skipped") add(c.check ?? c.name, c.notes || "skipped");
  }
  for (const n of Array.isArray(parsed.notRun) ? parsed.notRun : []) {
    if (typeof n === "string") add(n, "");
    else if (n && typeof n === "object") add(n.check ?? n.name, n.reason);
  }
  return out;
}

// "2 checks NOT run" / "1 check NOT run".
export function notRunCount(n) {
  return `${n} check${n === 1 ? "" : "s"} NOT run`;
}

function verifierLines(job, files) {
  const v = job?.verifier && typeof job.verifier === "object" ? job.verifier : {};
  const skipped = skippedSize(files);
  const parsed = skipped == null && files?.verifier && typeof files.verifier === "object" ? files.verifier : null;
  const verdict = v.verdict ?? parsed?.verdict ?? "none";
  const rounds = v.rounds ?? parsed?.round ?? parsed?.rounds ?? 0;
  // job.verifier.notRun (set by the CLI) wins; an older job falls back to results/verifier.json.
  const notRun = (Array.isArray(v.notRun) ? v.notRun : verifierNotRun(parsed)).filter((n) => n && String(n.check ?? "").trim());
  let line = `verifier: verdict=${verdict}${notRun.length ? ` (${notRunCount(notRun.length)})` : ""} rounds=${rounds}`;
  if (v.stall) {
    const checks = Array.isArray(v.stall.checks) ? v.stall.checks.map((c) => String(c).replace(/[\r\n]+/g, " ")) : [];
    line += ` stall=${checks.join(", ")}`;
  }
  const out = [line];
  for (const n of notRun.slice(0, NOT_RUN_MAX)) {
    const reason = String(n.reason ?? "").replace(/[\r\n]+/g, " ").slice(0, EVIDENCE_MAX);
    out.push(`not run: ${String(n.check).replace(/[\r\n]+/g, " ").slice(0, 120)}${reason ? ` (${reason})` : ""}`);
  }
  if (notRun.length > NOT_RUN_MAX) out.push(`not run: ${notRun.length - NOT_RUN_MAX} more`);
  if (skipped != null) {
    out.push(`results/verifier.json is ${skipped} bytes; not inlined`);
    return out;
  }
  for (const item of blockingOf(parsed)) out.push(`blocking: ${item.check}: ${item.evidence}`);
  if (parsed) out.push(`warnings: ${Array.isArray(parsed.warnings) ? parsed.warnings.length : 0}`);
  return out;
}

// The latest static gate round (orka worker --role verifier runs it first), with the blocking output.
function gateLines(job) {
  const g = Array.isArray(job?.gates?.history) ? job.gates.history.at(-1) : null;
  if (!g) return [];
  const skippedGates = (Array.isArray(g.skipped) ? g.skipped : []).map((s) => String(s?.gate ?? "").trim()).filter(Boolean);
  const extra = [g.warnings?.length ? `pre-existing: ${g.warnings.join(", ")}` : "", g.accept ? `acceptance ${g.accept.status}` : "", skippedGates.length ? `skipped: ${skippedGates.join(", ")}` : ""].filter(Boolean).join("; ");
  const out = [`gates: round ${g.round} ${g.verdict}${g.failing?.length ? ` blocking=${g.failing.join(", ")}` : ""}${extra ? ` (${extra})` : ""}${g.verdict === "fail" ? "; no verifier started, route to the owning builder" : ""}`];
  for (const e of Array.isArray(g.evidence) ? g.evidence : []) out.push(`gate ${e.gate}: \`${e.command}\` exit ${e.exit}: ${String(e.tail || "").split("\n").slice(-6).join(" | ").slice(-400)}`);
  return out;
}

// Steers still in an inbox (orka steer writes steer/inbox/<target>/; hooks and the watcher deliver them).
function inboxLines(job) {
  const counts = job?.inboxPending && typeof job.inboxPending === "object" ? Object.entries(job.inboxPending) : [];
  const total = counts.reduce((n, [, c]) => n + Number(c || 0), 0);
  return total ? [`steer inbox: ${total} undelivered (${counts.map(([t, c]) => `${t} ${c}`).join(", ")})`] : [];
}

// The last orka doctor run (on a blocked verdict, a pane that did not start, or by hand).
function doctorLines(job, files) {
  const d = job?.doctor && typeof job.doctor === "object" ? job.doctor : null;
  const out = [];
  const blocked = files?.verifier && typeof files.verifier === "object" && files.verifier.verdict === "blocked" ? files.verifier.blocked : null;
  if (blocked) out.push(`verifier blocked (environment, not code; do not route to builders): ${String(typeof blocked === "object" ? `${blocked.reason || ""}${blocked.evidence ? `: ${blocked.evidence}` : ""}` : blocked).replace(/[\r\n]+/g, " ").slice(0, 300)}`);
  if (!d) return out;
  out.push(`doctor (${String(d.why || "").slice(0, 120)}): ${d.ok ? "ok" : `failed: ${(d.failed || []).join(", ")}`}${d.warnings?.length ? `; warnings: ${d.warnings.join(", ")}` : ""}`);
  for (const f of (d.fixes || []).slice(0, 4)) out.push(`  fix ${String(f).replace(/[\r\n]+/g, " ").slice(0, 200)}`);
  return out;
}

function lastSteerLine(job) {
  const steers = Array.isArray(job?.steers) ? job.steers : [];
  if (!steers.length) return "last steer: none";
  const last = steers[steers.length - 1];
  const raw = String(last?.message ?? "");
  const failed = last?.delivery === "failed" ? " DELIVERY FAILED: steer never started the agent; re-send it" : "";
  return `last steer: ${raw.slice(0, STEER_MAX).replace(/[\r\n]+/g, " ")} (${steers.length - 1} earlier)${failed}`;
}

function leadDeliveryLines(job) {
  if (job?.leadDelivery !== "failed") return [];
  const why = String(job.stopReason || "orchestrator prompt never started the agent").replace(/[\r\n]+/g, " ");
  return [`orchestrator: DELIVERY FAILED: ${capDisplay(why, EVIDENCE_MAX)}`];
}

function decisionLines(files) {
  const d = files?.decisions;
  if (!d || !Array.isArray(d.rows) || !d.rows.length) return [];
  const out = [`decisions: ${d.count} (last ${Math.min(d.rows.length, DECISION_ROWS)})`];
  for (const row of d.rows.slice(-DECISION_ROWS)) {
    const [ts = "", phase = "", decision = "", , , result = ""] = String(row).split("\t");
    const text = `${ts.slice(0, 16)} ${phase}: ${decision}${result ? ` -> ${result}` : ""}`.replace(/[\r\n]+/g, " ");
    out.push(`- ${capDisplay(text, DECISION_ROW_MAX)}`);
  }
  return out;
}

function applyCap(text, id, stateDir) {
  if (text.length <= DIGEST_MAX) return text;
  const suffix = capSuffix(id, stateDir);
  if (suffix.length >= DIGEST_MAX) return suffix.slice(suffix.length - DIGEST_MAX);
  return text.slice(0, DIGEST_MAX - suffix.length) + suffix;
}

// orka approve means two things, by status: name which one applies.
function statusLine(job, id) {
  const status = job?.status || "unknown";
  if (status === "awaiting-direction") return `status: ${status} (orka approve ${id} approves the plan; orka steer revises it)`;
  if (status !== "review") return `status: ${status}`;
  const round = Number(job?.round) > 1 ? Number(job.round) : 1;
  if (job?.signoff && Number(job.signoff.round) === round) return `status: review, signed off by Olaf: run orka done ${id}`;
  return `status: review (waiting for Olaf: orka approve ${id} signs off the result, orka steer requests changes; orka done refuses until then)`;
}

export function renderDigest(job, files = {}) {
  const id = String(job?.id ?? "");
  const round = Number(job?.round);
  const lines = [
    `Orka digest for ${id} (capped snapshot, not the job file).`,
    statusLine(job, id),
  ];
  if (Number.isInteger(round) && round > 1) lines.push(`round: ${round}`);
  // A job without a branch predates orka, so its branch is orca/<id>.
  lines.push(`branch: ${job?.branch || (id ? `orca/${id}` : "unknown")}`);
  if (job?.keep === true) lines.push("keep: true");
  if (job?.wake) lines.push(`wake: ${capDisplay(String(job.wake), WORKTREE_MAX)}`);
  if (job?.wakeFile) lines.push(`wake-file: ${capDisplay(String(job.wakeFile), WORKTREE_MAX)}`);
  lines.push(clipGoal(job?.goal));
  lines.push(`worktree: ${job?.worktree ? capDisplay(String(job.worktree), WORKTREE_MAX) : "(not created)"}`);
  lines.push(summaryLine(job, files));
  lines.push(...leadDeliveryLines(job));
  lines.push(...workerLines(job, files));
  lines.push(...verifierLines(job, files));
  lines.push(...gateLines(job));
  lines.push(...doctorLines(job, files));
  lines.push(lastSteerLine(job));
  lines.push(...inboxLines(job));
  lines.push(...decisionLines(files));
  lines.push(CONTRACT);
  return applyCap(lines.join("\n"), id, files.stateDir);
}
