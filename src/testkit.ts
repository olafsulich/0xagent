// Test helpers: scratch git repos and an isolated user config dir.
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

for (const k of Object.keys(process.env)) if (k.startsWith("GIT_") || k.startsWith("OXAGENT_") || k.startsWith("T3CODE_")) delete process.env[k];
process.env.OXAGENT_CPU_PRESSURE_FILE = "/nonexistent/pressure/cpu"; // the host's own load must not gate tests
process.env.OXAGENT_CONFIG_DIR = mkdtempSync(join(tmpdir(), "0xa-user-"));

export const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

export function scratchRepo(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "0xa-repo-"));
  git(dir, "init", "--quiet", "-b", "main");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "test");
  git(dir, "config", "commit.gpgsign", "false");
  writeFileSync(join(dir, ".gitignore"), ".0xagent/\n");
  for (const [p, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), text); }
  git(dir, "add", "-A");
  git(dir, "commit", "--quiet", "-m", "init");
  return dir;
}

export const TASK = `# A learner sees a quiz

Status: ready
Kind: feature
Risk: low
Paths: apps/web/**
Created: 2026-12-01
Updated: 2026-12-01

## What

Show the quiz.

## Done when

- AC-T1 the quiz renders.
`;
