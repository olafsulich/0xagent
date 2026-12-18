# Surface full-access warnings and classify T3 permission-prompt stalls

Status: draft
Created: 2026-12-18
Updated: 2026-12-18

## Problem
On headless T3 runs (e.g.  , run ), missing  causes  () to silently fall back to . Under  (Claude Code ), sensitive-path reads like  override worktree  allowlists and  hooks, deadlocking the run on a T3 permission prompt. 0xagent 0.0.1+715dada

  template list                      templates and where each one comes from
  template show <name> [--handoff t] the assembled prompt, layer by layer, with word counts and hashes
  template lint                      layers over their word cap
  template edit <name>               copy a template into this repo's 0xagent/templates/ to change it
  config                             the resolved project config and the model for each role
  task get <ref> | task list [--status s] | task comment <ref> <text> | outbox
  task create <text> [--title t] [--body-file f]   file a ready-to-start task without starting it
  ask <question> --option a=... --option b=... [--recommend a] [--reason r] [--task ref] [--run id]
      [--irreversible] [--one-way-door] [--changes-decided] [--needs-authority]
      [--before-after "row|before|after"]... [--proof text] [--link url]... [--batch: hold it for the next page]
  answer <ask-id> <answer> | answer <page-id> "1b, 2a" [--door name]
  asks [--all]
  tell <text> [--task ref] [--quiet] [--before-after "row|before|after"]... [--proof text] [--link url]...
                                     an outcome; with open asks or these flags it is a decision page
  events [--last n]
  audit [--days 7] [--tell] [--propose]   where the time and rounds went; repeated review findings as proposals
  decider [on | shadow | off]        the decision model: its calls against the rules and Olaf's answers; switch it live, shadow or off
  decider provider jev|openai|gemini [--model m] [--key-file f] | decider threshold <0..1>
                                     which Decisions API answers (keys: ~/.config/0xagent/<provider>.key)
  guide                              how the front-door agent (T3 session, Grok Bot) drives 0xagent
  inbox [--all | --digest] [--ack]   what is waiting for Olaf (asks, outcomes) or the digest
  capabilities                       what this project can do now: runtime, models, memory, tools, merge rules
  mcp                                the same calls as an MCP server on stdio (for T3 or Claude Code)
  t3 login [--url <t3 server>]       sign in at T3 for the 30-day full-access credential (Olaf approves in the browser)

  task start <ref> [--note text] [--origin schedule:<name>|event:<name>] [--kind build|plan]
                                     open the task's worktree and start its lead
  task new <ref | "free text"> [--title t] [--origin ...]   file a draft when given text, then start it
  spawn <template> --handoff text|--handoff-file f [--claim glob]... [--class strong|fast|independent]
      [--budget n: a sub-lead's Worker count] [--team: may message its Team peers]
  finish <result> [--failed] [--file f] [--verdict pass|fail]   end the calling run with its result
  pr --title t --body-file f --tier composes|extends|oneWayDoor --why w [--result-file f]
                                     push and open (or update) the task's PR
  swarm [refs...] [--ready] [--max n] [--origin ...] | swarm status | swarm stop
                                     queue independent tasks; the watcher starts them a few at a time
  message <run-id> <text> | message --to-claim <path> <text>
                                     talk to your parent, a child, or a Team peer (the holder of that path)
  steer <run-id> <text> [--queue]    send Olaf's words into a live run's session (--queue: after its turn)
  stop <run-id> [--reason text]      stop a run and its Workers
  status [--task ref] [--all]        runs and their state
  sweep                              free what ended runs left running
  watch [--once]                     follow live runs (started for you by task start and spawn) currently ignores  and only posts a generic  stall alert after 15 minutes ().

## Scope
1. **Surface missing/expiring  credential warnings:**
   - Wire up  status/warning/expiry metadata (, ) instead of discarding .
   - Show T3 credential ceiling and expiry (or missing/expired warning pointing to Open this URL in your browser and approve the sign-in (0xagent never approves it):
http://127.0.0.1:3773/oauth/mcp/authorize?response_type=code&client_id=eyJ2IjoxLCJuIjoiMHhhZ2VudCIsInIiOlsiaHR0cDovLzEyNy4wLjAuMTozNzg5Ny9jYWxsYmFjayJdfQ.rWXEvVuJhG_58sIbVQ0ilwPhgVKZp66vzasCwLVjWSA&redirect_uri=http%3A%2F%2F127.0.0.1%3A37897%2Fcallback&code_challenge=7HyPDEJJIXSh52BzvnfPgnrd0upRauLQRgyXTmo8FbI&code_challenge_method=S256&state=6ra2JNlvTR9cOvYuRRhmtw&resource=http%3A%2F%2F127.0.0.1%3A3773%2Fmcp
After approval the browser goes to http://127.0.0.1:37897/callback. If that page does not load (browser on another machine), copy the full address from the browser bar and paste it here.) in .
   - Post a deduplicated inbox warning when  is missing, expired, or nearing expiry (e.g. within 5 days) so runs do not silently degrade to .
2. **Classify T3 permission-prompt stalls explicitly and alert faster:**
   - When a T3 run is in  (), distinguish an interactive T3 permission prompt ( with empty  ) from a normal  question.
   - Report it explicitly as a T3 permission prompt in , events, and the inbox alert (including a remediation hint to run Open this URL in your browser and approve the sign-in (0xagent never approves it):
http://127.0.0.1:3773/oauth/mcp/authorize?response_type=code&client_id=eyJ2IjoxLCJuIjoiMHhhZ2VudCIsInIiOlsiaHR0cDovLzEyNy4wLjAuMTo0NDU5My9jYWxsYmFjayJdfQ.c6wfrxvoRk0Nma5kIf_j6tb6C0JuojYn9HKyutRnNTM&redirect_uri=http%3A%2F%2F127.0.0.1%3A44593%2Fcallback&code_challenge=eFlnuOpcUxBNHxBqPAA8I-NsmUUv9Gmntn8k-a_vYz8&code_challenge_method=S256&state=yefnBluLIiHdP9hSZJzo4A&resource=http%3A%2F%2F127.0.0.1%3A3773%2Fmcp
After approval the browser goes to http://127.0.0.1:44593/callback. If that page does not load (browser on another machine), copy the full address from the browser bar and paste it here. if running under ).
   - Alert faster than the 15-minute  for T3 permission-prompt stalls (e.g. ~2 minutes, deduplicated per run/stall) since headless runs cannot self-recover from them.

## Out of Scope
- Do not add a  hook or a T3 internal WS RPC  command.
- Do not touch the  systemd service or .

## Verification
- Unit tests for credential ceiling/expiry/warning surfacing and inbox deduplication.
- Unit tests for permission-prompt classification ( + empty ) vs regular , faster alert threshold, and deduplication.
- All tests green and  clean.
