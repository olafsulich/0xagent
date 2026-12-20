import "./testkit.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { routeEvent, routeQuestion } from "./attention.ts";
import { DEFAULTS, loadConfig, resolveModel } from "./config.ts";
import { parseHeaderDoc, parseJsonc, withLock } from "./fsx.ts";
import { answerAsk, getAsk, newId, now, saveAsk } from "./store.ts";
import { assemble, CAPS, lint, listTemplates, loadTemplate, narrow, parseTemplate, render } from "./templates.ts";
import { scratchRepo } from "./testkit.ts";

test("jsonc: comments and trailing commas, // inside strings kept", () => {
  assert.deepEqual(parseJsonc('{\n // c\n "a": "http://x", // d\n "b": [1,2,],\n}'), { a: "http://x", b: [1, 2] });
});

test("header doc: title, Key: value lines, body; trailing # comment dropped", () => {
  const d = parseHeaderDoc("# T\n\nStatus: ready   # note\nKind: feature\n\n## What\nx");
  assert.equal(d.title, "T");
  assert.deepEqual(d.header, { Status: "ready", Kind: "feature" });
  assert.equal(d.body, "## What\nx");
});

test("lock: runs the function and releases", () => {
  const dir = join(mkdtempSync(join(tmpdir(), "0xa-lock-")), "l");
  assert.equal(withLock(dir, () => 1), 1);
  assert.equal(withLock(dir, () => 2), 2);
});

test("config: defaults, project and user layers; oneWayDoor merge can never be automatic", () => {
  const repo = scratchRepo({ "0xagent.json": '{ "models": { "t3": { "roles": { "lead": "claude/claude-opus-5-5" } } }, "merge": { "extends": "auto-after-review" } }' });
  const cfg = loadConfig(repo);
  assert.equal(cfg.project.merge.extends, "auto-after-review");
  assert.equal(cfg.project.models.t3?.fast, DEFAULTS.models.t3?.fast);
  const bad = scratchRepo({ "0xagent.json": '{ "merge": { "oneWayDoor": "auto" } }' });
  assert.throws(() => loadConfig(bad), /always "human"/);
  const deep = scratchRepo({ "0xagent.json": '{ "maxDepth": 4 }' });
  assert.throws(() => loadConfig(deep), /maxDepth/);
  assert.equal(cfg.project.verify, "verifier");
  const noReview = scratchRepo({ "0xagent.json": '{ "verify": "ci-and-review" }' });
  assert.throws(() => loadConfig(noReview), /independent review/);
  const reviewed = scratchRepo({ "0xagent.json": '{ "verify": "ci-and-review", "merge": { "composes": "auto-after-review", "extends": "auto-after-review" } }' });
  assert.equal(loadConfig(reviewed).project.verify, "ci-and-review");
  assert.throws(() => loadConfig(scratchRepo({ "0xagent.json": '{ "verify": "maybe" }' })), /verify must be/);
});

test("models: parent class, then role pin, then template class, per runtime", () => {
  const cfg = { ...DEFAULTS, models: { t3: { strong: "claude/opus", fast: "claude/sonnet", independent: "codex/gpt", roles: { lead: "claude/pinned" } }, hc: { strong: "claude-code/opus", fast: "pi/x/y" } } };
  assert.equal(resolveModel(cfg, { role: "lead", templateClass: "strong" }).model, "pinned");
  assert.equal(resolveModel(cfg, { role: "lead", templateClass: "strong", parentClass: "fast" }).model, "sonnet");
  assert.deepEqual(resolveModel(cfg, { role: "verifier", templateClass: "independent" }), { provider: "codex", model: "gpt", source: "models.t3.independent" });
  assert.equal(resolveModel(cfg, { runtime: "hc", role: "builder", templateClass: "fast" }).provider, "pi");
  assert.match(resolveModel(cfg, { runtime: "hc", role: "verifier", templateClass: "independent" }).source, /fallback/);
});

test("built-in templates parse and stay within their word caps", () => {
  const names = listTemplates(null).map((t) => t.name);
  for (const n of ["lead", "builder", "verifier", "reviewer", "researcher", "planner"]) assert.ok(names.includes(n), n);
  assert.deepEqual(lint(null), []);
});

test("template errors: unknown capability, missing Finish, grants without spawn", () => {
  assert.throws(() => parseTemplate("# x\n\nModel: fast\nCan: fly\nFinish: f\n\nbody", "x.md", "builtin"), /unknown capability "fly"/);
  assert.throws(() => parseTemplate("# x\n\nModel: fast\nCan: read\n\nbody", "x.md", "builtin"), /Finish is required/);
  assert.throws(() => parseTemplate("# x\n\nModel: fast\nCan: read\nGrants: read\nFinish: f\n\nb", "x.md", "builtin"), /needs spawn/);
  assert.throws(() => parseTemplate("# x\n\nModel: huge\nCan: read\nFinish: f\n\nb", "x.md", "builtin"), /Model must be/);
});

test("narrowing: a lead may start a builder with write, a builder may not start anything", () => {
  const lead = loadTemplate(null, "lead");
  const builder = loadTemplate(null, "builder");
  assert.deepEqual(narrow(lead, builder), { ok: true });
  assert.deepEqual(narrow(lead, lead), { ok: true }, "a sub-lead");
  const planner = loadTemplate(null, "planner");
  assert.deepEqual(narrow(planner, builder), { ok: false, widened: ["write", "ask"] });
});

