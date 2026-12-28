// How often each app normally gets a new version, so an app that suddenly goes quiet stands out long before it is on
// the list of quiet apps (180 days, or its min_update_frequency). An app of every three weeks that is silent for three months has often stopped, or its
// recipe reads an old source.
//
// Measured, never chosen: .github/workflows/rhythm.yml writes rhythm.json every week on the branch "rhythm" (never in
// main, not published, not signed). It is not in a recipe on purpose. min_update_frequency is what a person decides; this
// is what was seen. tools/discontinued.ts reads it every day, and the weekly maintenance report lists what is off.
//
// Where the dates come from, the first with enough releases; for a recipe that reads GitHub itself, github comes first:
//   homebrew  the git history of homebrew-cask: a commit "<cask> <version>" or "Update <cask> from <old> to <version>" per
//             new version, years back. Only the messages are read, so a cask that moved to another folder keeps its
//             history. A day or so late, and Homebrew skips versions of an app that comes out very often.
//   github    the published releases of the app's own repository, without pre-releases
//   feed      the dates in the vendor's appcast
//   catalog   the versions this catalog saw itself (branch "history"), from December 2026 on
// With too few releases the rhythm is unknown: then the entry says how many were found and nothing else is derived.
//
// Usage: node tools/rhythm.ts measure --casks <log.tsv> [--history <dir>] --out <rhythm.json>
//            log.tsv: git log --no-merges --format='%as%x09%s' of homebrew-cask; GITHUB_TOKEN for the GitHub releases
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { readCasks, type CaskMark } from "./homebrew.ts";
import { checkRecipe, type Recipe } from "./recipe.ts";
import { readReleaseDates, repoOf } from "./repos.ts";

const ROOT = resolve(import.meta.dirname, "..");
const DAY = 86_400_000;
export const SOURCES = ["homebrew", "github", "feed", "catalog"] as const;
export type Source = (typeof SOURCES)[number];
/** Fewer releases than this is no rhythm. */
export const MIN_RELEASES = 7;
/** What counts is recent: the last 3 years, or the last 5 when those hold too few releases. */
const WINDOWS = [3 * 365, 5 * 365];
/**
 * Quieter than usual: longer than twice the longest pause, and at least two months. Tried on 5 years of homebrew-cask for
 * the apps of this catalog (December 2026): about one app a week would be named that later had a new version after all.
 * With 1.5 times the longest pause that is more than two, with 5 times the usual pause six.
 */
const TIMES = 2;
const MIN_DAYS = 60;

export interface Release { at: string; version?: string }
export interface Rhythm {
  id: string;
  source: Source;
  /** Days with a release in the time looked at, and since when that is. */
  releases: number;
  since: string;
  /**
   * The median and the longest number of days between two releases, also when a pause began before that time and ended in
   * it: an app that comes back after years with a few quick versions can be quiet for years again. Not there with fewer
   * than MIN_RELEASES.
   */
  every?: number;
  longest?: number;
  last: Release;
}
export interface RhythmFile { schema: "oar.rhythm.v1"; measured_at: string; apps: Rhythm[] }

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TOKEN = "([a-z0-9][a-z0-9@._+-]*)";
const PR = "(?: \\(#\\d+\\))?$";
const BUMPS = [new RegExp(`^(?:Update|Upgrade) ${TOKEN} (?:from \\S+ )?to v?(\\S+)${PR}`), new RegExp(`^${TOKEN}:? v?(\\d\\S*)${PR}`), new RegExp(`^(?:Update )?${TOKEN}(?::? update)? (?:to )?v?(\\d\\S*)${PR}`)];

/** The new versions in the messages of homebrew-cask, per cask under its name now; each version at the first date it was seen. */
export function caskReleases(log: string, casks: CaskMark[]): Map<string, Release[]> {
  const now = new Map<string, string>();
  for (const c of casks) for (const old of Array.isArray(c.old_tokens) ? c.old_tokens : []) if (typeof old === "string") now.set(old, c.token);
  for (const c of casks) now.set(c.token, c.token);
  const seen = new Map<string, Map<string, string>>();
  for (const line of log.split("\n")) {
    const [at, message = ""] = line.split("\t");
    if (!at || !DATE_RE.test(at)) continue;
    const m = BUMPS.map((re) => re.exec(message)).find((x) => x);
    if (!m) continue;
    const token = now.get(m[1]!);
    if (!token) continue;
    const versions = seen.get(token) ?? new Map<string, string>();
    seen.set(token, versions);
    const first = versions.get(m[2]!);
    if (!first || at < first) versions.set(m[2]!, at);
  }
  return new Map([...seen].map(([token, v]) => [token, [...v].map(([version, at]) => ({ at, version })).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))]));
}

