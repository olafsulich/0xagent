// Checks ratchet: during a verifier round the checks file (0xagent.verify.json, or the "verify" path)
// may grow, never shrink or loosen. 0xagent snapshots the file when the round starts and compares the
// file at fold time with ratchet(before, after). Pure: no I/O.
//
// Rules:
// - before missing (null/undefined) -> ok: the verifier may author the file.
// - before present, after missing, empty or (JSON) unparseable -> block.
// - JSON: every step of before.steps must still be in after.steps, in order (a subsequence). A kept
//   object step may be strictly tighter: same keys, same non-string values, each *Includes / includes
//   matcher containing the old string; every other string (selectors, urls) must be equal.
// - script (non-JSON) file: any content change blocks. No line rule is sound for a script (an added
//   "exit 0" or "true" anywhere can turn every check into a pass), so a verifier may author a new
//   script checks file but never edit an existing one; it extends a JSON checks file instead.

const MAX_PROBLEMS = 5;
const SNIPPET = 160;

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  if (isPlainObject(a)) {
    if (!isPlainObject(b)) return false;
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]));
  }
  return false;
}

// A string matcher key whose value only has to be contained: includes, titleIncludes, urlIncludes, ...
const isIncludesKey = (k) => /includes$/i.test(k);

// newStep keeps oldStep: equal, or an object step that asserts strictly more.
export function keeps(oldStep, newStep) {
  if (deepEqual(oldStep, newStep)) return true;
  if (!isPlainObject(oldStep) || !isPlainObject(newStep)) return false;
  const ko = Object.keys(oldStep).sort();
  const kn = Object.keys(newStep).sort();
  if (!deepEqual(ko, kn)) return false;
  return ko.every((k) => {
    const o = oldStep[k];
    const n = newStep[k];
    if (typeof o === "string" && typeof n === "string" && isIncludesKey(k)) return n.includes(o);
    return deepEqual(o, n);
  });
}

function stepsOf(text) {
  let data;
  try {
    data = JSON.parse(String(text).replace(/^﻿/, ""));
  } catch {
    return null;
  }
  if (Array.isArray(data)) return data;
  if (isPlainObject(data) && Array.isArray(data.steps)) return data.steps;
  return null;
}

const snippet = (v) => {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.length > SNIPPET ? `${s.slice(0, SNIPPET)}...` : s;
};

// Indexes of before items with no match in after, keeping order (greedy earliest match is optimal
// for a subsequence test with a per-pair predicate).
function missing(before, after, match) {
  const out = [];
  let j = 0;
  for (let i = 0; i < before.length; i++) {
    let k = j;
    while (k < after.length && !match(before[i], after[k])) k++;
    if (k < after.length) j = k + 1;
    else out.push(i);
  }
  return out;
}

function finish(problems) {
  if (!problems.length) return { ok: true };
  const shown = problems.slice(0, MAX_PROBLEMS);
  if (problems.length > MAX_PROBLEMS) shown.push(`${problems.length - MAX_PROBLEMS} more`);
  return { ok: false, problems: shown };
}

// format: "json" or "script"; default: json when before parses as a steps file, else script.
export function ratchet(beforeText, afterText, { format } = {}) {
  if (beforeText == null) return { ok: true };
  const before = String(beforeText);
  if (!before.trim()) return { ok: true };
  if (afterText == null) return { ok: false, problems: ["checks file deleted"] };
  const after = String(afterText);
  if (!after.trim()) return { ok: false, problems: ["checks file emptied"] };
  const beforeSteps = format === "script" ? null : stepsOf(before);
  if (format === "json" || beforeSteps) {
    // A before file that is not valid JSON had nothing 0xagent could run; treat it as a script.
    if (!beforeSteps) return scriptRatchet(before, after);
    const afterSteps = stepsOf(after);
    if (!afterSteps) return { ok: false, problems: ["checks file is no longer a valid steps file (unparseable JSON or no steps array)"] };
    const problems = [];
    if (afterSteps.length < beforeSteps.length) problems.push(`fewer steps: ${beforeSteps.length} before, ${afterSteps.length} after`);
    for (const i of missing(beforeSteps, afterSteps, keeps)) problems.push(`step ${i + 1} dropped or loosened: ${snippet(beforeSteps[i])}`);
    return finish(problems);
  }
  return scriptRatchet(before, after);
}

export const SCRIPT_CHANGED = "script checks file changed; a verifier may not edit a script checks file, only extend a JSON checks file";

function scriptRatchet(before, after) {
  return before === after ? { ok: true } : { ok: false, problems: [SCRIPT_CHANGED] };
}