test("overrides: the project's template replaces the built-in by name, whole", () => {
  const repo = scratchRepo({ "0xagent/templates/builder.md": "# Builder\n\nModel: strong\nCan: read, write\nFinish: done\n\nOnly this." });
  const t = loadTemplate(repo, "builder");
  assert.equal(t.origin, "project");
  assert.equal(t.body, "Only this.");
  assert.equal(listTemplates(repo).filter((x) => x.name === "builder").length, 1);
});

test("assemble: five layers with hashes; the session block names the run and forbids built-in subagents", () => {
  const repo = scratchRepo({ "AGENTS.md": "# a" });
  const layers = assemble(repo, loadTemplate(repo, "builder"), { runId: "r1", taskRef: "tasks/0001", depth: 2, repo }, "Do X.");
  assert.deepEqual(layers.map((l) => l.name), ["principles", "template:builder", "project", "session", "handoff"]);
  const text = render(layers);
  assert.match(text, /run r1, task tasks\/0001/);
  assert.match(text, /built-in subagents/);
  assert.match(text, /AGENTS\.md before you start/);
  assert.ok(!text.includes("# Principles"));
  assert.equal(layers.find((l) => l.name === "handoff")?.cap, CAPS.handoff);
});

test("lint names the biggest paragraph of a layer over its cap", () => {
  const repo = scratchRepo();
  mkdirSync(join(repo, "0xagent"), { recursive: true });
  writeFileSync(join(repo, "0xagent", "principles.md"), `# P\n\nshort.\n\n${"word ".repeat(250)}`);
  const issues = lint(repo);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].layer, "principles");
  assert.match(issues[0].biggestParagraph, /^word word/);
});

test("asks: the first answer wins, a second is refused with who and when", () => {
  const repo = scratchRepo();
  const id = newId("q");
  saveAsk(repo, { id, question: "Q?", options: [{ key: "a", label: "A" }, { key: "b", label: "B" }], reason: "", reversible: true, route: "now", routeWhy: "", status: "open", created: now() });
  answerAsk(repo, id, "a", "t3");
  assert.equal(getAsk(repo, id).answeredBy, "t3");
  assert.throws(() => answerAsk(repo, id, "b", "grok-bot"), /already answered by t3/);
});

test("attention: mechanics never wake Olaf; one-way doors and authority always do", () => {
  for (const t of ["worker.finished", "verifier.failed", "check.failed", "retry", "ci.flaked"]) assert.equal(routeEvent(t).route, "log", t);
  assert.equal(routeEvent("task.outcome").route, "now");
  assert.equal(routeEvent("task.outcome", { quiet: true }).route, "log");
  assert.equal(routeEvent("merge.auto").route, "digest");
  assert.equal(routeQuestion({ tier: "oneWayDoor" }).route, "now");
  assert.match(routeQuestion({ needsAuthority: true }).why, /credentials/);
});

test("doors: a Grok Bot wake file is a webhook door with its key; the door that started a task keeps it", async () => {
  const { createServer } = await import("node:http");
  const { deliver, doorFromCall, noteDoor } = await import("./delivery.ts");
  const got: { auth?: string; key?: string; body: any }[] = [];
  const server = createServer((req, res) => {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => { got.push({ auth: req.headers.authorization, key: req.headers["x-automation-key"] as string, body: JSON.parse(b) }); res.end("ok"); });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as any).port;
  const home = mkdtempSync(join(tmpdir(), "0xa-home-"));
  mkdirSync(join(home, ".config"));
  writeFileSync(join(home, ".config", "course-platform-finish-wake.env"), `WEBHOOK_URL=http://127.0.0.1:${port}/a\nexport WEBHOOK_KEY="k1"\n`);
  writeFileSync(join(home, ".config", "vault-finish-wake.env"), `WEBHOOK_URL=http://127.0.0.1:${port}/b\nWEBHOOK_KEY=k2\n`);
  const repo = scratchRepo();
  const cfg = loadConfig(repo);
  const a = doorFromCall(cfg, { door: "course-platform", isRun: false, home })!;
  const b = doorFromCall(cfg, { door: "vault", isRun: false, home })!;
  assert.equal(doorFromCall(cfg, { door: "nope", isRun: false, home }), null);
  assert.ok(!JSON.stringify(a).includes("k1"), "no secret in the door record");
  noteDoor(repo, a, "tasks/0001");
  noteDoor(repo, b, "tasks/0002"); // vault used last
  await deliver(repo, null, { kind: "tell", taskRef: "tasks/0001", text: "PR merged" });
  await deliver(repo, null, { kind: "ask", taskRef: "tasks/0002", text: "which?" });
  server.close();
  assert.deepEqual(got.map((g) => [g.auth, g.key, g.body.taskRef]), [["Bearer k1", "k1", "tasks/0001"], ["Bearer k2", "k2", "tasks/0002"]]);
  assert.equal(got[0].body.source, "0xagent");
  assert.match(got[0].body.text, /^\[0xagent\] PR merged/);
});
