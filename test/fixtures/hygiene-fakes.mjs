// A fake hc layer for the pane-hygiene tests (never a real pane). `hc connect` answers one JSON-RPC
// request from a state file, as in test/hc-backend.test.mjs, and logs every request with the status
// every job file (FAKE_HC_JOBSDIR) had at that moment, so a test can assert the status write came first.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const OXAGENT = join(import.meta.dirname, "..", "..", "bin", "0xagent.mjs");

const FAKE_HC = `#!/usr/bin/env node
const fs = require("node:fs");
const stateFile = process.env.FAKE_HC_STATE;
const load = () => (fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : { next: 1, terminals: [] });
if (process.argv[2] !== "connect") { console.error("fake hc: only connect"); process.exit(2); }
const req = JSON.parse(fs.readFileSync(0, "utf8").trim().split("\\n")[0]);
const jobStatus = {};
try { for (const f of fs.readdirSync(process.env.FAKE_HC_JOBSDIR)) if (f.endsWith(".json")) jobStatus[f.slice(0, -5)] = JSON.parse(fs.readFileSync(process.env.FAKE_HC_JOBSDIR + "/" + f, "utf8")).status; } catch {}
fs.appendFileSync(process.env.FAKE_HC_LOG, JSON.stringify({ method: req.method, params: req.params, jobStatus }) + "\\n");
const s = load();
const p = req.params || {};
const find = (t) => s.terminals.find((x) => x.address === t) || s.terminals.find((x) => x.state === "live" && x.name === t);
const reply = (result) => { fs.writeFileSync(stateFile, JSON.stringify(s)); console.log(JSON.stringify({ jsonrpc: "2.0", id: req.id, result })); };
const fail = (kind, message) => { console.log(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32000, message, data: { kind } } })); };
const matches = (t) => (p.all || t.state === "live") && Object.entries(p.labels || {}).every(([k, v]) => t.labels[k] === v);
switch (req.method) {
  case "terminal.run": {
    if (p.name && s.terminals.some((t) => t.state === "live" && t.name === p.name)) { fail("name_taken", "name taken"); break; }
    const start = process.env.FAKE_HC_START || "idle";
    const t = { address: "t" + s.next++, name: p.name || null, argv: p.argv, cwd: p.cwd, env: p.env, labels: p.labels || {}, parent: p.parent || null, state: "live", reported: true, status: { app: "claude-code", state: start }, screen: start === "blocked" ? "Quick safety check: Is this a project you created or one you trust?" : "❯ " };
    s.terminals.push(t);
    const l = t.labels;
    if (process.env.FAKE_HC_APP && l["herdr.space"]) {
      s.doc = s.doc || { version: 0, value: { spaces: [] } };
      let sp = s.doc.value.spaces.find((x) => x.id === l["herdr.space"]);
      if (!sp) s.doc.value.spaces.push((sp = { id: l["herdr.space"], name: "", folder: t.cwd, tabs: [], extra: "kept" }));
      sp.tabs.push({ id: l["herdr.tab"], name: "", root: { type: "row", children: [{ type: "block", content: { terminal: t.address } }] } });
      s.doc.version++;
    }
    reply(t);
    break;
  }
  case "terminal.list": reply({ terminals: s.terminals.filter(matches), hidden_finished: 0, machines: [] }); break;
  case "terminal.get": { const t = find(p.terminal); t ? reply(t) : fail("not_found", "no terminal"); break; }
  case "terminal.send": { const t = find(p.terminal); if (!t) { fail("not_found", "no terminal"); break; } t.screen += "\\n❯ " + p.text; t.status = { app: "claude-code", state: "working" }; reply({ started: true, status: "idle", turn: 0 }); break; }
  case "terminal.keys": { const t = find(p.terminal); t ? reply({ turn: 0, status: t.status?.state }) : fail("not_found", "no terminal"); break; }
  case "terminal.read": { const t = find(p.terminal); t ? reply({ text: t.screen, complete: true, how: "screen" }) : fail("not_found", "no terminal"); break; }
  case "terminal.label": { const t = find(p.terminal); if (!t) { fail("not_found", "no terminal"); break; } Object.assign(t.labels, p.labels); reply(t); break; }
  case "terminal.kill": { const t = find(p.terminal); if (!t) { fail("not_found", "no terminal"); break; } t.state = "finished"; t.status = null; t.reason = "killed"; reply(t); break; }
  case "terminal.rm": { const t = find(p.terminal); if (!t) { fail("not_found", "no terminal"); break; } if (t.state === "live") { fail("live", "still live"); break; } s.terminals = s.terminals.filter((x) => x !== t); reply({ removed: t.address }); break; }
  case "doc.get": reply(s.doc ? s.doc : { value: null, version: 0 }); break;
  case "doc.set": {
    const cur = s.doc ? s.doc.version : 0;
    if (p.version !== cur) { fail("conflict", "version moved"); break; }
    s.doc = { version: cur + 1, value: p.value };
    reply({ version: s.doc.version });
    break;
  }
  default: fail("invalid_params", "unknown method " + req.method);
}
`;

