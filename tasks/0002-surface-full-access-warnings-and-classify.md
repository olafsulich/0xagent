# Surface full-access warnings and classify T3 permission-prompt stalls

Status: done
Created: 2026-12-17
Updated: 2026-12-18
Owner: 0xagent:r20261217234511075fl5a

## Problem
On headless T3 runs (e.g. `ai-course` `tasks/0106`, run `r20261217194100649kupy`), missing `~/.local/state/0xagent-t3/full-access.json` causes `pickCredential()` (`src/t3/cli.mjs`) to silently fall back to `approval-required`. Under `approval-required` (Claude Code `permissionMode: "default"`), sensitive-path reads like `~/.claude/projects/.../tool-results/...` override worktree `.claude/settings.local.json` allowlists and `PreToolUse` hooks, deadlocking the run on a T3 permission prompt. `0xagent` currently ignores `pickCredential().warning` and only posts a generic `needs-input` stall alert after 15 minutes (`STALL_MS`).

## Scope
1. **Surface missing/expiring `full-access` credential warnings:**
   - Wire up `pickCredential()` status/warning/expiry metadata (`src/t3/cli.mjs`, `src/runtime.ts`) instead of discarding `warning`.
   - Show T3 credential ceiling and expiry (or missing/expired warning pointing to `0xagent t3 login`) in `0xagent status`.
   - Post a deduplicated inbox warning when `full-access.json` is missing, expired, or nearing expiry (e.g. within 5 days) so runs do not silently degrade to `approval-required`.
2. **Classify T3 permission-prompt stalls explicitly and alert faster:**
   - When a T3 run is in `needs-input` (`pendingRequestCount > 0`), distinguish an interactive T3 permission prompt (`pendingRequestCount > 0` with empty `t3_pending_request` `list`) from a normal `user_input` question.
   - Report it explicitly as a T3 permission prompt in `0xagent status`, events, and the inbox alert (including a remediation hint to run `0xagent t3 login` if running under `approval-required`).
   - Alert faster than the 15-minute `STALL_MS` for T3 permission-prompt stalls (e.g. ~2 minutes, deduplicated per run/stall) since headless runs cannot self-recover from them.

## Out of Scope
- Do not add a `PermissionRequest` hook or a T3 internal WS RPC `approve` command.
- Do not touch the `t3-code` systemd service or `:3773`.

## Verification
- Unit tests for credential ceiling/expiry/warning surfacing and inbox deduplication.
- Unit tests for permission-prompt classification (`pendingRequestCount > 0` + empty `t3_pending_request list`) vs regular `user_input`, faster alert threshold, and deduplication.
- All tests green and `0xagent template lint` clean.

## Notes

PR https://github.com/olafsulich/0xagent/pull/6 (tier extends: New user-visible behaviour (status output, inbox warnings, faster stall alerts) and a changed status --json shape on existing runtime/watcher code; reversible, no data or external contract change.).

## Result

PR #6 merged

PR: https://github.com/olafsulich/0xagent/pull/6
