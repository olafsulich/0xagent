// The light lane (2026-12-20): a docs-only change, a status flip or a copy edit is done by one
// fast-model agent that opens the PR itself, with no builder and no verifier. CI still runs, and the
// path floor still decides whether a reviewer runs. A task takes it only when it asks for it
// (`Lane: light`, or `task start --lane light`) and every path it declares is a light path; at `pr`
// the diff is checked again by code. Anything else, or anything unsure, takes the full lane.
import { claimed } from "./runs.ts";
import type { ProjectConfig } from "./config.ts";

export type Lane = "light" | "full";

export interface LaneChoice { lane: Lane; why: string; claims: string[] }

export const isLight = (p: ProjectConfig, path: string): boolean => claimed(p.light.paths, path) && !claimed(p.light.exclude, path);

const header = (body: string, key: string): string | undefined => new RegExp(`^${key}:[ \\t]*(.+?)[ \\t]*$`, "mi").exec(body)?.[1];

export function chooseLane(p: ProjectConfig, body: string, asked?: string): LaneChoice {
  if (asked && asked !== "light" && asked !== "full") throw new Error(`--lane ${asked}: use light or full`);
  const wanted = (asked ?? header(body, "Lane") ?? "full").toLowerCase();
  if (wanted !== "light") return { lane: "full", why: asked ? "started with --lane full" : "the task does not ask for the light lane", claims: [] };
  const paths = (header(body, "Paths") ?? "").split(",").map((x) => x.trim()).filter((x) => x && x !== "-");
  if (!paths.length) return { lane: "full", why: "a light task must declare its Paths", claims: [] };
  const heavy = paths.filter((x) => !isLight(p, x));
  if (heavy.length) return { lane: "full", why: `Paths that are not light (light: ${p.light.paths.join(", ")}; never: ${p.light.exclude.join(", ")}): ${heavy.join(", ")}`, claims: [] };
  return { lane: "light", why: `Lane: light and every path is a light path (${paths.join(", ")})`, claims: paths };
}

// The diff a light run may open a PR with: only light paths, inside its claims, at most maxLines.
export function lightDiffProblem(p: ProjectConfig, claims: string[], files: string[], lines: number, ignore: string[] = []): string | null {
  const own = files.filter((f) => !claimed(ignore, f));
  const heavy = own.filter((f) => !isLight(p, f));
  if (heavy.length) return `files that are not light: ${heavy.slice(0, 5).join(", ")}`;
  const outside = own.filter((f) => !claimed(claims, f));
  if (outside.length) return `files outside the task's Paths: ${outside.slice(0, 5).join(", ")}`;
  if (lines > p.light.maxLines) return `${lines} changed lines, over the light limit of ${p.light.maxLines}`;
  return null;
}
