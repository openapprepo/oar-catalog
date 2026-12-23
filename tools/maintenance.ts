// The maintenance report: one issue, "Maintenance report", that a maintainer reads once a week to see what needs work.
// Written again by .github/workflows/maintenance.yml every Monday and by hand; nothing in it is decided here, it only
// lists what the other checks already know, oldest first:
//
//   - Apps whose entry in versions.json was not confirmed for more than 24 hours (the source or download fails).
//   - Open issues of the hourly runs ("run warning"), with their age.
//   - Apps that status.json marks deprecated or install-failing, and apps that will be deprecated within 30 days because
//     no new version came within min_update_frequency.
//   - Apps with a withheld version (withheld/<id>.yaml), and whether versions.json still names that version: when it no
//     longer does, the vendor moved on and the file can go.
//   - What the last daily run of tools/discontinued.ts found: apps that may have stopped, and apps that are quiet for
//     longer than their term by the real release date.
//   - The last 7 days of stats.jsonl (tools/stats.ts), when the workflow found one.
//
// The published files are read as data for a report, not trusted for anything else: a field that does not fit is left out.
//
//   node tools/maintenance.ts --versions <versions.json> --status <status.json> [--issues <issues.json>] [--stats <stats.jsonl>]
//                             [--discontinued <found.json>] [--out <report.md>]

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { report as discontinued, type Found } from "./discontinued.ts";
import { checkRecipe, MIN_UPDATE_FREQUENCY, type Recipe } from "./recipe.ts";
import { parseLines, week } from "./stats.ts";

const ROOT = resolve(import.meta.dirname, "..");
const DAY = 86_400_000;
const STALE_AFTER = DAY;
const SOON_DAYS = 30;
const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

