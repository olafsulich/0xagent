// Review coverage across a clean merge-in of the target branch. A PASS stored at commit S covers a later
// head H only when H is S plus an automatic merge of the target and nothing else: S is an ancestor of H and
// H's tree equals the tree git builds by merging S with the target as it is now. A conflicted merge, a
// hand-resolved conflict or any extra change gives another tree, so the head needs its own review.
import { execFileSync } from "node:child_process";

const git = (cwd: string, args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const ok = (cwd: string, args: string[]): boolean => { try { git(cwd, args); return true; } catch { return false; } };

export interface Coverage { covered: boolean; why: string; target?: string }

// `base` is the target branch's name on origin. It is fetched fresh each time: a stale local branch would
// make a merge-in of today's target look like extra code.
export function coveredBy(cwd: string, reviewed: string, head: string, base: string): Coverage {
  if (reviewed === head) return { covered: true, why: "the review is at this head" };
  const have = (sha: string): boolean => ok(cwd, ["cat-file", "-e", `${sha}^{commit}`]);
  // A head pushed from elsewhere (a web "update branch") may not be here yet.
  if (!have(head) && !(ok(cwd, ["fetch", "--quiet", "origin", head]) && have(head))) return { covered: false, why: `head ${head.slice(0, 7)} is not available locally` };
  if (!have(reviewed)) return { covered: false, why: `reviewed commit ${reviewed.slice(0, 7)} is not available locally` };
  if (!ok(cwd, ["merge-base", "--is-ancestor", reviewed, head])) return { covered: false, why: `${reviewed.slice(0, 7)} is not an ancestor of ${head.slice(0, 7)}` };
  let target: string;
  try {
    git(cwd, ["fetch", "--quiet", "origin", base]);
    target = git(cwd, ["rev-parse", "--verify", "FETCH_HEAD^{commit}"]); // the commit just fetched, not a local branch
  } catch (e) { return { covered: false, why: `could not fetch ${base}: ${firstLine(e)}` }; }
  let merged: string;
  try { merged = git(cwd, ["merge-tree", "--write-tree", reviewed, target]).split("\n")[0]; }
  catch { return { covered: false, why: `merging ${base} into ${reviewed.slice(0, 7)} conflicts`, target }; }
  const tree = git(cwd, ["rev-parse", `${head}^{tree}`]);
  return merged === tree
    ? { covered: true, why: `${head.slice(0, 7)} is ${reviewed.slice(0, 7)} with ${base} merged in, nothing else`, target }
    : { covered: false, why: `${head.slice(0, 7)} differs from an automatic merge of ${base} into ${reviewed.slice(0, 7)}`, target };
}

const firstLine = (e: unknown): string => String((e as { stderr?: string }).stderr || (e as Error).message).trim().split("\n")[0];
