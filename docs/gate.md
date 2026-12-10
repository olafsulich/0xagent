# Direction gate

For a new feature, the orchestrator plans first and waits for Olaf's direction before any builder starts. One cheap pause before building costs less than rounds of rework on the wrong approach.

## When it is on

On by default for `--playbook feature` (the default). Off, with the reason stored on `job.gate`:

| case | reason |
| --- | --- |
| `0xagent new --no-gate` (or `0xagent run --no-gate` on a queued job) | `--no-gate` |
| `--playbook bug-fix`, `investigation` or `hillclimb` | `playbook <name>` |
| `0xagent new --spec` whose spec header says `Kind: bugfix`, `fix` or `trivial` | `spec: Kind: ...` |
| title starts with fix, bug, bugfix, hotfix, typo or trivial | `intake: title names a fix or trivial change` |
| a goal line `Kind: bugfix`, `Kind: fix` or `Kind: trivial` | `intake: Kind: ...` |

Jobs filed before the gate existed have no `job.gate` and run ungated.

## The flow

1. **Plan.** The orchestrator prompt gets a DIRECTION GATE block. It reads what it needs and may start research workers (names starting with `research`). `0xagent worker` refuses builders and the verifier until the approach is approved: the CLI holds the gate, not the prompt.
2. **Propose.** It writes `.0xagent/jobs/<id>/approach.md`, the agreement Olaf approves: a few lines, one labelled field each.
   - **Outcome:** what Olaf can do afterwards.
   - **Scope:** the files or areas that change, and what is out of scope.
   - **Boundaries:** the principles to keep, each with its reason, and what counts as failure.
   - **Proof:** one line per outcome saying how it will be shown, by the same rule as a checkable ACCEPTANCE line ([commands.md](commands.md), "Worker briefs"): an outside proof preferred (a command and its expected output, a test, a number, an HTTP response, a file diff, a reference image), or `no external proof: <what is subjective>` when it is taste.

   A field is a `Proof:` line, a `- Proof:` bullet, `**Proof:**` or a `## Proof` heading; its value runs to the next field. The same four fields work for a code repo and a visual one.

   Then it runs `0xagent propose <id>`. A missing field is a warning on stderr, not a refusal, so a job planned on the older What / How / Files / Risks template still proposes. The job goes to `awaiting-direction`, decisions.tsv gets a `gate` row, and the webhook (`.0xagent/secrets/finish-webhook.env`, if present) gets one POST:
   ```json
   {"kind":"awaiting-direction","job":"<id>","title":"...","status":"awaiting-direction","branch":"0xagent/<id>","approach":"<approach.md, up to 2000 chars>","question":"Direction for \"...\"? Approve: 0xagent approve <id>. Revise: 0xagent steer <id> \"<what to change>\"."}
   ```
   The needs-input watcher stays quiet while the job waits, so there is no second "idle" ping.
3. **Decide.**
   - `0xagent approve <id> ["note"]` prompts the orchestrator `Direction approved by Olaf[: note]. Build it now...`, sets the job back to `running` and unlocks builders.
     - It also copies the Proof lines (up to 12) from approach.md into `job.proof`. The prompt repeats them and tells the orchestrator to put each one into the verifier `--task` with its proof.
     - 0xagent pastes them into every verifier brief as "Approved proof", so they reach the verifier even if the task leaves one out.
     - The decisions row says how many were copied, and `0xagent status` shows `gate: approved <time>; N proof line(s) for the verifier`.
   - `0xagent steer <id> "what to change"` sends the revision. The job goes back to `running` (state `revising`, builders still refused); the orchestrator updates approach.md and runs `0xagent propose` again (proposal 2, another POST).
   - `0xagent stop <id>` ends it. `0xagent done` is refused while the job waits.

`0xagent status <id>` shows `gate: on, planning`, `gate: awaiting direction since <time> (proposal N)` plus the approach, `gate: approved <time>`, or `gate: off (<reason>)`.

## Naming

`0xagent approve` is dispatched on status: on a job in `awaiting-direction` it approves the plan (this page); on a job in `review` it signs off the finished result ([review.md](review.md)); on any other job it exits 1 and names both. Approve-and-lock of paths (`0xagent approve <id> <paths...>` in the poteto and retro notes) is not built; if it is, it needs another verb, such as `0xagent lock`.
