// Which apps in the catalog stopped? Every day (.github/workflows/discontinued.yml), because an app stops when its vendor
// says so and not when something changes here.
//
// The signs and what they are worth are in tools/signals.ts: our own (the vendor's GitHub repository, homepage and
// download, and the real release date) and Homebrew's mark. No sign deprecates an app (docs/app-policy.md): an app with
// enough of them gets one issue with the evidence, and a maintainer checks with the vendor and decides.
//
// One look can be wrong (a page that is down, a site that shows something else now and then), so state.json remembers per
// app what was seen and when. A sign counts after it was seen on MIN_DAYS days, and is gone after GONE_DAYS without it.
// What a vendor already wrote, or a homepage that already led elsewhere, when this check first looked at the app is not
// news: it goes in the report, not in an issue.
//
// The issue is found again by the marker in its body, so its title can change. It is
//   - not opened, or closed, once a maintainer decided: deprecated/<id>.yaml (the app goes), the finding `discontinued` in
//     accepted/<id>.yaml (it stays), or for a quiet app a longer min_update_frequency in its recipe;
//   - closed when the signs are gone or the recipe is;
//   - reopened, never opened a second time, when signs come back; after a person closed it only for a strong sign that was
//     not in it yet.
// The text of the issue is what holds now. What is new since the last run (a sign that came or went) is a comment, once.
// An app has one open issue of all checks together: an open "Version check: <id>" of publish.yml becomes this issue, with
// what that check says in a block of its own that publish.yml keeps up to date, and an open "Removal: <app>" of a person
// gets the evidence as a comment. Earlier issues about the app are named in the text.
//
// Usage: node tools/discontinued.ts look --versions <versions.json> [--previous <state.json>] --out <dir>
//            read-only: writes <dir>/found.json (for the issues and the weekly report) and <dir>/state.json
//            [--rhythm <rhythm.json>]: how often each app normally gets a new version (tools/rhythm.ts)
//        node tools/discontinued.ts issues --found <found.json> --repo <owner/name>
//            opens, updates and closes the issues, with GITHUB_TOKEN
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { readAccepted, staysDespite, type AcceptedFile } from "./accepted.ts";
import { loadDeprecations } from "./deprecated.ts";
import { otherMark, readCasks, stopMark, stopText, type CaskMark } from "./homebrew.ts";
import { checkRecipe, type Recipe } from "./recipe.ts";
import { readRepos, repoOf, type Repo } from "./repos.ts";
import { readRhythm, type Rhythm } from "./rhythm.ts";
import { released } from "./site.ts";
import { enough, feedDate, isStrong, quiet, quote, signals, type Kind, type Page, type Quiet, type Signal, type Version } from "./signals.ts";

const ROOT = resolve(import.meta.dirname, "..");
const DAY = 86_400_000;
export const LABEL = "discontinued";
const BOT = "github-actions[bot]";
/** At most this many new issues per run; the rest waits for the next. */
export const MAX_NEW = 5;
/** On how many days a sign must be seen before it counts; one when not named. */
const MIN_DAYS: Partial<Record<Kind, number>> = { statement: 2, page: 3 };
/** What was already so when this check first looked at an app is no news. 50 of the 839 homepages led to another site then: the vendor moved, and the app goes on. */
const KNOWN: Kind[] = ["statement", "page"];
const GONE_DAYS = 7;
/** The report is written once a week: an app that came on a list in this time is new there. */
const NEW_DAYS = 7;
const KEEP_DAYS = 90;
const PARALLEL = 24;
const MAX_PAGE = 3 * 1024 * 1024;

export interface Remembered { kind: Kind; key: string; text: string; since?: string; first: string; last: string; days: number; /** It was already so when this check first looked at the app. */ before?: true }
/** Per app, every sign seen in the last KEEP_DAYS. An app without signs has an empty list: it was looked at. */
export type State = Record<string, Remembered[]>;

export interface Sign { kind: Kind; text: string; since: string; hash: string; before?: true }
export interface Found {
  at: string;
  /** Apps with signs. `issue`: enough for one. `open`: an issue that is there stays, though the signs give no new one. */
  apps: { id: string; name: string; signs: Sign[]; issue: boolean; open: boolean; decided?: "deprecated" | "accepted" }[];
  quiet: ({ id: string } & Quiet)[];
  /** Homebrew marks the cask for a reason of its own. */
  other: { id: string; cask: string; reason: string }[];
  /** sources.homebrew is not a cask any more, with its new name when it was renamed. */
  casks: { id: string; cask: string; renamed?: string }[];
}

