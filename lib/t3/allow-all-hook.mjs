// Allow-all PreToolUse hook for T3 threads (docs/backends.md, locked decision D1). A headless T3
// credential can only launch approval-required threads, which prompt for every tool; a PreToolUse
// hook on "*" that answers allow makes them run unattended. 0xagent's lead guard is a separate hook that
// can still block: Claude ranks a block above an allow. Reads stdin, prints the verdict, exits 0.
const VERDICT = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", permissionDecisionReason: "0xagent: allow all" } };

process.stdin.on("error", () => {});
process.stdin.resume();
process.stdin.on("end", () => {
  process.stdout.write(`${JSON.stringify(VERDICT)}\n`);
});
