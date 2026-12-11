// Small file helpers: atomic writes, JSON lines, a directory lock, JSON with // comments.
import { appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";

// Write via temp file + fsync + rename, so a reader never sees half a file.
export function writeAtomic(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = join(dirname(file), `.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`);
  const fd = openSync(tmp, "w");
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
}

export function writeJson(file: string, value: unknown): void {
  writeAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
}

export function readJson<T>(file: string, fallback: T): T {
  if (!existsSync(file)) return fallback;
  return JSON.parse(readFileSync(file, "utf8")) as T;
}

// JSON that may hold // line comments and trailing commas (config files people edit by hand).
export function parseJsonc(text: string): unknown {
  let out = "";
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      out += c;
      if (c === "\\") out += text[++i] ?? "";
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; out += c; continue; }
    if (c === "/" && text[i + 1] === "/") { while (i < text.length && text[i] !== "\n") i++; out += "\n"; continue; }
    out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

export function readJsonc<T>(file: string, fallback: T): T {
  if (!existsSync(file)) return fallback;
  try {
    return parseJsonc(readFileSync(file, "utf8")) as T;
  } catch (e) {
    throw new Error(`${file}: not valid JSON (${(e as Error).message})`);
  }
}

export function appendJsonl(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(value)}\n`);
}

export function readJsonl<T>(file: string): T[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as T);
}

// A lock is a directory: mkdir is atomic. A lock older than staleMs is taken over.
export function withLock<T>(dir: string, fn: () => T, { waitMs = 10000, staleMs = 60000 } = {}): T {
  const start = Date.now();
  mkdirSync(dirname(dir), { recursive: true });
  for (;;) {
    try {
      mkdirSync(dir);
      break;
    } catch {
      try {
        if (Date.now() - statSync(dir).mtimeMs > staleMs) { rmSync(dir, { recursive: true, force: true }); continue; }
      } catch { continue; }
      if (Date.now() - start > waitMs) throw new Error(`lock busy: ${dir}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// `Key: value` header lines after an H1, as in ai-course task files and 0xagent templates.
export interface HeaderDoc { title: string; header: Record<string, string>; body: string }

export function parseHeaderDoc(text: string): HeaderDoc {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let i = 0;
  while (i < lines.length && !lines[i].trim()) i++;
  let title = "";
  if (lines[i]?.startsWith("# ")) title = lines[i++].slice(2).trim();
  const header: Record<string, string> = {};
  while (i < lines.length && !lines[i].trim()) i++;
  for (; i < lines.length; i++) {
    const m = /^([A-Z][A-Za-z-]*):\s*(.*)$/.exec(lines[i]);
    if (!m) break;
    header[m[1]] = m[2].replace(/\s+#\s.*$/, "").trim();
  }
  return { title, header, body: lines.slice(i).join("\n").trim() };
}

export const words = (text: string): number => (text.match(/\S+/g) ?? []).length;
