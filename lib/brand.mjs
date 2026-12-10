// Every name 0xagent writes to disk, git, the environment or process lists goes through
// this file. There is one name: state written under the old names (orca, then orka) is
// not read (docs/rename.md). Env vars use OXAGENT_ because a POSIX name cannot start
// with a digit; JS identifiers use oxagent for the same reason.
import { createHash } from "node:crypto";
import { basename, join } from "node:path";

export const NAME = "0xagent";
export const STATE_DIR = ".0xagent";
export const ENV_PREFIX = "OXAGENT_";

export const stateDirName = () => STATE_DIR;
export const stateDir = (repo) => join(repo, STATE_DIR);

// 0xagent.<suffix>, e.g. 0xagent.verify.json, 0xagent.features.md.
export const fileName = (_dir, suffix) => `${NAME}.${suffix}`;
export const fileNames = (suffix) => [`${NAME}.${suffix}`];

export const env = (key, source = process.env) => source[`${ENV_PREFIX}${key}`];
export const envPair = (key, value) => ({ [`${ENV_PREFIX}${key}`]: value });
export const envOf = (map) => Object.assign({}, ...Object.entries(map).map(([k, v]) => envPair(k, v)));

export const branchFor = (id) => `${NAME}/${id}`;
export const jobBranch = (job) => job?.branch || branchFor(job?.id);

export const workspaceLabel = (id) => `${NAME}-${id}`.slice(0, 40);

export const sessionPrefix = (job) => `${NAME}-${createHash("sha1").update(String(job.id)).digest("hex").slice(0, 8)}`;

// <prefix>-<worker>.
export const SESSION_RE = /^(0xagent-[0-9a-f]{8})-(.+)$/;

// The CLI script in a process argv.
export const isCliScript = (arg) => basename(String(arg)) === `${NAME}.mjs`;
export const CLI_COMMANDS = [NAME, `${NAME}.mjs`];
