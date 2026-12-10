# 0xagent phase 1: plan

Started 2026-12-11. Design: [factory.md](factory.md). Phase 1 = core + T3 + local tasks. **Exit: three ai-course tasks merged through 0xagent, with at most one message to the front door per task plus real asks.**

The new code lives in `src/` (TypeScript, run directly by Node 24's type stripping, zero runtime dependencies). The old CLI (`bin/`, `lib/`) keeps running until the exit test passes; then `bin/0xagent` switches to `src/cli.ts` and the old code is deleted.

## Milestones

| # | Milestone | Done when |
|---|---|---|
| M1 ✅ | **Foundation, no agents:** paths and atomic files, config + model resolution, templates + prompt layers (`template list/show/lint`), the store (runs, events, asks), the version stamp, local task source (six calls, commits to `main` with an outbox), rules-only attention router, CLI skeleton | unit tests pass; `0xagent template show lead` prints an assembled prompt; `ask`/`answer` round-trip on a scratch repo |
| M2 | **T3 runtime:** a session per Worker with provider + model from config, built-in subagents denied, Gate / Steering / Finish-check hooks, run state from T3 events, resources tagged per run, `sweep`, memory-gated start | a scratch task spawns a lead and a builder on T3, both end, nothing is left running |
| M3 | **Pipeline:** `task new` → lead; lead tools `spawn`, `claim`, `ask`, `tell`, `pr`; verifier with `independent` model; PR body = aggregated report; merge policy by tier; done on merge | a composes-tier ai-course task goes from `tasks/NNNN` to a merged PR without a message to Olaf |
| M4 | **T3 front door:** `0xagent mcp` (task new/status/steer, asks, answer), delivery to the last-used door, pending asks injected at session start, `capabilities` + pushed awareness | Olaf runs a task from a T3 session and answers an ask there |

## Decisions taken while building

- **Config is JSON, not YAML** (`0xagent.json` in the repo, `config.json` in `~/.config/0xagent/`), with `//` comments allowed. YAML needs a parser dependency; JSON does not. The design's examples translate one to one.
- **Template format** is the same as ai-course task files: an H1, `Key: value` header lines, then the body. No YAML front matter.
- **Project overrides live in a committed `0xagent/` folder** (`0xagent/principles.md`, `0xagent/templates/<name>.md`), not in `.0xagent/`, which is gitignored run state. Search order: project, then user (`~/.config/0xagent/`), then built-in. An override replaces the whole template.
- **`Grants` is separate from `Can`.** A lead cannot edit product files but must start builders that do, so narrowing compares a child's `Can` and `Grants` with the parent's `Grants`.
- **Without the decision model (phase 1), an unmatched question goes to Olaf.** The lead's template tells it to answer from the project's documents first, so what reaches Olaf has already been filtered once.
- **Delivery in M1 is `.0xagent/inbox.jsonl`.** Front-door adapters read it in M4.