/** Every date in an appcast, each with its version when the item names one. */
export function feedReleases(xml: string): Release[] {
  const text = xml.replace(/<!--[\s\S]*?-->|<description\b[\s\S]*?<\/description>/g, "");
  return [...text.matchAll(/<item\b[\s\S]*?<\/item>/g)].flatMap(([item]) => {
    const at = Date.parse(/<pubDate>([^<]*)<\/pubDate>/.exec(item)?.[1]?.trim() ?? "");
    return Number.isNaN(at) ? [] : [{ at: new Date(at).toISOString().slice(0, 10) }];
  });
}

/** The rhythm of the releases of one source; undefined without any in the last 5 years. */
export function rhythm(id: string, source: Source, releases: Release[], now: number): Rhythm | undefined {
  const known = releases.filter((r) => DATE_RE.test(r.at) && Date.parse(r.at) <= now).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  for (const [i, window] of WINDOWS.entries()) {
    const from = now - window * DAY;
    const recent = known.filter((r) => Date.parse(r.at) >= from);
    const days = [...new Set(recent.map((r) => r.at))];
    const before = known.findLast((r) => Date.parse(r.at) < from)?.at;
    if (days.length < MIN_RELEASES && i < WINDOWS.length - 1) continue;
    if (!days.length) return undefined;
    const all = before ? [before, ...days] : days;
    const pauses = all.slice(1).map((d, k) => Math.round((Date.parse(d) - Date.parse(all[k]!)) / DAY)).sort((a, b) => a - b);
    const enough = days.length >= MIN_RELEASES;
    return { id, source, releases: days.length, since: days[0]!, ...(enough && { every: pauses[Math.floor(pauses.length / 2)]!, longest: pauses.at(-1)! }), last: recent.at(-1)! };
  }
  return undefined;
}

/** The first source with a rhythm; when none has, the one with the most releases. */
export function choose(list: (Rhythm | undefined)[]): Rhythm | undefined {
  const known = list.filter((r) => r !== undefined);
  return known.find((r) => r.longest !== undefined) ?? known.sort((a, b) => b.releases - a.releases)[0];
}

/** Whether `days` without a release is much longer than this app ever was quiet. */
export const unusual = (r: Pick<Rhythm, "longest"> | undefined, days: number): boolean => r?.longest !== undefined && days > Math.max(MIN_DAYS, TIMES * r.longest);

/** rhythm.json as it was measured; an entry that does not fit is left out, and no file at all is no rhythm. */
export function readRhythm(doc: unknown): Map<string, Rhythm> {
  const out = new Map<string, Rhythm>();
  const d = doc as RhythmFile | undefined;
  if (d?.schema !== "oar.rhythm.v1" || !Array.isArray(d.apps)) return out;
  const whole = (n: unknown) => Number.isSafeInteger(n) && (n as number) >= 0;
  for (const a of d.apps) {
    if (typeof a?.id !== "string" || !SOURCES.includes(a.source) || !whole(a.releases) || !DATE_RE.test(a.since) || !DATE_RE.test(a.last?.at)) continue;
    if ((a.every !== undefined || a.longest !== undefined) && !(whole(a.every) && whole(a.longest))) continue;
    out.set(a.id, a);
  }
  return out;
}

const PARALLEL = 16;
async function readFeed(url: string): Promise<Release[]> {
  try {
    const res = await fetch(url, { headers: { "User-Agent": "oar-catalog-verify" }, signal: AbortSignal.timeout(20_000) });
    return res.ok ? feedReleases((await res.text()).slice(0, 5 * 1024 * 1024)) : [];
  } catch {
    return [];
  }
}

