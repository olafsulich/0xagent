# A PR must not read green without its pull_request workflow's check

Status: draft
Created: 2026-12-19
Updated: 2026-12-19

## What

A PR whose repository has a `pull_request` workflow must not read green in 0xagent without that workflow's check on its head.

Today 0xagent reads `statusCheckRollup` and, when a head has no check at all, treats it as green after 15 minutes. In agentic-engineers (ADR 0033, `docs/contributing/local-gate.md` "Known risk") that happens when Actions does not start, the workflow is disabled, or the head commit carries `[skip ci]`; such a PR can then be merged with no gate run.

## Done when

- For a repo with a workflow triggered on `pull_request`, a head with no check from it reads as pending (not green), however long it waits, and the merge waits or asks Olaf.
- A repo with no `pull_request` workflow keeps today's behaviour.
- A test covers both cases.

Source: agentic-engineers task 0195 (follow-up to 0189, PR #172 review).