const age = (from: string, to: string): number => Math.round((Date.parse(to) - Date.parse(from)) / DAY);

/** What is remembered about one app after today's look. `before` is undefined for an app that was never looked at. */
export function remember(before: Remembered[] | undefined, seen: Signal[], today: string): Remembered[] {
  const id = (s: { kind: string; key: string }) => `${s.kind}\n${s.key}`;
  const now = new Map(seen.map((s) => [id(s), s]));
  const out: Remembered[] = [];
  for (const r of before ?? []) {
    const s = now.get(id(r));
    now.delete(id(r));
    if (s) out.push({ ...r, text: s.text, ...(s.since && { since: s.since }), last: today, days: r.days + (r.last === today ? 0 : 1) });
    else if (age(r.last, today) <= KEEP_DAYS) out.push(r);
  }
  for (const s of now.values()) out.push({ ...s, first: today, last: today, days: 1, ...(!before && KNOWN.includes(s.kind) && { before: true as const }) });
  return out;
}

/** What the remembered signs of one app come to, given what a maintainer decided. */
export function judge(list: Remembered[], today: string, deprecated: boolean, accepted: AcceptedFile | null): Omit<Found["apps"][number], "id" | "name"> {
  const signs = list
    .filter((r) => age(r.last, today) <= GONE_DAYS && r.days >= (MIN_DAYS[r.kind] ?? 1))
    .map((r): Sign => ({ kind: r.kind, text: r.text, since: r.since ?? r.first, hash: createHash("sha256").update(`${r.kind}\n${r.key}`).digest("hex").slice(0, 8), ...(r.before && { before: true as const }) }));
  const left = signs.filter((s) => !staysDespite(accepted, s.kind, s.since));
  const news = left.filter((s) => !s.before);
  const decided = deprecated ? "deprecated" : enough(signs as unknown as Signal[]) && !enough(left as unknown as Signal[]) ? "accepted" : undefined;
  return { signs, issue: !decided && enough(news as unknown as Signal[]), open: !decided && enough(left as unknown as Signal[]), ...(decided && { decided }) };
}

export interface Read {
  casks: CaskMark[];
  repos: Map<string, Repo | null>;
  pages: Map<string, Page>;
  versions: Map<string, Version>;
  /** How often each app normally gets a new version (tools/rhythm.ts); empty when it was not measured. */
  rhythm?: Map<string, Rhythm>;
}

export function look(recipes: Recipe[], read: Read, previous: State, decided: { deprecated: (id: string) => boolean; accepted: (id: string) => AcceptedFile | null }, at: string): { found: Found; state: State } {
  const today = at.slice(0, 10);
  const byToken = new Map(read.casks.map((c) => [c.token, c]));
  const renamed = new Map(read.casks.flatMap((c) => (Array.isArray(c.old_tokens) ? c.old_tokens.map((t) => [t, c] as const) : [])));
  const found: Found = { at, apps: [], quiet: [], other: [], casks: [] };
  const state: State = {};
  for (const r of recipes) {
    const token = r.sources.homebrew;
    const cask = token ? (byToken.get(token) ?? renamed.get(token)) : undefined;
    // A command-line tool is often a formula at Homebrew, which is not in the list of casks.
    if (token && cask?.token !== token && r.kind !== "tool") found.casks.push({ id: r.id, cask: token, ...(cask && { renamed: cask.token }) });
    const other = cask && otherMark(cask);
    if (other) found.other.push({ id: r.id, cask: cask.token, reason: other });

    const repoName = repoOf(r);
    const repo = repoName ? read.repos.get(repoName) : undefined;
    const rhythm = read.rhythm?.get(r.id);
    const seenVersion = read.versions.get(r.id);
    const same = rhythm?.source === "homebrew" && seenVersion !== undefined && rhythm.last.version?.split(",")[0] === seenVersion.version;
    const version = same ? { ...seenVersion, homebrew_date: rhythm.last.at } : seenVersion;
    const still = quiet(r, version, repo, typeof cask?.version === "string" ? cask.version : undefined, Date.parse(at), rhythm);
    const seen = signals(r, { repoName, repo, page: read.pages.get(r.id), version, quiet: still }, Date.parse(at));
    const stop = cask && stopMark(cask);
    if (stop) seen.push({ kind: "homebrew", key: stop.reason, text: `${stopText(stop)} ([cask](https://formulae.brew.sh/cask/${stop.cask})).`, ...(stop.since && { since: stop.since }) });
    // Homebrew removes a disabled cask after a year; that takes nothing back.
    if (token && !cask) for (const b of previous[r.id] ?? []) if (b.kind === "homebrew") seen.push(b);

    const list = (state[r.id] = remember(previous[r.id], seen, today));
    const deprecated = decided.deprecated(r.id);
    if (still && !deprecated) found.quiet.push({ id: r.id, ...still });
    const j = judge(list, today, deprecated, decided.accepted(r.id));
    if (j.signs.some((s) => s.kind !== "quiet")) found.apps.push({ id: r.id, name: r.name, ...j });
  }
  found.quiet.sort((a, b) => b.days - a.days);
  return { found, state };
}

