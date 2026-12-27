# Phase 1 PR #1: declarative merge policy + pinned, logged merge controls (generic

Status: done
Created: 2026-12-27
Updated: 2026-12-27
Owner: 0xagent:r20261227165302759peim

## What

Phase 1 PR #1: declarative merge policy + pinned, logged merge controls (generic engine only).

Goal: 0xagent decides and performs merges by a declarative policy from the repo's 0xagent.json, every merge it makes is pinned to the reviewed head SHA, a clean target-branch merge-in keeps review coverage, and there is a logged manual override and a hold. One cohesive change on one task branch.

HARD BOUNDARY: the core stays a lean, fully generic orchestration engine. Zero hardcoding of any project's specifics: no branch names (dev/main), no file names (FEATURES.md), no migrations, nightly, tasks:check, lock files or product-copy categories anywhere in src/ or templates. Everything repo-specific is declared in 0xagent.json. Defaults must keep today's behaviour exactly (merge: composes auto, extends human, oneWayDoor human).

Scope:
1. Config schema (src/config.ts). Today merge is Record<Tier, MergeRule> and validate() rejects merge.oneWayDoor !== "human". Add optional declarative rules scoped by target-branch pattern and file-path globs, e.g. a list of rules { branch?: glob, paths?: globs[], tier?: tier, rule: auto|auto-after-review|human } (exact shape is the lead's call, keep it small and documented in docs/design or README). A repo must be able to say: on one target branch, some one-way-door path globs stay human while other one-way-door paths become auto-after-review, and another target branch stays human for everything. Define precedence clearly (most specific / last match / human wins on conflict; pick one, document and test it). Validate the new shape. Reuse the existing glob matcher (claimed/globToRegExp in src/runs.ts). The PR's target branch must be read from the forge (add baseRefName to the gh pr view fields in src/forge.ts; PrState has no base today). Keep backward compatibility with the flat merge map.
2. Pin merges (src/forge.ts merge(), src/pipeline.ts checkPrs auto-merge ~line 377). forge.merge(worktree, number) currently runs gh pr merge <n> --merge. Pass the head SHA that was checked and call gh pr merge <n> --merge --match-head-commit <sha>. If the head moved, the merge must fail rather than merge an unchecked commit. Record the merged SHA in the event.
3. Clean target-branch merge-in keeps coverage. A review PASS is stored per head (Review.sha in PrRecord, reviewAt() compares sha === head). When the head moved only because the target branch was merged in, treat the new HEAD as covered by a prior PASS on <reviewedSha> only if HEAD's git tree equals the tree of an automatic merge of <reviewedSha> with the current target branch (e.g. git merge-tree --write-tree <reviewedSha> <target>, compare tree ids; a conflicted auto-merge means not covered). Any hand-resolved conflict or extra code change changes the tree, invalidates coverage and needs a fresh review. Fetch the target ref as needed; never rely on a stale local branch.
4. Logged manual override: 0xagent merge <pr> --reviewed <sha> --reason "<why>" (src/cli.ts, and the MCP tool list in src/mcp.ts if commands are mirrored there). It checks that <sha> is the PR's current head (full or unambiguous prefix, resolve to full SHA), that CI is green (same green rules as checkPrs, including the no-CI grace), and that the PR is mergeable, then merges with --match-head-commit <sha>. It appends an audit event in .0xagent/events.jsonl with PR, SHA, reason, caller (door/run/cli, from the existing Starter info) and time. Refuse with a clear message and non-zero exit when a check fails. A hold (below) blocks it unless explicitly released, or require an explicit flag; decide and document.
5. Hold: 0xagent hold <task|pr> [--reason "..."] and 0xagent unhold <task|pr>, stored in .0xagent state (e.g. on the PrRecord or a small holds file), logged as events. While held, checkPrs never auto-merges the PR even when CI and review are green; unhold restores normal policy. Surface held PRs in 0xagent status.

Done when:
- Unit tests cover: branch/path policy matching and precedence, including the backward-compatible defaults; forge merge invoked with --match-head-commit <sha>; clean merge-in tree equals auto-merge (covered) vs hand-edited/conflict-resolved delta (not covered); 0xagent merge override success, refusal cases and audit log entry; hold blocks auto-merge and unhold releases it.
- Full test suite (npm test) and 0xagent template lint are green.
- grep of src/ and templates/ shows no project-specific branch, file or category names added.
- Do not merge to main; merging follows the risk tier and waits for Olaf where the tier requires it.

## Done when

- (the lead turns this into an agreement first)

## Notes

PR https://github.com/olafsulich/0xagent/pull/13 (tier oneWayDoor: Loosens the invariant that oneWayDoor merges are always human and changes merge authority (the factory's trust boundary); Olaf should merge.).
PR https://github.com/olafsulich/0xagent/pull/13 (tier oneWayDoor: Loosens the invariant that oneWayDoor merges are always human and changes merge authority (the factory's trust boundary); Olaf should merge.).

## Result

PR #13 merged

PR: https://github.com/olafsulich/0xagent/pull/13
