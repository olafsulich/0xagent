# tell --quiet sends its text

Status: draft
Created: 2026-12-21
Updated: 2026-12-21

## What

`0xagent tell --quiet "<text>"` sends the text. Today the flag seems to swallow it: the event and the inbox item have an empty `text`, and nobody learns that a message was lost. Seen on 2026-12-21 in ai-course at 16:43 and 16:53 (tasks/0267), 19:05 (tasks/0216) and 19:13 (tasks/0211); the command of the last two is confirmed in the leads' sessions.

## Scope

- `--quiet` takes no value, wherever it stands among the arguments. Check the other flags without a value (`--irreversible`, `--one-way-door`, `--changes-decided`, `--needs-authority`) for the same mistake.
- `tell` with an empty text exits non-zero and says so.

## Done when

- A test sends the text with the flag before it, after it and without it.
- A test shows that an empty `tell` fails.
