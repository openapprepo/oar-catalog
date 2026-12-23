// Which apps in the catalog stopped? Every day (.github/workflows/discontinued.yml), because an app stops when its vendor
// says so and not when something changes here. Without this it is only noticed once no new version came for
// min_update_frequency, counted from when this catalog first saw the version.
//
// The signs and what they are worth are in tools/signals.ts: our own (the vendor's GitHub repository, homepage and
// download, and the real release date) and Homebrew's mark. No sign deprecates an app (docs/app-policy.md): an app with
// enough of them gets one issue with the evidence, and a maintainer checks with the vendor and decides.
//
// One look can be wrong (a page that is down, a site that shows something else now and then), so state.json remembers per
// app what was seen and when. A sign counts after it was seen on MIN_DAYS days, and is gone after GONE_DAYS without it.
// What a vendor already wrote when this check first looked at the app is not news: it goes in the report, not in an issue.
//
// The issue is found again by the marker in its body, so its title can change. It is
//   - not opened, or closed, once a maintainer decided: deprecated/<id>.yaml (the app goes), the finding `discontinued` in
//     accepted/<id>.yaml (it stays), or for a quiet app a longer min_update_frequency in its recipe;
//   - closed when the signs are gone or the recipe is;
//   - not opened again after a person closed it, until there is a strong sign that was not in it.
// No comments are placed: what changed is written in the issue's own text, which sends no mail.
//
// Usage: node tools/discontinued.ts look --versions <versions.json> [--previous <state.json>] --out <dir>
//            read-only: writes <dir>/found.json (for the issues and the weekly report) and <dir>/state.json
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
import { enough, isStrong, quiet, signals, type Kind, type Page, type Quiet, type Signal, type Version } from "./signals.ts";

const ROOT = resolve(import.meta.dirname, "..");
const DAY = 86_400_000;
export const LABEL = "discontinued";
const BOT = "github-actions[bot]";
/** At most this many new issues per run; the rest waits for the next. */
export const MAX_NEW = 5;
/** On how many days a sign must be seen before it counts; one when not named. */
const MIN_DAYS: Partial<Record<Kind, number>> = { statement: 2, page: 3 };
const GONE_DAYS = 7;
const KEEP_DAYS = 90;
const PARALLEL = 24;
const MAX_PAGE = 3 * 1024 * 1024;

export interface Remembered { kind: Kind; key: string; text: string; since?: string; first: string; last: string; days: number; /** The vendor already said it when this check first looked at the app. */ before?: true }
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
  for (const s of now.values()) out.push({ ...s, first: today, last: today, days: 1, ...(!before && s.kind === "statement" && { before: true as const }) });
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
    const version = read.versions.get(r.id);
    const still = quiet(r, version, repo, typeof cask?.version === "string" ? cask.version : undefined, Date.parse(at));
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
  const still = f.quiet.filter((q) => !q.elsewhere);
  const old = f.quiet.filter((q) => q.elsewhere);
  out.push("", `## Quiet for longer than their term, by the real release date (${still.length})`, "", "Not a reason by itself. For an app that is finished and works, set a longer `min_update_frequency` in its recipe.", "");
  if (still.length) {
    out.push("| App | Version | Released | Days | Term | Date from |", "| --- | --- | --- | --- | --- | --- |");
    for (const q of still) out.push(`| \`${q.id}\` | ${q.version} | ${q.released} | ${q.days} | ${q.habit ? `longest pause ${q.habit}` : q.term} | ${q.from} |`);
  } else out.push("None.");
  if (old.length) out.push("", `Quiet here, but Homebrew has a newer version (${old.length}), so the recipe may read an old source: ${old.map((q) => `\`${q.id}\` (${q.version}, Homebrew ${q.elsewhere})`).join(", ")}.`);
  if (f.other.length) out.push("", `Marked by Homebrew for a reason of its own (${f.other.length}), which says nothing about the app: ${f.other.map((a) => `\`${a.id}\` (${a.reason})`).join(", ")}.`);
  if (f.casks.length) out.push("", `No cask with the name in the recipe (${f.casks.length}): ${f.casks.map((a) => `\`${a.id}\` (${a.cask}${a.renamed ? `, now ${a.renamed}` : ""})`).join(", ")}.`);
  return out.join("\n") + "\n";
}

const EVIDENCE_RE = /<!-- evidence -->[\s\S]*?<!-- \/evidence -->/;
const MARKER_RE = /<!-- discontinued: ([a-z0-9][a-z0-9-]{0,39})((?: [0-9a-f]{8})+) -->/;
const evidence = (a: Found["apps"][number]) => ["<!-- evidence -->", ...a.signs.map((s) => `- ${s.since}: ${s.text}`), "<!-- /evidence -->"].join("\n");
const marker = (a: Found["apps"][number]) => `<!-- discontinued: ${a.id} ${a.signs.map((s) => s.hash).join(" ")} -->`;

export function issueBody(a: Found["apps"][number]): string {
  const kinds = [...new Set(a.signs.map((s) => s.kind))].filter((k) => k !== "quiet");
  return [
    `**${a.name}** (\`${a.id}\`) may have stopped. What was seen, with the date it happened or was first seen:`,
    "",
    evidence(a),
    "",
    "These are signs, not a reason by themselves ([app policy](https://github.com/openapprepo/oar-catalog/blob/main/docs/app-policy.md)): the app stays in the catalog until a maintainer has checked it with the vendor and decided.",
    "",
    `- **The app stopped:** propose the removal as the app policy says (this issue can be used: change its title to \`Removal: ${a.name}\`), then add \`deprecated/${a.id}.yaml\`.`,
    `- **The app stays:** add this finding to \`accepted/${a.id}.yaml\`, with why. A sign from after \`accepted_on\` asks again.`,
    "",
    "  ```yaml",
    `  id: ${a.id}`,
    "  findings:",
    "    - finding: discontinued",
    "      kinds:",
    ...kinds.map((k) => `        - ${k}`),
    "      reason: What the vendor says, as checked fact.",
    "      accepted_by: your-github-login",
    '      accepted_on: "YYYY-MM-DD"',
    "  ```",
    "",
    "This issue closes by itself after either, or when the signs are gone. Closed by hand, it is not opened again until there is a new strong sign.",
    "",
    marker(a),
  ].join("\n");
}

