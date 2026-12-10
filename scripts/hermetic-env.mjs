// Preloaded by `npm test` (node --import): makes the suite hermetic inside an 0xagent job pane.
// A pane exports core.hooksPath via GIT_CONFIG_COUNT/KEY_n/VALUE_n and tags itself with OXAGENT_*
// (job, worker, ports). Tests inherit process.env, so their scratch-repo commits would hit 0xagent's
// guard hook ("not an 0xagent repo") and 0xagent would think it runs in a job. The test runner's child
// processes inherit this cleaned env.
// HC_*/HERDR_*/T3CODE_*: a pane's terminal identity and socket; a leaked HC_TERMINAL_SOCKET makes the 0xagent
// processes tests spawn talk to the real hc (backend-choice hung for 10+ minutes on it).
// GIT_*: the repo-local vars `git rev-parse --local-env-vars` lists, plus the numbered config pairs.
const GIT_LOCAL = new Set([
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT", "GIT_OBJECT_DIRECTORY",
  "GIT_DIR", "GIT_WORK_TREE", "GIT_IMPLICIT_WORK_TREE", "GIT_GRAFT_FILE", "GIT_INDEX_FILE", "GIT_NO_REPLACE_OBJECTS",
  "GIT_REPLACE_REF_BASE", "GIT_PREFIX", "GIT_SHALLOW_FILE", "GIT_COMMON_DIR",
]);

export const leaked = (key) => GIT_LOCAL.has(key) || /^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(key) || /^(OXAGENT|ORKA|ORCA)_/.test(key) || /^(HC|HERDR|T3CODE)_/.test(key);

for (const key of Object.keys(process.env)) if (leaked(key)) delete process.env[key];
// No test may reach the real t3 binary or the live t3 server: an empty OXAGENT_T3_BIN makes 0xagent doctor skip its t3 section.
// Tests of that section pass their own fake binary.
process.env.OXAGENT_T3_BIN = "";
// Short polling defaults for the suite: 0xagent's real waits (1 s prompt poll, 5 s prompt backoff) dominate every test
// that drives `0xagent run` / `0xagent worker` against a stub agent. A test that needs other values sets its own env.
for (const [key, value] of Object.entries({ OXAGENT_PROMPT_POLL_MS: "20", OXAGENT_PROMPT_BACKOFF_MS: "20" })) process.env[key] = value;
// Reuse compiled bin/0xagent.mjs across the many CLI spawns (each spawn otherwise recompiles ~7k lines).
process.env.NODE_COMPILE_CACHE ??= `${process.env.TMPDIR || "/tmp"}/0xagent-test-compile-cache-${process.getuid?.() ?? 0}`;
// Tests spawn hundreds of 0xagent processes; a shared V8 compile cache (inherited by every child) trims each
// spawn's module-load cost. Node ignores a cache directory it cannot use.
process.env.NODE_COMPILE_CACHE ||= `${process.env.TMPDIR || "/tmp"}/0xagent-test-compile-cache-${process.getuid?.() ?? "u"}`;
