# The path floor counts only the task's own diff, not main merged into the branch

Status: draft
Created: 2026-12-20
Updated: 2026-12-20

In agentic-engineers, PRs whose own files match no one-way-door glob are raised to oneWayDoor by the path floor (seen 2026-12-19/20 on almost every PR: #177, #179, #202 ...). The 0098 and 0227 leads report the floor counts files that came in by merging origin/main (the merge-base is taken against the stale local main checkout, ~hundreds of commits behind). Compute the path floor on git diff origin/main...HEAD after a fetch, never against the local main ref. Test: a branch that merged main and touches only non-door paths stays at its declared tier.