export type Api = (method: string, path: string, body?: unknown) => Promise<any>;
interface Issue { number: number; open: boolean; body: string; id: string; hashes: string[] }

/** The issues this check opened. Only the bot's own: a marker in someone else's issue means nothing. */
async function ownIssues(api: Api): Promise<Issue[]> {
  const out: Issue[] = [];
  for (let page = 1; ; page++) {
    const list = (await api("GET", `/issues?labels=${LABEL}&state=all&creator=${encodeURIComponent(BOT)}&per_page=100&page=${page}`)) as any[];
    for (const i of list) {
      const m = MARKER_RE.exec(i.body ?? "");
      if (m && !i.pull_request && i.user?.login === BOT) out.push({ number: i.number, open: i.state === "open", body: i.body, id: m[1]!, hashes: m[2]!.trim().split(" ") });
    }
    if (list.length < 100) return out;
  }
}

/** Opens, updates and closes the issues so that they fit what was found; returns a line per change. */
export async function syncIssues(api: Api, found: Found, recipeIds: Set<string>): Promise<string[]> {
  const log: string[] = [];
  const issues = await ownIssues(api);
  const apps = new Map(found.apps.map((a) => [a.id, a]));

  for (const i of issues.filter((x) => x.open)) {
    const a = apps.get(i.id);
    const why = !recipeIds.has(i.id) ? "the recipe is no longer in the catalog"
      : a?.decided ? `a maintainer decided, in \`${a.decided}/${i.id}.yaml\``
      : !a?.open ? "the signs are gone, or not enough any more"
      : null;
    if (why) {
      await api("PATCH", `/issues/${i.number}`, { state: "closed", state_reason: "completed", body: `**Closed:** ${why}.\n\n${i.body}` });
      log.push(`#${i.number} ${i.id}: closed, ${why}`);
    } else if (a!.signs.some((s) => !i.hashes.includes(s.hash))) {
      // Only the evidence and the marker: a person may have added what they found to the text.
      await api("PATCH", `/issues/${i.number}`, { body: i.body.replace(EVIDENCE_RE, () => evidence(a!)).replace(MARKER_RE, () => marker(a!)) });
      log.push(`#${i.number} ${i.id}: new evidence added`);
    }
  }

  let opened = 0;
  for (const a of found.apps) {
    const own = issues.filter((i) => i.id === a.id);
    if (!a.issue || own.some((i) => i.open)) continue;
    // Closed by a person is an answer to the signs in it. Closed by this check: they were gone, and came back.
    const answered = new Set<string>();
    for (const i of own) if ((await api("GET", `/issues/${i.number}`)).closed_by?.login !== BOT) for (const h of i.hashes) answered.add(h);
    if (answered.size && !a.signs.some((s) => isStrong(s.kind) && !s.before && !answered.has(s.hash))) {
      log.push(`${a.id}: a person closed its issue, and there is no new strong sign`);
      continue;
    }
    if (opened === MAX_NEW) {
      log.push(`${a.id}: waits for the next run, at most ${MAX_NEW} new issues per run`);
      continue;
    }
    if (opened === 0) await api("POST", "/labels", { name: LABEL, color: "d4c5f9", description: "The app may have stopped; a person checks with the vendor" });
    const made = await api("POST", "/issues", { title: `Discontinued? ${a.name}`, labels: [LABEL], body: issueBody(a) });
    opened++;
    log.push(`${a.id}: opened #${made.number}`);
  }
  return log;
}

const github = (repo: string, token: string): Api => async (method, path, body) => {
  const res = await fetch(`https://api.github.com/repos/${repo}${path}`, {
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
    const deprecated = loadDeprecations(ROOT, ids);
    const { found, state } = look(casks ? recipes : recipes.map((r) => ({ ...r, sources: { ...r.sources, homebrew: undefined } }) as Recipe), { casks: casks ?? [], repos, pages, versions }, readJson(arg("--previous")) ?? {}, { deprecated: (id) => deprecated.has(id), accepted: (id) => readAccepted(ROOT, id) }, new Date().toISOString());
    const out = arg("--out")!;
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "found.json"), JSON.stringify(found, null, 1) + "\n");
    writeFileSync(join(out, "state.json"), JSON.stringify(state) + "\n");
    say(`${recipes.length} recipes; read ${byUrl.size} of ${urls.length} homepages, ${repos.size} repositories, ${versions.size} versions and ${casks?.length ?? 0} casks.\n\n${report(found)}`);
  } else if (step === "issues" && arg("--found")) {
    const repo = arg("--repo") ?? "";
    if (!token || !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error("issues: --repo <owner/name> and GITHUB_TOKEN are needed");
    const log = await syncIssues(github(repo, token), readJson(arg("--found")) as Found, new Set(ids));
    say(log.length ? log.map((l) => `- ${l}`).join("\n") : "No issue to open, update or close.");
  } else throw new Error("usage: node tools/discontinued.ts look|issues ...");
}

if (import.meta.main) await main();
