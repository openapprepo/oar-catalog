// The signs that an app stopped, and what they are worth together. Used by tools/discontinued.ts.
//
// Strong, one is enough for an issue:
//   homebrew-*       Homebrew marks the cask as stopped (tools/homebrew.ts)
//   archived         the vendor archived the app's GitHub repository
//   repository-gone  that repository does not exist any more
//   statement        the vendor writes that the app stops: on the homepage, or in the repository's description, README or
//                    latest release. Only a sentence that is about the app, and only one that was not there when this
//                    check first looked at the app: what was there from the start goes in the report once, for a person
// Weak, an issue only when two of different kinds come together:
//   page             the homepage is gone (404, 410) or leads to another site
//   download         the app's version or download could not be confirmed for a week
//   quiet            no release for longer than 365 days or the recipe's min_update_frequency, by the real release date; or much longer than the app
//                    ever was quiet before (tools/rhythm.ts). A stable app can be quiet for years, so alone it is only a line in the weekly report
//
// The real release date is when the developer signed the app, else the date of the file on the vendor's server, else the
// date in the vendor's update feed, else the latest GitHub release, else the day Homebrew got that same version, and only
// then first_seen, which starts when this catalog first saw the version.
import { compareVersions, MIN_UPDATE_FREQUENCY, type Recipe } from "./recipe.ts";
import type { Repo } from "./repos.ts";
import { unusual, type Rhythm } from "./rhythm.ts";
import { released } from "./site.ts";
import { jsonPath, siteOf } from "./verify.ts";

const DAY = 86_400_000;
/** Without a release for this long being quiet is a weak sign, unless its recipe has a min_update_frequency of its own. The report names the app sooner, after MIN_UPDATE_FREQUENCY.default. */
export const QUIET_DAYS = 365;
const DOWNLOAD_DAYS = 7;
/** Homebrew or GitHub had a new version this long after the date of ours: then ours is not the latest. */
const LATER_DAYS = 30;

export const STRONG = ["homebrew", "archived", "repository-gone", "statement"] as const;
export const WEAK = ["page", "download", "quiet"] as const;
export type Kind = (typeof STRONG)[number] | (typeof WEAK)[number];
export const isStrong = (k: Kind): boolean => (STRONG as readonly string[]).includes(k);

export interface Signal {
  kind: Kind;
  /** What tells this sign apart from another of its kind: Homebrew's reason, or the sentence. */
  key: string;
  /** Evidence, one line of Markdown made here; text of others is in a code span. */
  text: string;
  /** YYYY-MM-DD: the date of the event when it is known, else when this check first saw it (tools/discontinued.ts). */
  since?: string;
}

