// Decision pages (docs/design/factory.md §7): anything that needs Olaf is one short page, after
// S03E04's "system diff": the answer in two lines, numbered decisions (1a recommended, 1b), before and
// after rows that changed, the proof, the links. He answers the page at once: "1b, 2a is fine".
import { join } from "node:path";
import { stateDir } from "./config.ts";
import { readJson, writeJson } from "./fsx.ts";
import { answerAsk, getAsk, listAsks, newId, now } from "./store.ts";
import type { Ask } from "./store.ts";

export interface BeforeAfter { row: string; before: string; after: string }

export interface Page {
  id: string;
  taskRef?: string;
  answer: string;
  decisions: string[]; // ask ids, numbered from 1 in this order
  beforeAfter: BeforeAfter[];
  proof?: string;
  links: string[];
  created: string;
}

const pageFile = (main: string, id: string): string => join(stateDir(main), "pages", `${id}.json`);
export const getPage = (main: string, id: string): Page | null => readJson<Page | null>(pageFile(main, id), null);
export const isPageId = (id: string): boolean => /^p\d/.test(id);

const letter = (i: number): string => String.fromCharCode(97 + i);

// "row|before|after", as the CLI takes it.
export function parseBeforeAfter(v: string): BeforeAfter {
  const [row, before, after] = v.split("|").map((s) => s.trim());
  if (!row || before === undefined || after === undefined) throw new Error(`--before-after "${v}": use "row|before|after"`);
  return { row, before, after };
}

export function makePage(main: string, p: Omit<Page, "id" | "created" | "decisions"> & { decisions?: string[] }): Page {
  const page: Page = { id: newId("p"), created: now(), decisions: [], ...p, links: p.links.filter(Boolean) } as Page;
  page.decisions = p.decisions ?? [];
  writeJson(pageFile(main, page.id), page);
  return page;
}

// The open asks Olaf still owes on a task: what a page about that task carries as its decisions.
export const openAsksFor = (main: string, taskRef?: string): string[] =>
  taskRef ? listAsks(main, { status: "open" }).filter((q) => q.taskRef === taskRef && q.route === "now").map((q) => q.id) : [];

export function renderPage(main: string, page: Page, cmd = "0xagent"): string {
  const asks = page.decisions.map((id) => getAsk(main, id));
  const out: string[] = [];
  out.push(`${page.taskRef ? `${page.taskRef}: ` : ""}${page.answer.trim()}`);
  if (asks.length) {
    out.push("", "Decisions:");
    asks.forEach((q: Ask, i) => {
      out.push(`${i + 1}. ${q.question}${q.reversible ? "" : " (hard to undo)"}`);
      q.options.forEach((o, j) => out.push(`   ${i + 1}${letter(j)}) ${o.label}${o.key === q.recommended ? " (recommended)" : ""}`));
      if (q.reason) out.push(`   Why: ${q.reason}`);
    });
  }
  if (page.beforeAfter.length) {
    out.push("", "Before → after:");
    for (const r of page.beforeAfter) out.push(`- ${r.row}: ${r.before} → ${r.after}`);
  }
  if (page.proof?.trim()) out.push("", `Proof: ${page.proof.trim()}`);
  if (page.links.length) out.push("", `Links: ${page.links.join(" · ")}`);
  if (asks.length) out.push("", `Answer: \`${cmd} answer ${page.id} "${asks.map((q, i) => `${i + 1}${letter(Math.max(0, q.options.findIndex((o) => o.key === q.recommended)))}`).join(", ")}"\` (or any option per number, or free text for one ask: \`${cmd} answer <ask-id> <text>\`)`);
  return out.join("\n");
}

// "1b, 2a is fine" → the asks it settles. Numbers not mentioned stay open.
export function answerPage(main: string, pageId: string, text: string, door: string): Ask[] {
  const page = getPage(main, pageId);
  if (!page) throw new Error(`no page ${pageId}`);
  const picks = [...text.matchAll(/\b(\d+)\s*([a-z])\b/gi)].map((m) => ({ n: Number(m[1]), l: m[2].toLowerCase() }));
  if (!picks.length) throw new Error(`answer ${pageId} "<number><letter>, ...", e.g. "1b, 2a"`);
  const out: Ask[] = [];
  for (const { n, l } of picks) {
    const askId = page.decisions[n - 1];
    if (!askId) throw new Error(`${pageId} has no decision ${n}`);
    const q = getAsk(main, askId);
    const opt = q.options[l.charCodeAt(0) - 97];
    if (!opt) throw new Error(`decision ${n} has no option ${n}${l}`);
    out.push(answerAsk(main, askId, `${opt.key}) ${opt.label} (page ${pageId}: "${text.trim()}")`, door));
  }
  return out;
}