export function report(f: Found): string {
  const undecided = f.apps.filter((a) => !a.decided);
  const enoughSigns = undecided.filter((a) => a.open);
  const weak = undecided.filter((a) => !a.open);
  const list = (apps: Found["apps"]) => (apps.length ? apps.map((a) => `- \`${a.id}\`: ${a.signs.map((s) => `${s.text}${s.before ? " (already there when this check first looked, so no issue)" : ""}`).join(" ")}`).join("\n") : "None.");
  const out = [`## Apps that may have stopped (${enoughSigns.length})`, "", list(enoughSigns)];
  if (weak.length) out.push("", `One weak sign, no issue (${weak.length}):`, "", list(weak));
  const odd = f.quiet.filter((q) => !q.elsewhere && q.habit);
  const long = f.quiet.filter((q) => !q.elsewhere && !q.habit);
  const still = long.filter((q) => q.before === undefined);
  const normal = long.filter((q) => q.before !== undefined);
  const fresh = still.filter((q) => q.days - q.term <= NEW_DAYS);
  const old = f.quiet.filter((q) => q.elsewhere);
  out.push("", `## Quieter than usual (${odd.length})`, "", "Silent for more than twice the longest pause they had in the last years, and at least two months. Such an app may have stopped, or its recipe reads an old source.", "");
  if (odd.length) {
    out.push("| App | Version | Released | Days | Normally every | Longest pause | Measured from |", "| --- | --- | --- | --- | --- | --- | --- |");
    for (const q of odd) out.push(`| \`${q.id}\` | ${q.version} | ${q.released} | ${q.days} | ${q.habit!.every} days | ${q.habit!.longest} days | ${q.habit!.releases} releases since ${q.habit!.since} (${q.habit!.source}) |`);
  } else out.push("None.");
  out.push("", `## Quiet for long, by the real release date (${still.length})`, "", "Nothing happens to these apps by itself: they stay in the catalog and are checked like any other. A person decides. To let one go, open an issue \"Removal: <app>\". For an app that is finished and works, set `min_update_frequency` in its recipe: the days after which it is named here again.", "");
  const table = (list: Found["quiet"]) => ["| App | Version | Released | Days | Named after | Date from |", "| --- | --- | --- | --- | --- | --- |", ...list.map((q) => `| \`${q.id}\` | ${q.version} | ${q.released} | ${q.days} | ${q.term} | ${q.from} |`)];
  // What was here last week too is folded, so that a list that hardly changes does not hide what is new.
  out.push(`New in the last ${NEW_DAYS} days (${fresh.length}):`, "", ...(fresh.length ? table(fresh) : ["None."]));
  const rest = still.filter((q) => !fresh.includes(q));
  if (rest.length) out.push("", "<details>", `<summary>Here for longer (${rest.length})</summary>`, "", ...table(rest), "", "</details>");
  if (normal.length) out.push("", `Quiet for long, but not longer than they were before (${normal.length}): ${normal.map((q) => `\`${q.id}\` (${q.days} days, was ${q.before} before)`).join(", ")}.`);
  if (old.length) out.push("", `Quiet here, but there is a newer version elsewhere (${old.length}), so the recipe may read an old source: ${old.map((q) => `\`${q.id}\` (${q.version} of ${q.released}, elsewhere ${q.elsewhere})`).join(", ")}.`);
  if (f.other.length) out.push("", `Marked by Homebrew for a reason of its own (${f.other.length}), which says nothing about the app: ${f.other.map((a) => `\`${a.id}\` (${a.reason})`).join(", ")}.`);
  if (f.casks.length) out.push("", `No cask with the name in the recipe (${f.casks.length}): ${f.casks.map((a) => `\`${a.id}\` (${a.cask}${a.renamed ? `, now ${a.renamed}` : ""})`).join(", ")}.`);
  return out.join("\n") + "\n";
}

const EVIDENCE_RE = /<!-- evidence -->[\s\S]*?<!-- \/evidence -->/;
/** The signs in the issue now, and with a "-" those that were in it. publish.yml finds the issue of an app by it too. */
const MARKER_RE = /<!-- discontinued: ([a-z0-9][a-z0-9-]{0,39})((?: -?[0-9a-f]{8})+) -->/;
/** Text of others never holds a marker of ours. */
const plain = (s: string) => s.replaceAll("<!--", "<! --");
const line = (s: Sign) => `- ${s.since}: ${plain(s.text)} <!-- ${s.kind} -->`;
const evidence = (a: Found["apps"][number]) => ["<!-- evidence -->", ...a.signs.map(line), "<!-- /evidence -->"].join("\n");
const marker = (id: string, now: string[], gone: string[]) => `<!-- discontinued: ${[id, ...now, ...gone.map((h) => `-${h}`)].join(" ")} -->`;

/** The labels with which a maintainer decides (.github/workflows/decide.yml, tools/decide.ts). */
export type Choice = "stopped" | "stays" | "finished";
export const CHOICES: { choice: Choice; label: string; color: string; description: string }[] = [
  { choice: "stopped", label: "app stopped", color: "b60205", description: "Decision: the app goes out of the catalog" },
  { choice: "stays", label: "app stays", color: "0e8a16", description: "Decision: the app has not stopped" },
  { choice: "finished", label: "app finished", color: "1d76db", description: "Decision: finished and works, so it may be quiet for long" },
];
const DAY_FIELD = "- Last day: ";
const SUCCESSOR_FIELD = "- Replaced by: ";

/** What an issue of this check holds, for tools/decide.ts. Null when the marker is gone. */
export function readIssue(body: string): { id: string; signs: { kind: string; text: string }[]; lastDay?: string; successor?: string } | null {
  const text = body.replaceAll("\r\n", "\n");
  const m = MARKER_RE.exec(text);
  if (!m) return null;
  const signs = [...(EVIDENCE_RE.exec(text)?.[0] ?? "").matchAll(/^- \d{4}-\d{2}-\d{2}: (.*) <!-- ([a-z-]+) -->$/gm)].map((s) => ({ kind: s[2]!, text: s[1]! }));
  const field = (name: string) => text.split("\n").find((l) => l.startsWith(name))?.slice(name.length).split(" (")[0]!.replace(/`/g, "").trim();
  const day = field(DAY_FIELD);
  const next = field(SUCCESSOR_FIELD);
  if (day && day !== "none" && !(/^\d{4}-\d{2}-\d{2}$/.test(day) && !Number.isNaN(Date.parse(day)))) throw new Error(`"Last day" is not a date as YYYY-MM-DD: ${quote(day, 40)}`);
  return { id: m[1]!, signs, ...(day && day !== "none" && { lastDay: day }), ...(next && next !== "none" && { successor: next }) };
}

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
/** The one date after `today` in what the vendor says, with its year: "December 22, 2026" or "22 December 2026". */
export function lastDay(signs: Sign[], today: string): string | undefined {
  const days = new Set<string>();
  for (const s of signs.filter((x) => x.kind === "statement")) {
    for (const m of s.text.matchAll(/\b(?:([a-z]{3,9})\.? (\d{1,2})(?:st|nd|rd|th)?,? (\d{4})|(\d{1,2})(?:st|nd|rd|th)? ([a-z]{3,9})\.?,? (\d{4})|(\d{4}-\d{2}-\d{2}))\b/gi)) {
      const month = MONTHS.findIndex((n) => (m[1] ?? m[5] ?? "").length >= 3 && n.startsWith((m[1] ?? m[5])!.toLowerCase())) + 1;
      const day = m[7] ?? (month ? `${m[3] ?? m[6]}-${String(month).padStart(2, "0")}-${(m[2] ?? m[4])!.padStart(2, "0")}` : "");
      if (day > today && new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) === day) days.add(day);
    }
  }
  return days.size === 1 ? [...days][0] : undefined;
}