/** Text of others on one line in a code span: no Markdown, no mention that sends mail. */
export const quote = (s: string, max = 300): string => {
  const t = s.replace(/[`\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e]/g, " ").replace(/\s+/g, " ").trim();
  return `\`${t.length > max ? `${t.slice(0, max)}…` : t}\``;
};

const ENDS = String.raw`discontinued|sunset(?:ted|ting)?|retired|retiring|abandoned|unmaintained|archived|end[- ]of[- ]life|shut(?:ting)? down|going away`;
/** Words for an end that are hardly ever about a system requirement. */
const ENDED_RE = new RegExp(
  [
    String.raw`\b(?:is|are|was|were|be|been|being|now)\s+(?:(?:now|officially|permanently|being|no longer)\s+)?(?:${ENDS})\b`,
    String.raw`\b(?:will|to)\s+(?:sunset|shut down|retire|be (?:${ENDS}))\b`,
    String.raw`\b(?:sunsets|shuts down|retires)\s+(?:on|in)\b`,
    String.raw`\breach(?:es|ed|ing)?\s+(?:its\s+|the\s+)?end[- ]of[- ](?:life|support)\b`,
    String.raw`\b(?:discontinuing|sunsetting|winding down|saying goodbye to|stopped (?:the )?development|(?:have|has|are) (?:stopped|ceas(?:ed|ing)|end(?:ed|ing)) (?:the )?(?:active )?development)\b`,
    String.raw`\bno longer\s+(?:\w+ly\s+)?(?:be\s+|being\s+)?(?:maintained|developed|in (?:active )?development|under (?:active )?development)\b`,
    String.raw`\bnot\s+(?:being\s+)?(?:actively\s+)?maintained\b`,
    String.raw`\blooking for (?:a )?(?:new )?maintainers?\b`,
  ].join("|"),
  "i",
);
/** Words that are as often about an old macOS or an old version; those need a sentence without one. */
const SUPPORT_RE = /\bno longer\s+(?:\w+ly\s+)?(?:be\s+|being\s+)?(?:supported|updated|available|offered)\b|\b(?:is|are|been|now) deprecated\b|\bsupport (?:has ended|ends|will end)\b/i;
const SYSTEM_RE = /\b(?:mac ?os|os x|ios|ipados|windows|linux|android|intel|x86|32-bit|catalina|mojave|sierra|big sur|monterey|ventura|sonoma|python|java|api|plug-?ins?|extensions?|versions?|v?\d+\.\d+)\b/i;
const THIS_RE = /\bthis (?:mac |desktop )?(?:app|application|project|product|program|repo|repository|software|tool)\b/i;

/** The readable text of an HTML page or a Markdown file, a line per block. */
export function readable(html: string): string {
  return html
    .replace(/<(script|style|noscript|svg|template)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<\/?(?:p|div|li|h[1-6]|br|tr|td|section|header|footer|article|title|ul|ol|main|nav|button)\b[^>]*>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/&nbsp;|&#160;/g, " ").replace(/&(?:#39|#x27|rsquo|apos);|’/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&")
    .replace(/[*_#>|]+/g, " ");
}

/** About a package, a mirror or a fork that someone else keeps: "not maintained by the Example developers". */
const BY_RE = /\b(?:not|n't)\s+(?:(?:actively|officially)\s+)?maintained(?:,[^.]*?)?\s+(?:or \w+\s+)?by\b/i;
/** Something that was already ended, as the subject of the sentence. */
const PASSIVE_RE = /\b(?:is|are|was|were|been|being|now)\s+(?:\w+\s+)?(?:deprecated|discontinued|archived|abandoned|retired|unmaintained)\b/i;

/** The sentences in `text` in which someone says that the app `name` stops. */
export function statements(text: string, name: string): string[] {
  // Not a part of another name (@example/cli, example-cli), nor one version of the app (Example v1, Example 2.x).
  const about = new RegExp(`(?<![\\p{L}\\p{N}@/-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}@/]|-\\p{L}|\\s+v?\\d)`, "iu");
  const out = new Set<string>();
  for (const block of text.split(/\n/)) {
    for (const raw of block.split(/(?<=[.!?])\s+/)) {
      const s = raw.replace(/\s+/g, " ").trim();
      if (s.length < 10 || s.length > 600 || !(about.test(s) || THIS_RE.test(s))) continue;
      if (BY_RE.test(s)) continue;
      // "The repository for Other was archived, so Example uses a fork": the app is named only after what ended.
      const ended = PASSIVE_RE.exec(s);
      if (ended && !THIS_RE.test(s) && s.search(about) > ended.index) continue;
      if (ENDED_RE.test(s) || (SUPPORT_RE.test(s) && !SYSTEM_RE.test(s.replace(about, " ")))) out.add(s.slice(0, 300));
    }
  }
  return [...out].slice(0, 5);
}

export interface Page {
  /** 0 when there was no answer. */
  status: number;
  url: string;
  html: string;
}
export interface Version {
  version: string;
  app_signed_at?: string;
  last_modified?: string;
  /** The date the vendor's own update feed gives for this version (feedDate). Never in versions.json. */
  feed_date?: string;
  /** The day Homebrew's cask got this same version (tools/rhythm.ts). Never in versions.json. */
  homebrew_date?: string;
  first_seen?: string;
  last_seen?: string;
}
type App = Pick<Recipe, "id" | "name" | "homepage" | "install" | "min_update_frequency">;

/**
 * The release date a vendor's update feed gives for `version`, as YYYY-MM-DD: `pubDate` in the first item of an appcast,
 * `releaseDate` in an electron update file, `pub_date` at the top of a JSON feed (Tauri's updater format). Undefined when
 * the feed is about another version, or has no date that can be read or one after `now`.
 */
export function feedDate(r: Pick<Recipe, "install">, text: string, version: string, now: number): string | undefined {
  const vf = r.install.version_from;
  let raw: unknown;
  if (vf.type === "sparkle") {
    const item = /<item\b[\s\S]*?<\/item>/.exec(text.replace(/<!--[\s\S]*?-->|<description\b[\s\S]*?<\/description>/g, ""))?.[0] ?? "";
    const versions = [...item.matchAll(/sparkle:(?:shortVersionString|version)(?:\s*=\s*["']([^"']*)["']|>([^<]*)<)/g)].map((m) => (m[1] ?? m[2])!.trim());
    if (versions.includes(version)) raw = /<pubDate>([^<]*)<\/pubDate>/.exec(item)?.[1];
  } else if (vf.type === "electron") {
    const top = (key: string) => new RegExp(`^${key}:[ \\t]*(['"]?)(.*?)\\1[ \\t]*\\r?$`, "m").exec(text)?.[2];
    if (top("version") === version) raw = top("releaseDate");
  } else if (vf.type === "json") {
    try {
      const doc = JSON.parse(text);
      if (jsonPath(doc, vf.version) === version) raw = doc.pub_date;
    } catch {
      return undefined;
    }
  }
  const at = typeof raw === "string" ? Date.parse(raw.trim()) : NaN;
  return Number.isNaN(at) || at > now ? undefined : new Date(at).toISOString().slice(0, 10);
}

/** The nearest thing to the release date of the current version, and where it comes from. */
export function releaseDate(v: Version | undefined, repo: Repo | null | undefined): { at: string; from: string } | undefined {
  const r = released(v);
  if (r) return { at: r.at.slice(0, 10), from: r.from === "signature" ? "signed by the developer" : "date of the file" };
  if (v?.feed_date) return { at: v.feed_date, from: "vendor's update feed" };
  if (repo?.releases[0]) return { at: repo.releases[0].at, from: "GitHub release" };
  if (v?.homebrew_date) return { at: v.homebrew_date, from: "day Homebrew got it" };
  return v?.first_seen ? { at: v.first_seen.slice(0, 10), from: "first seen by this catalog" } : undefined;
}

export interface Quiet { version: string; released: string; from: string; days: number; term: number; /** Set when it is quieter than this app ever was: its normal rhythm. */ habit?: Rhythm; /** It was quiet for at least this long before, and went on: its longest pause. */ before?: number; /** Long enough for the report, not yet a sign. */ early?: true; elsewhere?: string }
/**
 * How long the app is quiet when that is longer than its term, or much longer than it ever was before; undefined otherwise. `elsewhere`: the newer
 * version Homebrew has, or the date of a later one. Then the app is not quiet, but the recipe may read an old source.
 */
export function quiet(r: App, v: Version | undefined, repo: Repo | null | undefined, homebrew: string | undefined, now: number, rhythm?: Rhythm): Quiet | undefined {
  const date = releaseDate(v, repo);
  if (!v || !date) return undefined;
  const days = Math.floor((now - Date.parse(date.at)) / DAY);
  const term = r.min_update_frequency ?? MIN_UPDATE_FREQUENCY.default;
  // The rhythm only of an app without a term of its own: a maintainer who set one knows the app.
  const odd = r.min_update_frequency === undefined && unusual(rhythm, days);
  if (days <= term && !odd) return undefined;
  const before = r.min_update_frequency === undefined && rhythm?.longest !== undefined && days <= rhythm.longest ? rhythm.longest : undefined;
  const early = !odd && days <= (r.min_update_frequency ?? QUIET_DAYS);
  const brew = homebrew?.split(",")[0];
  const newer = brew !== undefined && /^\d+(\.\d+)+$/.test(brew) && /^\d+(\.\d+)+$/.test(v.version) && compareVersions(brew, v.version) > 0;
  // Or the source of its rhythm had a version long after ours, whatever that one is called.
  const later = !newer && rhythm !== undefined && Date.parse(rhythm.last.at) - Date.parse(date.at) > LATER_DAYS * DAY;
  return { version: v.version, released: date.at, from: date.from, days, term, ...(odd && { habit: rhythm }), ...(before !== undefined && { before }), ...(early && { early }), ...((newer || later) && { elsewhere: newer ? brew : `a version of ${rhythm!.last.at}` }) };
}

/** Every sign of our own about one app, from what was read. What could not be read gives no sign. */
export function signals(r: App, seen: { repoName: string | null; repo: Repo | null | undefined; page: Page | undefined; version: Version | undefined; quiet: Quiet | undefined }, now: number): Signal[] {
  const out: Signal[] = [];
  const add = (kind: Kind, key: string, text: string, since?: string) => out.push({ kind, key, text, ...(since && { since }) });
  const { repo, repoName, page } = seen;
  const link = `https://github.com/${repoName}`;
  if (repo === null) add("repository-gone", "gone", `Its GitHub repository [${repoName}](${link}) does not exist any more.`);
  if (repo?.archived) add("archived", "archived", `Its GitHub repository [${repoName}](${link}) is archived.`, repo.archivedAt);
  if (repo) for (const s of statements(readable(`${repo.description}\n${repo.readme}\n${repo.releases[0]?.text ?? ""}`), r.name)) add("statement", s, `The [GitHub repository](${link}) says: ${quote(s)}`);
  if (page) {
    const ok = page.status >= 200 && page.status < 300;
    const asked = siteOf(new URL(r.homepage).hostname);
    const got = siteOf(new URL(page.url).hostname);
    if (page.status === 404 || page.status === 410) add("page", "gone", `[Its homepage](${r.homepage}) answers HTTP ${page.status}.`);
    else if (ok && got !== asked) add("page", got, `[Its homepage](${r.homepage}) now leads to ${quote(page.url, 150)}.`);
    // GitHub's own page repeats the README and holds GitHub's own words.
    if (ok && asked !== "github.com") for (const s of statements(readable(page.html), r.name)) add("statement", s, `[Its homepage](${r.homepage}) says: ${quote(s)}`);
  }
  const last = seen.version?.last_seen;
  if (last && now - Date.parse(last) > DOWNLOAD_DAYS * DAY) add("download", "stale", `Its version or download could not be confirmed since ${last.slice(0, 10)}.`, last.slice(0, 10));
  const q = seen.quiet;
  if (q && !q.early && q.elsewhere === undefined) {
    add("quiet", "quiet", `Its latest version ${quote(q.version, 40)} is from ${q.released} (${q.from}), ${q.days} days ago${q.habit ? `; it normally has a new version every ${q.habit.every} days, and its longest pause was ${q.habit.longest} days` : ""}.`, q.released);
  }
  return out;
}

/** Whether these signs together are enough for an issue: a strong one, or two weak ones of different kinds. */
export const enough = (list: Signal[]): boolean => list.some((s) => isStrong(s.kind)) || new Set(list.map((s) => s.kind)).size >= 2;
