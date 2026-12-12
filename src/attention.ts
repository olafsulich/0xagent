// The attention router (docs/design/factory.md §7, §7a). Rules decide what must reach Olaf and what
// never does; the decision model (src/decider.ts) only decides what the rules leave open.
import type { Tier } from "./config.ts";

export type Route = "now" | "digest" | "log";
export interface Routed { route: Route; why: string; open?: boolean } // open: no rule settled it; the decision model may

// Mechanics: the lead's business, never Olaf's.
const NEVER = new Set([
  "worker.finished", "verifier.failed", "check.failed", "ci.flaked", "retry", "handoff", "queue.wait",
  "run.starting", "run.working", "run.queued", "run.done", "run.failed", "run.stopped", "run.needs-input",
]);

export interface QuestionFacts {
  tier?: Tier;
  touchesOneWayDoorPaths?: boolean;
  changesDecided?: boolean; // VISION.md, an Accepted ADR, or a spec's acceptance
  needsAuthority?: boolean; // credentials, money, an external account
  overruledBefore?: boolean; // Olaf already answered this differently
  reversible?: boolean;
}

export function routeQuestion(f: QuestionFacts): Routed {
  if (f.tier === "oneWayDoor" || f.touchesOneWayDoorPaths) return { route: "now", why: "one-way door" };
  if (f.changesDecided) return { route: "now", why: "changes the vision, an accepted ADR or a spec's acceptance" };
  if (f.needsAuthority) return { route: "now", why: "needs credentials, money or an external account" };
  if (f.overruledBefore) return { route: "now", why: "Olaf answered a question like this differently before" };
  // Without the decision model, an unmatched question goes to Olaf: the lead has already tried to
  // answer it from the project's documents before raising it.
  return { route: "now", why: "no rule settles it", open: true };
}

export function routeEvent(type: string, data: Record<string, unknown> = {}): Routed {
  if (NEVER.has(type)) return { route: "log", why: "mechanics: handled by the lead" };
  if (type === "task.outcome") return data.quiet === true ? { route: "log", why: "a scheduled task with nothing to report" } : { route: "now", why: "one message per task, when it ends" };
  if (type === "merge.auto") return { route: "digest", why: "auto-merged by the tier's merge rule" };
  if (type === "decided.for.you") return { route: "digest", why: "the lead decided; Olaf can overrule" };
  if (type === "review.failed.twice" || type === "stall" || type === "budget.exhausted") return { route: "now", why: type };
  return { route: "log", why: "no rule asks for attention" };
}