/** `earlier`: the numbers of other issues about this app. */
export function issueBody(a: Found["apps"][number], earlier: number[] = [], today = new Date().toISOString().slice(0, 10)): string {
  return [
    `**${a.name}** (\`${a.id}\`) may have stopped. What was seen, with the date it happened or was first seen:`,
    "",
    evidence(a),
    "",
    ...(earlier.length ? [`Other issues about this app: ${earlier.map((n) => `#${n}`).join(", ")}.`, ""] : []),
    "These are signs, not a reason by themselves ([app policy](https://github.com/openapprepo/oar-catalog/blob/main/docs/app-policy.md)): the app stays in the catalog until a maintainer has checked it with the vendor and decided.",
    "",
    "**To decide, add one of these labels.** A pull request with the decision then follows; nothing changes before a maintainer merges it.",
    "",
    "- `app stopped`: it goes out of the catalog.",
    "- `app stays`: it has not stopped. A sign from a later day asks again.",
    "- `app finished`: it is finished and works, and gets a longer term without a new version.",
    "",
    "For `app stopped`, fill these in first when they are known. Until its last day the app is still offered and updated.",
    "",
    `${DAY_FIELD}${lastDay(a.signs, today) ?? "none"} (YYYY-MM-DD)`,
    `${SUCCESSOR_FIELD}none (the ID of a recipe)`,
    "",
    "This issue closes by itself once the decision is merged, or when the signs are gone. What is new is added as a comment. Closed by hand, it is only opened again for a new strong sign.",
    "",
    marker(a.id, a.signs.map((s) => s.hash), []),
  ].join("\n");
}

export type Api = (method: string, path: string, body?: unknown) => Promise<any>;
type App = Found["apps"][number];
/** `hashes`: the signs in it now. `gone`: signs that were in it. */
interface Issue { number: number; open: boolean; title: string; body: string; labels: string[]; id: string; hashes: string[]; gone: string[] }

const WARNING_LABEL = "run warning";
const VERSION_TITLE = "Version check: ";
/** What publish.yml keeps up to date in an issue that both checks use; the markers are in publish.yml too. */
const BLOCK_RE = /\n*<!-- version check -->\n([\s\S]*?)\n<!-- \/version check -->/;

const readMarker = (body: string): Pick<Issue, "id" | "hashes" | "gone"> | null => {
  const m = MARKER_RE.exec(body);
  if (!m) return null;
  const all = m[2]!.trim().split(" ").filter(Boolean);
  return { id: m[1]!, hashes: all.filter((h) => !h.startsWith("-")), gone: all.filter((h) => h.startsWith("-")).map((h) => h.slice(1)) };
};
const labelsOf = (i: any): string[] => (i.labels ?? []).map((l: any) => (typeof l === "string" ? l : l.name));

/** The bot's issues with a label. Only its own: a marker in someone else's issue means nothing. */
async function botIssues(api: Api, label: string, state: "all" | "open"): Promise<any[]> {
  const out: any[] = [];
  for (let page = 1; ; page++) {
    const list = (await api("GET", `/issues?labels=${encodeURIComponent(label)}&state=${state}&creator=${encodeURIComponent(BOT)}&per_page=100&page=${page}`)) as any[];
    out.push(...list.filter((i) => !i.pull_request && i.user?.login === BOT));
    if (list.length < 100) return out;
  }
}

/** Every issue about this app that a title names, open or closed, newest first. */
async function aboutApp(api: Api, a: App): Promise<{ number: number; title: string; open: boolean; bot: boolean }[]> {
  const names = [...new Set([a.name.toLowerCase(), a.id])];
  const seen = new Map<number, any>();
  for (const n of names) for (const i of (await api("GET", `/search/issues?per_page=100&q=${encodeURIComponent(`is:issue in:title "${n.replaceAll('"', "")}"`)}`)).items ?? []) seen.set(i.number, i);
  return [...seen.values()]
    .filter((i) => names.includes(/^(?:Discontinued\? |Version check: |Removal: |App request: )(.+)$/.exec(i.title)?.[1]?.trim().toLowerCase() ?? ""))
    .map((i) => ({ number: i.number, title: i.title, open: i.state === "open", bot: i.user?.login === BOT }))
    .sort((x, y) => y.number - x.number);
}

const news = (signs: Sign[]) => ["New since the last check:", "", ...signs.map(line)].join("\n");

/** Opens, updates, reopens and closes the issues so that they fit what was found; returns a line per change. */
export async function syncIssues(api: Api, found: Found, recipeIds: Set<string>): Promise<string[]> {
  const log: string[] = [];
  const issues = (await botIssues(api, LABEL, "all"))
    .flatMap((i): Issue[] => {
      const m = readMarker(i.body ?? "");
      return m ? [{ number: i.number, open: i.state === "open", title: i.title ?? "", body: i.body, labels: labelsOf(i), ...m }] : [];
    })
    .sort((x, y) => Number(y.open) - Number(x.open) || y.number - x.number);
  const apps = new Map(found.apps.map((a) => [a.id, a]));
  const say = (n: number, body: string) => api("POST", `/issues/${n}/comments`, { body });

  /** The text for what holds now. A person may have added to the rest of it, so only the evidence and marker change. */
  const updated = (i: Issue, a: App): string => {
    const now = a.signs.map((s) => s.hash);
    const gone = [...new Set([...i.gone, ...i.hashes])].filter((h) => !now.includes(h));
    return i.body.replace(EVIDENCE_RE, () => evidence(a)).replace(MARKER_RE, () => marker(a.id, now, gone));
  };

  for (const i of issues.filter((x) => x.open)) {
    const a = apps.get(i.id);
    const why = !recipeIds.has(i.id) ? "the recipe is no longer in the catalog"
      : a?.decided ? `a maintainer decided, in \`${a.decided}/${i.id}.yaml\``
      : !a?.open ? "the signs are gone, or not enough any more"
      : null;
    if (why) {
      const block = BLOCK_RE.exec(i.body)?.[1];
      if (block && recipeIds.has(i.id)) {
        // Something is still wrong with its version: the issue stays, as that of the version check alone.
        await say(i.number, `No longer about whether the app stopped: ${why}. The version check still has a warning, so this issue stays open for that.`);
        await api("PATCH", `/issues/${i.number}`, { title: VERSION_TITLE + i.id, body: block, labels: [...i.labels.filter((l) => l !== LABEL && l !== WARNING_LABEL), WARNING_LABEL] });
        log.push(`#${i.number} ${i.id}: only the version check is left, ${why}`);
      } else {
        await say(i.number, `Closed: ${why}.`);
        await api("PATCH", `/issues/${i.number}`, { state: "closed", state_reason: "completed", body: i.body.replace(MARKER_RE, () => marker(i.id, [], [...new Set([...i.gone, ...i.hashes])])) });
        log.push(`#${i.number} ${i.id}: closed, ${why}`);
      }
      continue;
    }
    const fresh = a!.signs.filter((s) => !i.hashes.includes(s.hash));
    const lines = (EVIDENCE_RE.exec(i.body)?.[0] ?? "").split("\n").filter((l) => l.startsWith("- "));
    // The lines are in the order of the marker, unless a person changed them.
    const gone = i.hashes.flatMap((h, n) => (a!.signs.some((s) => s.hash === h) ? [] : [lines.length === i.hashes.length ? lines[n]! : "- A sign that was in the list above."]));
    if (!fresh.length && !gone.length) continue;
    await say(i.number, [...(fresh.length ? [news(fresh)] : []), ...(gone.length ? [`Not seen any more for ${GONE_DAYS} days:\n\n${gone.join("\n")}`] : [])].join("\n\n"));
    await api("PATCH", `/issues/${i.number}`, { body: updated(i, a!) });
    log.push(`#${i.number} ${i.id}: ${fresh.length} new, ${gone.length} gone`);
  }

  const today = found.at.slice(0, 10);
  let opened = 0;
  let warnings: any[] | undefined;
  for (const a of found.apps) {
    const own = issues.filter((i) => i.id === a.id);
    if (!a.issue || own.some((i) => i.open)) continue;
    // Closed by a person is an answer to the signs in it. Closed by this check: they were gone, and came back.
    const answered = new Set<string>();
    for (const i of own) if ((await api("GET", `/issues/${i.number}`)).closed_by?.login !== BOT) for (const h of [...i.hashes, ...i.gone]) answered.add(h);
    if (answered.size && !a.signs.some((s) => isStrong(s.kind) && !s.before && !answered.has(s.hash))) {
      log.push(`${a.id}: a person closed its issue, and there is no new strong sign`);
      continue;
    }
    if (opened === MAX_NEW) {
      log.push(`${a.id}: waits for the next run, at most ${MAX_NEW} new issues per run`);
      continue;
    }
    if (opened === 0) for (const l of [{ label: LABEL, color: "d4c5f9", description: "The app may have stopped; a person checks with the vendor" }, ...CHOICES]) await api("POST", "/labels", { name: l.label, color: l.color, description: l.description });
    const about = await aboutApp(api, a);

    const removal = about.find((i) => i.open && !i.bot && i.title.startsWith("Removal: "));
    if (removal) {
      // A person already proposed it: the evidence goes there, each sign once.
      const told = new Set<string>();
      for (let page = 1; ; page++) {
        const list = (await api("GET", `/issues/${removal.number}/comments?per_page=100&page=${page}`)) as any[];
        for (const c of list) if (c.user?.login === BOT) for (const h of readMarker(c.body ?? "")?.hashes ?? []) told.add(h);
        if (list.length < 100) break;
      }
      const fresh = a.signs.filter((s) => !told.has(s.hash));
      if (!fresh.length) continue;
      await say(removal.number, `${news(fresh)}\n\n${marker(a.id, fresh.map((s) => s.hash), [])}`);
      opened++;
      log.push(`${a.id}: evidence added to #${removal.number}`);
      continue;
    }

    warnings ??= await botIssues(api, WARNING_LABEL, "open");
    const warning = warnings.find((i) => i.title === VERSION_TITLE + a.id);
    const earlier = (self?: number) => about.filter((i) => i.number !== self).map((i) => i.number);
    const title = `Discontinued? ${a.name}`;
    opened++;
    if (warning) {
      await say(warning.number, `This app may have stopped, so this is now the issue for that too.\n\n${news(a.signs)}`);
      await api("PATCH", `/issues/${warning.number}`, { title, labels: [...new Set([...labelsOf(warning), LABEL])], body: `${issueBody(a, earlier(warning.number), today)}\n\n<!-- version check -->\n${plain(warning.body ?? "")}\n<!-- /version check -->` });
      log.push(`${a.id}: #${warning.number} of the version check is now about this too`);
    } else if (own[0]) {
      const i = own[0];
      const was = [...i.hashes, ...i.gone];
      const strange = a.signs.filter((s) => !was.includes(s.hash));
      await say(i.number, `Open again.\n\n${news(strange.length ? strange : a.signs)}`);
      await api("PATCH", `/issues/${i.number}`, { state: "open", body: updated(i, a) });
      log.push(`${a.id}: opened #${i.number} again`);
    } else {
      const made = await api("POST", "/issues", { title, labels: [LABEL], body: issueBody(a, earlier(), today) });
      log.push(`${a.id}: opened #${made.number}`);
    }
  }
  return log;
}

const github = (repo: string, token: string): Api => async (method, path, body) => {
  // A search is not under the repository, so it is kept to it here.
  const url = path.startsWith("/search/") ? `https://api.github.com${path}${encodeURIComponent(` repo:${repo}`)}` : `https://api.github.com/repos/${repo}${path}`;
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
    ...(body !== undefined && { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(30_000),
  });
  // 422 on a label: it is there already.
  if (!res.ok && !(path === "/labels" && res.status === 422)) throw new Error(`${method} ${path}: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
  return res.json();
};

/** A homepage, read once; no answer or a server error is no page, and so no sign. */
async function readPage(url: string): Promise<Page | undefined> {
  try {
    const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (compatible; oar-catalog; +https://github.com/openapprepo/oar-catalog)", Accept: "text/html" }, signal: AbortSignal.timeout(20_000) });
    const html = (res.headers.get("content-type") ?? "").includes("html") ? await res.text() : "";
    return { status: res.status, url: res.url, html: html.slice(0, MAX_PAGE) };
  } catch {
    return undefined;
  }
}

/** The date in the update feed of each app whose version has no signing time and no file date; a feed that does not answer gives none. */
export async function readFeedDates(recipes: Recipe[], versions: Map<string, Version>, now: number, fetchFn: typeof fetch = fetch): Promise<void> {
  await Promise.all(recipes.map(async (r) => {
    const v = versions.get(r.id);
    const vf = r.install.version_from;
    const url = vf.type === "sparkle" || vf.type === "electron" ? vf.feed : vf.type === "json" ? vf.url : undefined;
    if (!v || !url || released(v)) return;
    try {
      const res = await fetchFn(url, { headers: { "User-Agent": "oar-catalog-verify" }, signal: AbortSignal.timeout(20_000) });
      const at = res.ok ? feedDate(r, (await res.text()).slice(0, MAX_PAGE), v.version, now) : undefined;
      if (at) versions.set(r.id, { ...v, feed_date: at });
    } catch {
      // No date from the feed: the next source of releaseDate counts.
    }
  }));
}

function readJson(file: string | undefined): any {
  return file && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
}

async function main(): Promise<void> {
  const [step, ...a] = process.argv.slice(2);
  const arg = (k: string) => (a.includes(k) ? a[a.indexOf(k) + 1] : undefined);
  const say = (text: string) => {
    console.log(text);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text + "\n");
  };
  const token = process.env.GITHUB_TOKEN;
  const recipes = readdirSync(join(ROOT, "recipes")).filter((f) => f.endsWith(".yaml")).sort().map((f) => checkRecipe(f, parse(readFileSync(join(ROOT, "recipes", f), "utf8"))));
  const ids = recipes.map((r) => r.id);

  if (step === "look" && arg("--out")) {
    const pages = new Map<string, Page>();
    const urls = [...new Set(recipes.map((r) => r.homepage))];
    const byUrl = new Map<string, Page>();
    let next = 0;
    const readPages = Promise.all(Array.from({ length: PARALLEL }, async () => {
      while (next < urls.length) {
        const url = urls[next++]!;
        const p = await readPage(url);
        if (p) byUrl.set(url, p);
      }
    }));
    const [casks, repos] = await Promise.all([
      // One source that is down today takes nothing away: what was seen before stays for a week.
      readCasks().catch((e: Error) => (console.log(`::warning::${e.message}`), null)),
      token ? readRepos([...new Set(recipes.map(repoOf).filter((n) => n !== null))], token) : new Map<string, Repo | null>(),
      readPages,
    ]);
    for (const r of recipes) if (byUrl.has(r.homepage)) pages.set(r.id, byUrl.get(r.homepage)!);
    const versions = new Map<string, Version>((readJson(arg("--versions"))?.versions ?? []).map((v: Version & { id: string }) => [v.id, v]));
    await readFeedDates(recipes, versions, Date.now());
    const rhythm = readRhythm(readJson(arg("--rhythm")));
    const deprecated = loadDeprecations(ROOT, ids);
    const { found, state } = look(casks ? recipes : recipes.map((r) => ({ ...r, sources: { ...r.sources, homebrew: undefined } }) as Recipe), { casks: casks ?? [], repos, pages, versions, rhythm }, readJson(arg("--previous")) ?? {}, { deprecated: (id) => deprecated.has(id), accepted: (id) => readAccepted(ROOT, id) }, new Date().toISOString());
    const out = arg("--out")!;
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "found.json"), JSON.stringify(found, null, 1) + "\n");
    writeFileSync(join(out, "state.json"), JSON.stringify(state) + "\n");
    say(`${recipes.length} recipes; read ${byUrl.size} of ${urls.length} homepages, ${repos.size} repositories, ${versions.size} versions, ${rhythm.size} rhythms and ${casks?.length ?? 0} casks.\n\n${report(found)}`);
  } else if (step === "issues" && arg("--found")) {
    const repo = arg("--repo") ?? "";
    if (!token || !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error("issues: --repo <owner/name> and GITHUB_TOKEN are needed");
    const log = await syncIssues(github(repo, token), readJson(arg("--found")) as Found, new Set(ids));
    say(log.length ? log.map((l) => `- ${l}`).join("\n") : "No issue to open, update or close.");
  } else throw new Error("usage: node tools/discontinued.ts look|issues ...");
}

if (import.meta.main) await main();
