# orka → 0xagent

orka (called orca until 2026-10-20) was renamed **0xagent** on 2026-12-11. This is a hard cut: there is no alias and no fallback, and nothing written under the old names is read.

## What changed

| Thing | Before | Now |
| --- | --- | --- |
| command | `orka` (and the `orca` alias) | `0xagent` (`bin/0xagent.mjs`; `bin/0xagent` is a symlink so a pane PATH finds it) |
| state dir | `.orka/` (or `.orca/`) | `.0xagent/` |
| checks file / feature map | `orka.verify.json` / `orka.features.md` | `0xagent.verify.json` / `0xagent.features.md` |
| job branch | `orka/<id>` | `0xagent/<id>` |
| Herdr workspace label | `orka-<id>` | `0xagent-<id>` |
| browser sessions | `orka-<sha8>-<worker>` | `0xagent-<sha8>-<worker>` |
| env vars | `ORKA_*` (and `ORCA_*`) | `OXAGENT_*` (a POSIX name cannot start with a digit, so not `0XAGENT_`) |
| checks file placeholders | `${ORKA_PORT}`, `${ORKA_PORT_2}` | `${OXAGENT_PORT}`, `${OXAGENT_PORT_2}` |
| user config | `~/.config/orka/` | `~/.config/0xagent/` |
| repo registry | `~/.local/state/orka/repos` | `~/.local/state/0xagent/repos` |
| plugin / skills | `orka` (`/orka:handoff`) | `0xagent` (`/0xagent:handoff`) |
| webhook payload | `branch: orka/<id>` | `branch: 0xagent/<id>`; the shape, fields and headers are unchanged |

## What is not read any more

- `.orka/` and `.orca/` state: their jobs, config, secrets and queues are invisible to 0xagent.
- `orka.verify.json`, `orca.verify.json`, `orka.features.md`, `orca.features.md`.
- `ORKA_*` and `ORCA_*` env vars, `orka.mjs` / `orca.mjs` watcher processes, and processes tagged only `ORKA_JOB`.
- `~/.config/orka/` (autonomy levels).

Finish or stop running orka jobs before you switch: their panes, watchers and browsers are not seen by `0xagent cleanup`.

## Moving an old repo over (manual, once per repo)

With no orka job running in the repo:

```bash
cd <repo>
mv .orka .0xagent                       # or: mv .orca .0xagent
git worktree repair .0xagent/worktrees/*  # worktrees moved with the dir
sed -i 's#/\.orka/#/.0xagent/#g' .0xagent/config.json .0xagent/jobs/*.json   # job records hold absolute worktree paths
[ -f orka.verify.json ] && git mv orka.verify.json 0xagent.verify.json
[ -f orka.features.md ] && git mv orka.features.md 0xagent.features.md
sed -i 's#^\.orka/$#.0xagent/#' .gitignore
```

Then rename `${ORKA_PORT…}` placeholders in `0xagent.verify.json` to `${OXAGENT_PORT…}`. Old job branches keep their `orka/<id>` names; 0xagent reads the branch stored on each job record.

On the host, once: `mv ~/.config/orka ~/.config/0xagent`, remove the old `~/bin/orka` and `~/bin/orca` links, and run `npm run install-bin`.
