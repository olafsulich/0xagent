# Layout and trust

## Layout

Workers share the job worktree. They do not get sibling checkouts. Concurrent edits can clash; keep tasks from touching the same files. Sibling worktrees are later, if a job needs them. The orchestrator does not edit this worktree: its pane runs `lib/orchestrator-guard.mjs` and refuses Edit/Write there ([autonomy.md](autonomy.md#orchestrator-guard)).

```text
<repo>/.0xagent/config.json             local mark (gitignored)
<repo>/.0xagent/jobs/<id>.json          job record
<repo>/.0xagent/jobs/<id>.finish.json   finish-wake attempts (no secrets)
<repo>/.0xagent/jobs/<id>/              results/, notes/, summary.txt, verify.log
<repo>/.0xagent/worktrees/<id>/         linked worktree, branch 0xagent/<id>
<worktree>/0xagent.verify.json          optional browser checks (commit this; not under .0xagent/)
<repo>/.0xagent/secrets/finish-webhook.env
```

An old `.orka/` or `.orca/` (from before the rename) is not read. See [rename.md](rename.md) to move one over.

`init` appends `.0xagent/` to the repo `.gitignore` if it is missing. Commit that line if you share the repo. Do not commit `.0xagent/`.

Commands resolve the primary checkout from the current directory, including from a job worktree (`git rev-parse --git-common-dir`). Pass `--cwd <repo>` from anywhere else.

## Claude's folder trust

Claude Code asks once per repo whether it trusts the folder, and keeps the answer in `~/.claude.json` per repo root; job worktrees inherit it. In a repo Claude has not trusted, every claude pane stops on that dialog. `0xagent run`, `0xagent worker` and a handoff successor read the pane after the start. When it shows the dialog, they fail at once with the repo path and the one-time fix: `cd <repo> && claude`, choose "Yes, I trust this folder", then `/exit`, and run the 0xagent command again. 0xagent never answers the dialog and never retries into it (a retry used to end in a misleading `agent name ... already used ... status=Blocked`; when herdr still says that, 0xagent explains it is a blocked dialog, not a name clash). Pi panes have no such dialog.

## Trust

0xagent does not mark a job `done` when the agent goes idle. The summary file is the completion note; `status` stays `running` until the orchestrator runs `0xagent review <id>`, then `review` until you sign off with `0xagent approve <id>` and the orchestrator runs `0xagent done <id>` (or you `stop` it). See [review.md](review.md). A failed `run` leaves the worktree in place and marks the job `failed`. `0xagent done` removes a done job's worktree and keeps the branch (see [cleanup.md](cleanup.md#worktrees-of-done-jobs)); `node_modules` in a worktree is a symlink to the main checkout's, except in a workspace repo, which gets its own install or `worktreeSetup` (see [cleanup.md](cleanup.md#shared-dependencies)). Done, failed, and stopped marks can all POST the finish wake. Look at the branch before you merge. The worktree is not a sandbox.
