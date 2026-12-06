// SessionStart hook for T3 threads: records the Claude session id and transcript path in
// <jobDir>/agents.json under the thread named by T3CODE_THREAD_ID (lib/agents.mjs), so context
// measurement and handoff can find the transcript. Usage: node session-start-hook.mjs <jobDir>.
// Silent, always exits 0: a hook that fails must never stop the session.
import { resolve } from "node:path";
import * as agents from "../agents.mjs";

async function main(jobDir) {
  if (!jobDir) return;
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  let input;
  try { input = JSON.parse(text); } catch { return; }
  if (!input || typeof input !== "object" || !input.session_id) return;
  const dir = resolve(jobDir);
  const id = agents.resolveIdentity({ env: process.env, jobDir: dir });
  if (id?.key) agents.recordSession(dir, id.key, { sessionId: input.session_id, transcriptPath: input.transcript_path || "" });
}

main(process.argv[2]).catch(() => {}).finally(() => process.exit(0));