export interface Inputs {
  versions: unknown;
  status: unknown;
  /** Open issues as gh lists them: number, title, createdAt. */
  issues?: unknown;
  stats?: string;
  /** found.json of the last run of discontinued.yml. */
  discontinued?: Found;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const time = (v: unknown): string | undefined => (typeof v === "string" && TIME_RE.test(v) ? v : undefined);
const days = (from: string, now: number) => Math.floor((now - Date.parse(from)) / DAY);
const age = (from: string, now: number) => {
  const d = days(from, now);
  return d >= 1 ? `${d} day${d === 1 ? "" : "s"}` : `${Math.max(1, Math.floor((now - Date.parse(from)) / 3_600_000))} h`;
};
/** Text from a published file or an issue title, safe in one Markdown table cell. */
const cell = (s: string) => s.replace(/[\r\n|<>`[\]]/g, " ").slice(0, 120);

export function report(recipes: Recipe[], input: Inputs, now = Date.now()): string {
  const byId = new Map(recipes.map((r) => [r.id, r]));
  const out: string[] = [`Written ${new Date(now).toISOString().replace(/\.\d{3}Z$/, "Z")}. Each list is oldest first.`];

  // Entries not confirmed for 24 hours.
  const entries = isObj(input.versions) && Array.isArray(input.versions.versions) ? input.versions.versions.filter(isObj) : [];
  const stale = entries
    .map((e) => ({ id: typeof e.id === "string" && ID_RE.test(e.id) && byId.has(e.id) ? e.id : "", version: typeof e.version === "string" ? e.version : "?", last: time(e.last_seen) }))
    .filter((e) => e.id && e.last && now - Date.parse(e.last) > STALE_AFTER)
    .sort((a, b) => (a.last! < b.last! ? -1 : 1));
  const listed = recipes.filter((r) => typeof r.install.version_from === "object");
  const missing = listed.filter((r) => !entries.some((e) => e.id === r.id)).map((r) => r.id);
  out.push("", `## Not confirmed for more than 24 hours (${stale.length})`, "");
  if (stale.length) {
    out.push("| App | Version | Last confirmed | For |", "| --- | --- | --- | --- |");
    for (const e of stale) out.push(`| \`${e.id}\` | ${cell(e.version)} | ${e.last} | ${age(e.last!, now)} |`);
  } else out.push("None.");
  if (missing.length) out.push("", `No entry at all (${missing.length}): ${missing.map((id) => `\`${id}\``).join(", ")}.`);

  // Open issues of the hourly runs.
  const issues = (Array.isArray(input.issues) ? input.issues : [])
    .filter(isObj)
    .map((i) => ({ number: Number.isSafeInteger(i.number) ? (i.number as number) : 0, title: typeof i.title === "string" ? i.title : "", at: time(i.createdAt) }))
    .filter((i) => i.number > 0 && i.at)
    .sort((a, b) => (a.at! < b.at! ? -1 : 1));
  out.push("", `## Open run warnings (${issues.length})`, "");
  if (issues.length) {
    out.push("| Issue | Open for |", "| --- | --- |");
    for (const i of issues) out.push(`| #${i.number} ${cell(i.title)} | ${age(i.at!, now)} |`);
  } else out.push("None.");

  // Status: deprecated, install failing, and deprecated soon.
  const apps = isObj(input.status) && Array.isArray(input.status.apps) ? input.status.apps.filter(isObj) : [];
  const marked = apps
    .map((a) => ({ id: typeof a.id === "string" && byId.has(a.id) ? a.id : "", failing: time(a.install_failing_since), dep: isObj(a.deprecated) ? { since: time(a.deprecated.since), reason: typeof a.deprecated.reason === "string" ? a.deprecated.reason : "?", removed: time(a.deprecated.removed_after) } : undefined }))
    .filter((a) => a.id);
  const deprecated = marked.filter((a) => a.dep?.since).sort((a, b) => (a.dep!.since! < b.dep!.since! ? -1 : 1));
  const failing = marked.filter((a) => a.failing && !a.dep).sort((a, b) => (a.failing! < b.failing! ? -1 : 1));
  const done = new Set(deprecated.map((a) => a.id));
  const soon = entries
    .map((e) => {
      const r = typeof e.id === "string" ? byId.get(e.id) : undefined;
      const first = time(e.first_seen);
      if (!r || !first || done.has(r.id)) return undefined;
      const at = Date.parse(first) + (r.min_update_frequency ?? MIN_UPDATE_FREQUENCY.default) * DAY;
      return at - now <= SOON_DAYS * DAY ? { id: r.id, version: typeof e.version === "string" ? e.version : "?", first, at } : undefined;
    })
    .filter((x) => x !== undefined)
    .sort((a, b) => a.at - b.at);
  out.push("", `## Deprecated (${deprecated.length})`, "");
  if (deprecated.length) {
    out.push("| App | Why | Since | Removed after |", "| --- | --- | --- | --- |");
    for (const a of deprecated) out.push(`| \`${a.id}\` | ${cell(a.dep!.reason)} | ${a.dep!.since} | ${a.dep!.removed ?? "?"} |`);
  } else out.push("None.");
  out.push("", `## Install failing (${failing.length})`, "");
  out.push(failing.length ? failing.map((a) => `- \`${a.id}\` since ${a.failing} (${age(a.failing!, now)})`).join("\n") : "None.");
  // Withheld versions: still the current one, or can the file go?
  const current = new Map(entries.filter((e) => typeof e.id === "string" && typeof e.version === "string").map((e) => [e.id as string, e.version as string]));
  const sep = (v: string) => v.replace(/[._-]/g, ".");
  const withheld = apps
    .map((a) => {
      const w = isObj(a.withheld) ? a.withheld : undefined;
      const id = typeof a.id === "string" && byId.has(a.id) ? a.id : "";
      return w && id && typeof w.version === "string" ? { id, version: w.version, reason: typeof w.reason === "string" ? w.reason : "?", since: time(w.since) ?? "?", now: current.get(id) } : undefined;
    })
    .filter((x) => x !== undefined)
    .sort((a, b) => (a.since < b.since ? -1 : 1));
  out.push("", `## Withheld versions (${withheld.length})`, "");
  if (withheld.length) {
    out.push("| App | Version | Why | Since | Now |", "| --- | --- | --- | --- | --- |");
    for (const w of withheld) {
      const state = w.now === undefined ? "no entry" : sep(w.now) === sep(w.version) ? "still the current version" : `${cell(w.now)}: the file can go`;
      out.push(`| \`${w.id}\` | ${cell(w.version)} | ${cell(w.reason)} | ${w.since} | ${state} |`);
    }
  } else out.push("None.");
  out.push("", `## Deprecated within ${SOON_DAYS} days without a new version (${soon.length})`, "");
  if (soon.length) {
    out.push("| App | Version | Since | Deprecated on |", "| --- | --- | --- | --- |");
    for (const s of soon) out.push(`| \`${s.id}\` | ${cell(s.version)} | ${s.first.slice(0, 10)} | ${new Date(s.at).toISOString().slice(0, 10)} |`);
  } else out.push("None.");

  // Apps that may have stopped, and quiet apps.
  out.push("", input.discontinued ? discontinued(input.discontinued).trimEnd() : "## Apps that may have stopped\n\nThe daily check left no result.");

  // The week in numbers.
  out.push("", "## The last 7 days", "");
  out.push(input.stats !== undefined ? week(parseLines(input.stats), now) : "No stats.jsonl found.");
  return out.join("\n") + "\n";
}

function loadRecipes(): Recipe[] {
  return readdirSync(join(ROOT, "recipes"))
    .filter((f) => f.endsWith(".yaml"))
    .sort()
    .map((f) => checkRecipe(f, parse(readFileSync(join(ROOT, "recipes", f), "utf8"))));
}

function readJson(file: string | undefined): unknown {
  if (!file || !existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

function main(): void {
  const a = process.argv.slice(2);
  const arg = (name: string) => {
    const i = a.indexOf(name);
    return i >= 0 ? a[i + 1] : undefined;
  };
  const statsFile = arg("--stats");
  const md = report(loadRecipes(), {
    versions: readJson(arg("--versions")),
    status: readJson(arg("--status")),
    issues: readJson(arg("--issues")),
    discontinued: readJson(arg("--discontinued")) as Found | undefined,
    ...(statsFile && existsSync(statsFile) && { stats: readFileSync(statsFile, "utf8") }),
  });
  const out = arg("--out");
  if (out) writeFileSync(out, md);
  else process.stdout.write(md);
}

if (import.meta.main) main();