function ownReleases(dir: string | undefined, id: string): Release[] {
  const file = dir && join(dir, `${id}.json`);
  if (!file || !existsSync(file)) return [];
  const doc = JSON.parse(readFileSync(file, "utf8")) as { entries?: { kind?: string; at?: string; version?: string; signed_at?: string; file_date?: string; first_seen_unknown?: boolean }[] };
  // When it was signed or the date of its file, else when the catalog first saw it; one that was already out then has none.
  return (doc.entries ?? []).flatMap((e) => {
    const at = e.signed_at ?? e.file_date ?? (e.first_seen_unknown ? undefined : e.at);
    return e.kind === "version" && at && e.version ? [{ at: at.slice(0, 10), version: e.version }] : [];
  });
}

async function main(): Promise<void> {
  const [step, ...a] = process.argv.slice(2);
  const arg = (k: string) => (a.includes(k) ? a[a.indexOf(k) + 1] : undefined);
  const log = arg("--casks");
  const out = arg("--out");
  const token = process.env.GITHUB_TOKEN;
  if (step !== "measure" || !log || !out || !token) throw new Error("usage: GITHUB_TOKEN=... node tools/rhythm.ts measure --casks <log.tsv> [--history <dir>] --out <rhythm.json>");
  const now = Date.now();
  const recipes = readdirSync(join(ROOT, "recipes")).filter((f) => f.endsWith(".yaml")).sort().map((f) => checkRecipe(f, parse(readFileSync(join(ROOT, "recipes", f), "utf8"))));
  const casks = await readCasks();
  const bumps = caskReleases(readFileSync(log, "utf8"), casks);
  // Half of the casks without one version in 5 years means that the messages changed, not that the apps stopped.
  if (bumps.size < casks.length / 2) throw new Error(`only ${bumps.size} of ${casks.length} casks have a version in the history of homebrew-cask`);
  const renamed = new Map(casks.flatMap((c) => (Array.isArray(c.old_tokens) ? c.old_tokens.map((t) => [t as string, c.token] as const) : [])));
  const cask = (r: Recipe) => bumps.get(renamed.get(r.sources.homebrew ?? "") ?? r.sources.homebrew ?? "") ?? [];
  const homebrew = new Map(recipes.map((r) => [r.id, rhythm(r.id, "homebrew", cask(r), now)]));
  const without = recipes.filter((r) => homebrew.get(r.id)?.longest === undefined);
  const onGithub = (r: Recipe) => r.install.version_from.type === "github";
  const repos = await readReleaseDates([...new Set([...without, ...recipes.filter(onGithub)].map(repoOf).filter((n) => n !== null))], token);
  const feeds = new Map<string, Release[]>();
  const ask = without.filter((r) => r.install.version_from.type === "sparkle");
  let next = 0;
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    while (next < ask.length) {
      const r = ask[next++]!;
      if (r.install.version_from.type === "sparkle") feeds.set(r.id, await readFeed(r.install.version_from.feed));
    }
  }));
  const apps = recipes.flatMap((r) => {
    const github = rhythm(r.id, "github", (repos.get(repoOf(r) ?? "") ?? []).map((at) => ({ at })), now);
    const found = choose([
      ...(onGithub(r) ? [github, homebrew.get(r.id)] : [homebrew.get(r.id), github]),
      rhythm(r.id, "feed", feeds.get(r.id) ?? [], now),
      rhythm(r.id, "catalog", ownReleases(arg("--history"), r.id), now),
    ]);
    return found ? [found] : [];
  });
  writeFileSync(out, `{\n"schema": "oar.rhythm.v1",\n"measured_at": ${JSON.stringify(new Date(now).toISOString().replace(/\.\d{3}Z$/, "Z"))},\n"apps": [\n${apps.map((x) => JSON.stringify(x)).join(",\n")}\n]\n}\n`);
  const known = apps.filter((x) => x.longest !== undefined);
  console.log(`${recipes.length} recipes: ${known.length} with a rhythm (${SOURCES.map((s) => `${s} ${known.filter((x) => x.source === s).length}`).join(", ")}), ${apps.length - known.length} with too few releases, ${recipes.length - apps.length} without any date.`);
}

if (import.meta.main) await main();