// A repo with 0xagent init, hc and herdr stubs on PATH, and a state file of live terminals.
// herdr is a stub that logs: a call to it on the hc backend, or from the herdr backend tests, shows in herdrCalls().
export function scratch({ backend = "hc", reposDir } = {}) {
  const base = mkdtempSync(join(tmpdir(), "0xagent-hyg-"));
  process.on("exit", () => rmSync(base, { recursive: true, force: true }));
  const bin = join(base, "bin");
  const run = join(base, "run");
  const repo = join(base, "repo");
  const proc = join(base, "proc");
  for (const d of [bin, run, repo, proc, join(base, "home"), join(run, "herdr-core"), join(run, "agent-browser")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(run, "herdr-core", "default.sock"), "");
  const state = join(base, "hc-state.json");
  const log = join(base, "hc.log");
  const herdrLog = join(base, "herdr.log");
  writeFileSync(log, "");
  writeFileSync(herdrLog, "");
  writeFileSync(join(bin, "hc"), FAKE_HC);
  writeFileSync(join(bin, "herdr"), `#!/bin/sh\necho "herdr $*" >> "${herdrLog}"\ncase "$*" in "pane list"*) cat "${base}/herdr-panes.json" 2>/dev/null || echo '{"result":{"panes":[]}}';; *) echo '{}';; esac\n`);
  writeFileSync(join(bin, "agent-browser"), "#!/bin/sh\necho '{}'\n");
  for (const n of ["hc", "herdr", "agent-browser"]) chmodSync(join(bin, n), 0o755);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: join(base, "home"), XDG_RUNTIME_DIR: run, XDG_CONFIG_HOME: join(base, "config"), FAKE_HC_STATE: state, FAKE_HC_LOG: log, FAKE_HC_JOBSDIR: join(repo, ".0xagent", "jobs"), OXAGENT_HC_POLL_MS: "20", AGENT_BROWSER_SOCKET_DIR: "", OXAGENT_NO_WATCH: "1", OXAGENT_MEMORY_GUARD: "off", OXAGENT_PROC_ROOT: proc, OXAGENT_REPOS_DIR: reposDir || join(base, "repos"), OXAGENT_CLAUDE_TMP: join(base, "claude-tmp"), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  for (const k of ["OXAGENT_JOB", "OXAGENT_BACKEND"]) delete env[k];
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "init"], { cwd: repo, env });
  const oxagent = (args, extra = {}) => spawnSync(process.execPath, [OXAGENT, ...args, "--cwd", repo], { encoding: "utf8", env: { ...env, ...extra } });
  oxagent(["init"]);
  const hcCalls = () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const herdrCalls = () => readFileSync(herdrLog, "utf8").trim().split("\n").filter(Boolean);
  // Live terminals: [{ pane, name? }] -> hc terminals labelled with their 0xagent pane id.
  const terminals = () => (existsSync(state) ? JSON.parse(readFileSync(state, "utf8")).terminals : []);
  // A pane is an id, or { pane, agent, state, cwd } for a named agent in a given status (idle, working) and cwd
  // (default: a directory outside every 0xagent repo; cwd: null leaves it unknown).
  const setTerminals = (panes) => writeFileSync(state, JSON.stringify({ next: 100, terminals: panes.map((p, i) => {
    const o = typeof p === "string" ? { pane: p } : p;
    return { address: `t${i + 1}`, name: o.agent || null, argv: ["claude"], ...(o.cwd === null ? {} : { cwd: o.cwd || join(base, "elsewhere") }), labels: { oxagent_pane: o.pane, ...(o.ws ? { oxagent_ws: o.ws } : {}), ...(o.agent ? { oxagent_agent: o.agent } : {}) }, state: "live", status: { app: "claude-code", state: o.state || "idle" }, screen: "" };
  }) }));
  const livePanes = () => terminals().filter((t) => t.state === "live").map((t) => t.labels.oxagent_pane);
  // herdr backend: what `herdr pane list` reports; a pane is an id or { pane, ws } (its workspace_id).
  const setHerdrPanes = (panes) => writeFileSync(join(base, "herdr-panes.json"), JSON.stringify({ result: { panes: panes.map((p) => (typeof p === "string" ? { pane_id: p } : { pane_id: p.pane, ...(p.ws !== undefined ? { workspace_id: p.ws } : {}) })) } }));
  return { base, bin, repo, proc, env, state, backend, oxagent, hcCalls, herdrCalls, terminals, setTerminals, livePanes, setHerdrPanes, log, jobsDir: join(repo, ".0xagent", "jobs") };
}

// A job record made by 0xagent new, then patched. Status running carries Olaf's sign-off so 0xagent done is allowed.
export function makeJob(t, status, patch = {}) {
  const id = t.oxagent(["new", "--kind", "pi", "--title", "h", "--goal", "g", ...(patch.keep ? ["--keep"] : [])]).stdout.trim();
  const path = join(t.jobsDir, `${id}.json`);
  const job = JSON.parse(readFileSync(path, "utf8"));
  Object.assign(job, { status, backend: t.backend, agent: "lead", pane: `hp-lead-${id.slice(-4)}`, finished: status === "running" ? undefined : new Date().toISOString() }, status === "running" ? { signoff: { round: 1, at: "2026-10-23T00:00:00Z" } } : {}, patch);
  writeFileSync(path, JSON.stringify(job));
  return { id, path, prefix: `0xagent-${createHash("sha1").update(id).digest("hex").slice(0, 8)}`, read: () => JSON.parse(readFileSync(path, "utf8")), pane: job.pane };
}

// A pane process in the fake /proc: an OXAGENT_JOB-tagged shell that is a child of the herdr server.
export function fakePaneProcess(procRoot, pid, { job, worker = null, cwd = null }) {
  const dir = join(procRoot, String(pid));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "environ"), `OXAGENT_JOB=${job}\0${worker ? `OXAGENT_WORKER=${worker}\0` : ""}`);
  writeFileSync(join(dir, "status"), "PPid: 1\n");
  if (cwd) symlinkSync(cwd, join(dir, "cwd"));
  mkdirSync(join(procRoot, "1"), { recursive: true });
  writeFileSync(join(procRoot, "1", "cmdline"), "herdr\0server\0");
  writeFileSync(join(procRoot, "1", "environ"), "");
}
