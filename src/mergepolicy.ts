// The merge policy (docs/design/phase-1.md, "Declarative merge policy"): which rule governs one PR.
// Pure: the repo's 0xagent.json says everything; nothing here knows a branch, a file or a category.
import type { MergeRule, MergeRuleEntry, ProjectConfig, Tier } from "./config.ts";
import { globToRegExp } from "./runs.ts";

const STRICT: MergeRule[] = ["auto", "auto-after-review", "human"]; // loosest first

const matches = (globs: string[], text: string): boolean => globs.some((g) => globToRegExp(g).test(text));

// The rule for one file (or, with no file, for the PR as a whole): the last mergeRules entry whose keys all
// match wins; no match falls back to the flat merge[tier]. An entry with `paths` needs a file to match.
function ruleForFile(project: Pick<ProjectConfig, "merge" | "mergeRules">, tier: Tier, base: string, file: string | undefined): MergeRule {
  const rules: MergeRuleEntry[] = project.mergeRules ?? [];
  for (let i = rules.length - 1; i >= 0; i--) {
    const r = rules[i];
    if (r.branch !== undefined && !matches([r.branch], base)) continue;
    if (r.tier !== undefined && r.tier !== tier) continue;
    if (r.paths !== undefined && (file === undefined || !matches(r.paths, file))) continue;
    return r.rule;
  }
  return project.merge[tier];
}

// The PR's rule is the strictest across its files (human > auto-after-review > auto). A PR with no files
// is judged by the rules that name no paths.
export function mergeRuleFor(project: Pick<ProjectConfig, "merge" | "mergeRules">, pr: { tier: Tier; base: string; files: string[] }): MergeRule {
  if (!pr.files.length) return ruleForFile(project, pr.tier, pr.base, undefined);
  let worst = 0;
  for (const f of pr.files) worst = Math.max(worst, STRICT.indexOf(ruleForFile(project, pr.tier, pr.base, f)));
  return STRICT[worst];
}
