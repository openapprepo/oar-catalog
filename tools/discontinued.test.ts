// Signs that an app stopped: what counts, that one look or one weak sign is not enough, one issue per app, and silence
// once a person decided.
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyAccepted, checkAccepted, stopFlag, type AcceptedFile } from "./accepted.ts";
import { issueBody, judge, look, MAX_NEW, remember, readFeedDates, report, syncIssues, type Api, type Found, type Read, type State } from "./discontinued.ts";
import { otherMark, stopMark, stopText, type CaskMark } from "./homebrew.ts";
import { report as weekly } from "./maintenance.ts";
import { precheck, type Context } from "./precheck.ts";
import type { Recipe } from "./recipe.ts";
import { readRepos, repoOf, type Repo } from "./repos.ts";
import type { Rhythm } from "./rhythm.ts";
import { enough, feedDate, quiet, quote, readable, signals, statements, type Signal, type Version } from "./signals.ts";

const BOT = "github-actions[bot]";
const NOW = Date.parse("2026-12-23T06:00:00Z");
const arc: CaskMark = { token: "arc", deprecated: false, deprecation_date: null, deprecation_reason: null, disabled: true, disable_date: "2026-12-22", disable_reason: "discontinued" };
const recipe = (id: string, o: object = {}): Recipe => ({ id, name: "Arc", homepage: `https://${id}.example/`, sources: {}, install: { version_from: { type: "github", repo: `o/${id}` } }, ...o }) as unknown as Recipe;
const repo = (o: Partial<Repo> = {}): Repo => ({ archived: false, description: "", readme: "", releases: [], ...o });

test("Homebrew's mark counts only for a reason about the app, not for a rule of its own", () => {
  assert.deepEqual(stopMark(arc), { cask: "arc", reason: "discontinued", since: "2026-12-22", disabled: true });
  assert.equal(stopText(stopMark(arc)!), "Homebrew marks its cask `arc` as discontinued by its vendor since 2026-12-22");
  for (const reason of ["fails_gatekeeper_check", "unreachable", "no_longer_meets_criteria", "requires a login to download", "constructor", null]) {
    assert.equal(stopMark({ ...arc, disable_reason: reason }), null, String(reason));
    assert.ok(otherMark({ ...arc, disable_reason: reason }), String(reason));
  }
  assert.equal(stopMark({ token: "x" }), null);
  assert.equal(otherMark({ token: "x" }), null);
  // Deprecated first and disabled later: since the first date, also when it was disabled for a rule of Homebrew's own.
  const both = { ...arc, deprecated: true, deprecation_date: "2025-05-25", deprecation_reason: "unmaintained", deprecation_replacement_cask: "dia" };
  assert.deepEqual(stopMark(both), { cask: "arc", reason: "discontinued", since: "2025-05-25", disabled: true, replacement: "dia" });
  assert.equal(stopMark({ ...both, disable_reason: "fails_gatekeeper_check" })?.reason, "unmaintained");
});

test("a statement is a sentence about this app that says it ends", () => {
  for (const s of [
    "Arc is being discontinued on December 22, 2026.",
    "On December 22 we will shut down Arc for macOS and Windows.",
    "Arc will sunset in December.",
    "This project is no longer maintained.",
    "This repository is not actively maintained, use Dia instead.",
    "Arc has reached end of life.",
    "Arc is no longer supported.",
    "This app is looking for a new maintainer.",
  ]) assert.deepEqual(statements(s, "Arc"), [s]);
  for (const s of [
    "macOS 11 is no longer supported.",
    "Arc is no longer available for Intel.",
    "Arc 1.x is no longer supported on macOS 12.",
    "The old plug-in API is deprecated.",
    "Architects have discontinued paper drawings.",
    "Search was discontinued.",
    "Arc shuts down your tabs neatly.",
    "Never lose a tab again with Arc.",
    // Seen on 23 December 2026 in the READMEs of apps that go on.
    "Homebrew (Not maintained by Arc developers): brew install arc-app",
    "Note: The Homebrew cask and winget package are not maintained by the Arc developers.",
    "Note: The legacy @arc/serverless package is deprecated.",
    "These work with Arc and are not maintained, reviewed, or supported by us, so",
    "The original repository for Shortcut was archived, so Arc uses my fork.",
    "Arc v1 is deprecated and will not get any updates or bugfixes.",
    "Limited to a single tab at a time, arc-cli is deprecated and exists primarily to support older hardware.",
  ]) assert.deepEqual(statements(s, "Arc"), [], s);
  assert.deepEqual(statements(readable("<script>Arc is discontinued.</script><p>Arc <b>is</b> discontinued&nbsp;now.</p><p>Hi</p>"), "Arc"), ["Arc is discontinued now."]);
});

test("text of others cannot mention a person or add Markdown to an issue", () => {
  assert.equal(quote("Hi `@octocat`\n[x](https://x.example)"), "`Hi @octocat [x](https://x.example)`");
  assert.equal(quote("a".repeat(400)).length, 303);
});

test("the date in a vendor's feed counts only for the version the catalog has", () => {
  const from = (version_from: object) => recipe("a", { install: { version_from } });
  const sparkle = from({ type: "sparkle", feed: "https://a.example/appcast.xml" });
  const item = (v: string, date: string) => `<item><description><![CDATA[<item><pubDate>Mon, 01 Jan 2001 00:00:00 +0000</pubDate>]]></description><pubDate>${date}</pubDate>${v}</item>`;
  const xml = `<rss><channel>${item("<sparkle:version>213</sparkle:version><sparkle:shortVersionString>2.1.3</sparkle:shortVersionString>", "Wed, 16 Sep 2026 18:29:28 -0700")}${item("<sparkle:version>2.0</sparkle:version>", "Tue, 01 Sep 2026 00:00:00 +0000")}</channel></rss>`;
  assert.equal(feedDate(sparkle, xml, "2.1.3", NOW), "2026-09-17");
  assert.equal(feedDate(sparkle, xml, "213", NOW), "2026-09-17");
  assert.equal(feedDate(sparkle, xml, "2.0", NOW), undefined, "only the first item is what a reader installs");
  assert.equal(feedDate(sparkle, item('<enclosure sparkle:version="7" sparkle:shortVersionString="1.6"/>', "Sat, 01 Jun 2024 10:00:00 +0000"), "1.6", NOW), "2024-06-01");
  assert.equal(feedDate(sparkle, item("<sparkle:version>3</sparkle:version>", "Fri, 01 Jan 2027 00:00:00 +0000"), "3", NOW), undefined, "a date in the future");
  assert.equal(feedDate(sparkle, item("<sparkle:version>3</sparkle:version>", "soon"), "3", NOW), undefined);
  const electron = from({ type: "electron", feed: "https://a.example/latest-mac.yml" });
  assert.equal(feedDate(electron, "version: 2.5.16\nreleaseDate: '2026-11-24T19:36:38.039Z'\n", "2.5.16", NOW), "2026-11-24");
  assert.equal(feedDate(electron, "version: 2.5.17\nreleaseDate: '2026-11-24T19:36:38.039Z'\n", "2.5.16", NOW), undefined);
  const json = from({ type: "json", url: "https://a.example/update.json", version: "version" });
  assert.equal(feedDate(json, '{"version":"0.7.1","pub_date":"2026-12-13T16:32:31.486Z"}', "0.7.1", NOW), "2026-12-13");
  for (const text of ['{"version":"0.7.1"}', '{"version":"0.7.2","pub_date":"2026-12-13T16:32:31Z"}', "<html>", "null"]) assert.equal(feedDate(json, text, "0.7.1", NOW), undefined, text);
  assert.equal(feedDate(recipe("a"), xml, "2.1.3", NOW), undefined);
});

test("a feed is only read for an app without a better date, and comes before the GitHub release", async () => {
  const install = { version_from: { type: "json", url: "https://a.example/u.json", version: "version" } };
  const versions = new Map<string, Version>([["a", { version: "1", first_seen: "2026-12-10T15:56:55Z" }], ["b", { version: "1", app_signed_at: "2026-01-02T00:00:00Z" }], ["c", { version: "1" }]]);
  const asked: string[] = [];
  const get = (async (url: string) => {
    asked.push(url);
    if (url.includes("c.example")) throw new Error("no answer");
    return new Response('{"version":"1","pub_date":"2025-01-02T00:00:00Z"}');
  }) as unknown as typeof fetch;
  await readFeedDates([recipe("a", { install }), recipe("b", { install }), recipe("c", { install: { version_from: { ...install.version_from, url: "https://c.example/u.json" } } })], versions, NOW, get);
  assert.deepEqual(asked, ["https://a.example/u.json", "https://c.example/u.json"]);
  const q = quiet(recipe("a"), versions.get("a"), repo({ releases: [{ at: "2024-01-01", text: "" }] }), undefined, NOW)!;
  assert.deepEqual([q.released, q.from], ["2025-01-02", "vendor's update feed"]);
  assert.equal(versions.get("c")?.feed_date, undefined);
});

test("quiet goes by the real release date, the recipe's own term and how often the app normally comes out", () => {
  const v = { version: "4.3.9", app_signed_at: "2025-03-18T08:40:14Z", first_seen: "2026-12-10T15:56:55Z" };
  const r = recipe("a");
  assert.deepEqual(quiet(r, v, null, undefined, NOW), { version: "4.3.9", released: "2025-03-18", from: "signed by the developer", days: 645, term: 180 });
  assert.equal(quiet(recipe("a", { min_update_frequency: 1095 }), v, null, undefined, NOW), undefined);
  assert.equal(quiet(r, { version: "1", first_seen: "2026-12-10T15:56:55Z" }, null, undefined, NOW), undefined);
  assert.equal(quiet(r, { version: "1", first_seen: "2026-12-10T15:56:55Z" }, repo({ releases: [{ at: "2024-01-01", text: "" }] }), undefined, NOW)?.from, "GitHub release");
  // Homebrew has a newer version: the recipe may read an old source, the app is not quiet.
  const old = quiet(r, v, null, "5.0.5,12", NOW)!;
  assert.equal(old.elsewhere, "5.0.5");
  assert.deepEqual(signals(r, { repoName: null, repo: undefined, page: undefined, version: v, quiet: old }, NOW), []);
  assert.equal(quiet(r, v, null, "4.3.9,147", NOW)?.elsewhere, undefined);
  // Every two weeks, and then nothing for four months.
  const often: Rhythm = { id: "a", source: "homebrew", releases: 20, since: "2025-01-01", every: 14, longest: 17, last: { at: "2026-08-15", version: "2" } };
  const recent = { version: "2", app_signed_at: "2026-08-15T00:00:00Z" };
  assert.equal(quiet(r, recent, null, undefined, NOW, often)?.habit, often);
  assert.equal(quiet(recipe("a", { min_update_frequency: 365 }), recent, null, undefined, NOW, often), undefined);
  assert.equal(quiet(r, recent, null, undefined, NOW, { ...often, longest: 70 }), undefined);
  assert.equal(quiet(r, { ...recent, app_signed_at: "2026-11-01T00:00:00Z" }, null, undefined, NOW, often), undefined, "less than two months");
  // Homebrew writes this version in another way, but got one long after ours: an old source, not a quiet app.
  assert.equal(quiet(r, { version: "150.1", app_signed_at: "2026-02-04T00:00:00Z" }, null, "150-103c", NOW, often)?.elsewhere, "a version of 2026-08-15");
  const { every: _, longest: __, ...few } = often;
  // After 180 days the report names it; only after a year is it a sign. One that was quiet this long before says so.
  const half = { version: "1", app_signed_at: "2026-06-01T00:00:00Z" };
  const early = quiet(r, half, null, undefined, NOW, few)!;
  assert.deepEqual([early.days, early.term, early.early, early.before], [205, 180, true, undefined]);
  const sign = (q: ReturnType<typeof quiet>) => signals(r, { repoName: null, repo: undefined, page: undefined, version: half, quiet: q }, NOW).map((s) => s.kind);
  assert.deepEqual(sign(early), []);
  assert.deepEqual(sign(quiet(r, v, null, undefined, NOW)), ["quiet"]);
  assert.equal(quiet(r, half, null, undefined, NOW, { ...often, longest: 400 })?.before, 400);
  assert.equal(quiet(r, recent, null, undefined, NOW, few), undefined, "too few releases is unknown, not a guess");
  // The day Homebrew got the same version is a better date than the day this catalog first saw it.
  const read = { casks: [], repos: new Map(), pages: new Map(), versions: new Map([["a", { version: "2", first_seen: "2026-12-10T15:56:55Z" }]]), rhythm: new Map([["a", often]]) };
  const none = { deprecated: () => false, accepted: () => null };
  const f = look([r], read, {}, none, new Date(NOW).toISOString()).found;
  assert.deepEqual([f.quiet[0]?.released, f.quiet[0]?.from], ["2026-08-15", "day Homebrew got it"]);
  assert.match(report(f), /## Quieter than usual \(1\)[\s\S]*\| `a` \| 2 \| 2026-08-15 \| 130 \| 14 days \| 17 days \| 20 releases since 2025-01-01 \(homebrew\) \|/);
  assert.deepEqual(look([r], { ...read, versions: new Map([["a", { version: "3", first_seen: "2026-12-10T15:56:55Z" }]]) }, {}, none, new Date(NOW).toISOString()).found.quiet, [], "another version");
});

test("the report keeps every quiet app in sight: new ones first, the rest folded, and those that are often quiet on a line", () => {
  const q = (id: string, days: number, o: object = {}) => ({ id, version: "1", released: "2026-01-01", from: "GitHub release", days, term: 180, ...o });
  const md = report({ at: "", apps: [], other: [], casks: [], quiet: [q("old", 900), q("usual", 300, { before: 400 }), q("new", 185)] });
  assert.match(md, /## Quiet for long, by the real release date \(2\)[\s\S]*New in the last 7 days \(1\):[\s\S]*\| `new` \|[\s\S]*<summary>Here for longer \(1\)<\/summary>[\s\S]*\| `old` \|[\s\S]*<\/details>[\s\S]*not longer than they were before \(1\): `usual` \(300 days, was 400 before\)/);
});

test("each sign of our own comes from what was read, and what could not be read gives none", () => {
  const r = recipe("a");
  const kinds = (o: Partial<Parameters<typeof signals>[1]>) => signals(r, { repoName: "o/a", repo: undefined, page: undefined, version: undefined, quiet: undefined, ...o }, NOW).map((s) => s.kind);
  assert.deepEqual(kinds({}), []);
  assert.deepEqual(kinds({ repo: null }), ["repository-gone"]);
  assert.deepEqual(kinds({ repo: repo({ archived: true, archivedAt: "2026-12-01", readme: "# Arc\n\nThis project is **no longer maintained**." }) }), ["archived", "statement"]);
  const page = (status: number, url: string, html = "") => ({ page: { status, url, html } });
  assert.deepEqual(kinds(page(200, "https://www.a.example/en")), ["page"].slice(1));
  assert.deepEqual(kinds(page(404, "https://a.example/")), ["page"]);
  assert.deepEqual(kinds(page(503, "https://a.example/")), []);
  assert.deepEqual(kinds(page(403, "https://other.example/")), []);
  assert.deepEqual(kinds(page(200, "https://other.test/", "<p>Arc is discontinued.</p>")), ["page", "statement"]);
  assert.deepEqual(kinds({ version: { version: "1", last_seen: "2026-12-10T00:00:00Z" } }), ["download"]);
  assert.deepEqual(kinds({ version: { version: "1", last_seen: "2026-12-20T00:00:00Z" } }), []);
  const s = (kind: string) => ({ kind }) as Signal;
  assert.equal(enough([s("quiet")]), false);
  assert.equal(enough([s("page"), s("page")]), false);
  assert.equal(enough([s("quiet"), s("page")]), true);
  assert.equal(enough([s("archived")]), true);
});

test("repositories: gone only when GitHub says so, not when it could not be read", async () => {
  const answer = (body: object, ok = true) => (async () => ({ ok, status: ok ? 200 : 502, json: async () => body })) as unknown as typeof fetch;
  const got = await readRepos(["o/a", "o/b", "o/c"], "t", answer({
    data: { r0: { isArchived: true, archivedAt: "2026-01-02T00:00:00Z", description: null, readme: { text: "x" }, releases: { nodes: [{ publishedAt: "2026-01-01T00:00:00Z", isDraft: false, isPrerelease: true }, { publishedAt: "2025-01-01T00:00:00Z", isDraft: false, isPrerelease: false, description: null }] } }, r1: null, r2: null },
    errors: [{ type: "NOT_FOUND", path: ["r1"] }, { type: "INTERNAL", path: ["r2"] }],
  }));
  assert.deepEqual(got.get("o/a"), { archived: true, archivedAt: "2026-01-02", description: "", readme: "x", releases: [{ at: "2025-01-01", text: "" }] });
  assert.equal(got.get("o/b"), null);
  assert.equal(got.has("o/c"), false);
  assert.equal((await readRepos(["o/a"], "t", answer({}, false))).size, 0);
  assert.equal(repoOf({ homepage: "https://github.com/o/x/#readme", install: { version_from: { type: "extract" } } } as Recipe), "o/x");
  assert.equal(repoOf({ homepage: "https://o.example/", install: { version_from: { type: "extract" } } } as Recipe), null);
});

const none = { deprecated: () => false, accepted: () => null };
const nothing = (): Read => ({ casks: [], repos: new Map(), pages: new Map(), versions: new Map() });
const says = (html: string): Read => ({ ...nothing(), pages: new Map([["arc", { status: 200, url: "https://arc.example/", html }]]) });
/** Looks on successive days; a null is a day on which nothing could be read. */
function days(reads: (Read | null)[], r = recipe("arc"), start: State = {}, first = NOW, decided: Parameters<typeof look>[3] = none) {
  let state = start;
  let found!: Found;
  reads.forEach((read, i) => ({ found, state } = look([r], read ?? nothing(), state, decided, new Date(first + i * 86_400_000).toISOString())));
  return { found, state };
}

test("a new statement gives an issue on the second day; one that was there from the start only a line in the report", () => {
  const stop = says("<p>Arc is discontinued.</p>");
  const news = days([says("<p>Arc</p>"), stop]);
  assert.equal(news.found.apps.length, 0);
  assert.deepEqual(days([stop], undefined, news.state, NOW + 2 * 86_400_000).found.apps.map((a) => [a.issue, a.signs[0]!.since]), [[true, "2026-12-24"]]);
  const old = days([stop, stop, stop]).found;
  assert.deepEqual(old.apps.map((a) => [a.issue, a.open]), [[false, true]]);
  assert.match(report(old), /`arc`: \[Its homepage\]\(https:\/\/arc\.example\/\) says: `Arc is discontinued\.` \(already there/);
});

test("a homepage that is gone counts after 3 days and only with another weak sign; a sign is gone after a week", () => {
  const gone: Read = { ...nothing(), pages: new Map([["arc", { status: 404, url: "https://arc.example/", html: "" }]]) };
  const both: Read = { ...gone, versions: new Map([["arc", { version: "1.0", app_signed_at: "2025-01-01T00:00:00Z" }]]) };
  assert.equal(days([both, both], undefined, { arc: [] }).found.apps.length, 0);
  assert.equal(days([both, null, both, both], undefined, { arc: [] }).found.apps[0]?.issue, true);
  assert.equal(days([gone, gone, gone], undefined, { arc: [] }).found.apps[0]?.issue, false);
  assert.equal(days([both, both, both, ...Array(7).fill(null)], undefined, { arc: [] }).found.apps[0]?.open, true);
  assert.equal(days([both, both, both, ...Array(8).fill(null)], undefined, { arc: [] }).found.apps.length, 0);
  // It was already so when the check first looked: no news.
  assert.equal(days([both, both, both]).found.apps[0]?.issue, false);
});

test("Homebrew: a renamed cask is followed, and a cask that is removed takes nothing back", () => {
  const r = recipe("arc", { sources: { homebrew: "old" } });
  const marked: Read = { ...nothing(), casks: [{ ...arc, token: "new", old_tokens: ["old"] }] };
  const one = days([marked], r);
  assert.equal(one.found.apps[0]?.issue, true);
  assert.deepEqual(one.found.casks, [{ id: "arc", cask: "old", renamed: "new" }]);
  assert.equal(days(Array(20).fill(nothing()), r, one.state, NOW + 86_400_000).found.apps[0]?.open, true);
  assert.deepEqual(days([nothing()], recipe("arc", { kind: "tool", sources: { homebrew: "formula" } })).found.casks, []);
});

const accept = (kinds: string[], on = "2026-12-23"): AcceptedFile => checkAccepted("arc.yaml", { id: "arc", findings: [{ finding: "discontinued", kinds, reason: "The vendor says it still maintains the app.", accepted_by: "octocat", accepted_on: on }] });

test("what a maintainer accepted holds for signs up to that day, in the daily check and in the recipe check", () => {
  assert.throws(() => accept(["quiet"]), /set min_update_frequency/);
  const seen = (key: string, day: string) => remember([], [{ kind: "statement", key, text: key }], day).map((s) => ({ ...s, days: 2 }));
  const list = seen("old", "2026-12-20");
  assert.equal(judge(list, "2026-12-21", false, null).issue, true);
  assert.equal(judge(list, "2026-12-21", false, accept(["statement"])).decided, "accepted");
  assert.equal(judge(list, "2026-12-21", false, accept(["archived"])).issue, true);
  assert.equal(judge([...list, ...seen("new", "2026-12-24")], "2026-12-25", false, accept(["statement"])).issue, true);
  assert.equal(judge(list, "2026-12-21", true, null).decided, "deprecated");
  const stop = stopMark(arc)!;
  const flags = () => ({ flags: ["new recipe", stopFlag(stop)], stop });
  assert.deepEqual(applyAccepted(flags(), accept(["homebrew"])).flags, ["new recipe"]);
  assert.equal(applyAccepted(flags(), accept(["homebrew"], "2026-12-01")).flags.length, 2);
  assert.equal(applyAccepted(flags(), null).flags.length, 2);
});

/** A GitHub with these issues; what is written is kept in `calls` and applied. */
function fake(issues: any[] = []) {
  const calls: { method: string; path: string }[] = [];
  const comments: { number: number; body: string; user: { login: string } }[] = [];
  const name = (l: any) => l.name ?? l;
  const api: Api = async (method, path, body: any) => {
    if (method !== "GET") calls.push({ method, path });
    if (method === "GET" && path.startsWith("/issues?")) {
      const q = new URLSearchParams(path.slice(8));
      return q.get("page") !== "1" ? [] : issues.filter((i) => (i.labels ?? []).map(name).includes(q.get("labels")) && (q.get("state") === "all" || i.state === "open")).map((i) => ({ ...i, closed_by: undefined }));
    }
    if (path.startsWith("/search/issues?")) {
      const text = /"(.*)"/.exec(new URLSearchParams(path.slice(15)).get("q")!)![1]!;
      return { items: issues.filter((i) => i.title.toLowerCase().includes(text)) };
    }
    const on = /^\/issues\/(\d+)\/comments/.exec(path);
    if (on && method === "GET") return comments.filter((c) => c.number === Number(on[1]));
    if (on) return comments.push({ number: Number(on[1]), body: body.body, user: { login: BOT } });
    const one = /^\/issues\/(\d+)$/.exec(path);
    if (one) {
      const i = issues.find((x) => x.number === Number(one[1]));
      if (method === "PATCH") Object.assign(i, body, body.state === "closed" && { closed_by: { login: BOT } });
      return i;
    }
    if (path === "/issues") {
      const made = { number: issues.length + 1, state: "open", user: { login: BOT }, ...body };
      issues.unshift(made);
      return made;
    }
    return {};
  };
  return { api, calls, issues, comments };
}
const app = (id: string, hashes = ["aaaaaaaa"], o: object = {}) => ({ id, name: "Arc", issue: true, open: true, signs: hashes.map((hash) => ({ kind: "archived" as const, text: `Sign ${hash}.`, since: "2026-12-22", hash })), ...o });
const found = (...apps: Found["apps"]): Found => ({ at: "2026-12-23T06:00:00Z", apps, quiet: [], other: [], casks: [] });
const ids = new Set(["arc"]);

test("one issue per app, whatever its title; what is new is a comment, once, and the text says what holds now", async () => {
  const gh = fake();
  await syncIssues(gh.api, found(app("arc")), ids);
  assert.equal(gh.issues[0].title, "Discontinued? Arc");
  gh.issues[0].title = "Removal: Arc";
  gh.issues[0].body = `The vendor confirmed it.\n\n${gh.issues[0].body}`;
  gh.calls.length = 0;
  assert.deepEqual(await syncIssues(gh.api, found(app("arc")), ids), []);
  assert.deepEqual(gh.calls, []);
  const two = found(app("arc", ["aaaaaaaa", "bbbbbbbb"]));
  await syncIssues(gh.api, two, ids);
  assert.match(gh.issues[0].body, /^The vendor confirmed it\.[\s\S]*Sign bbbbbbbb\.[\s\S]*<!-- discontinued: arc aaaaaaaa bbbbbbbb -->/);
  assert.deepEqual(gh.comments.map((c) => c.body), ["New since the last check:\n\n- 2026-12-22: Sign bbbbbbbb. <!-- archived -->"]);
  await syncIssues(gh.api, two, ids);
  assert.equal(gh.comments.length, 1);
  // A sign that is gone is said once too, and is news when it comes back.
  await syncIssues(gh.api, found(app("arc", ["bbbbbbbb"])), ids);
  assert.match(gh.comments[1]!.body, /^Not seen any more[^\n]*\n\n- 2026-12-22: Sign aaaaaaaa\. <!-- archived -->$/);
  assert.match(gh.issues[0].body, /<!-- discontinued: arc bbbbbbbb -aaaaaaaa -->/);
  assert.doesNotMatch(gh.issues[0].body, /Sign aaaaaaaa/);
  await syncIssues(gh.api, two, ids);
  assert.match(gh.comments[2]!.body, /New since[\s\S]*Sign aaaaaaaa/);
  assert.equal(gh.issues.length, 1);
});

test("the same issue is opened again: after a person closed it only for a new strong sign", async () => {
  const gh = fake();
  await syncIssues(gh.api, found(app("arc", ["aaaaaaaa", "cccccccc"])), ids);
  await syncIssues(gh.api, found(app("arc")), ids);
  Object.assign(gh.issues[0], { state: "closed", closed_by: { login: "octocat" } });
  // Also not for a sign that was gone again before it was closed.
  await syncIssues(gh.api, found(app("arc", ["aaaaaaaa", "cccccccc"])), ids);
  assert.equal(gh.issues[0].state, "closed");
  await syncIssues(gh.api, found(app("arc", ["aaaaaaaa", "bbbbbbbb"])), ids);
  assert.equal(gh.issues[0].state, "open");
  assert.equal(gh.issues.length, 1);
  assert.match(gh.comments.at(-1)!.body, /^Open again\.[\s\S]*Sign bbbbbbbb\. <!-- archived -->$/);

  const back = fake();
  await syncIssues(back.api, found(app("arc")), ids);
  await syncIssues(back.api, found(), ids);
  assert.equal(back.issues[0].state, "closed");
  await syncIssues(back.api, found(app("arc")), ids);
  assert.equal(back.issues[0].state, "open");
  assert.equal(back.issues.length, 1);
});

test("the issue closes once decided, without signs or without a recipe, and says why", async () => {
  for (const [what, f, recipes, closed] of [
    ["deprecated", found(app("arc", undefined, { issue: false, open: false, decided: "deprecated" })), ["arc"], true],
    ["no signs", found(), ["arc"], true],
    ["no recipe", found(), [], true],
    ["only what was known", found(app("arc", undefined, { issue: false })), ["arc"], false],
  ] as const) {
    const gh = fake();
    await syncIssues(gh.api, found(app("arc")), ids);
    await syncIssues(gh.api, f, new Set(recipes));
    assert.equal(gh.issues[0].state === "closed", closed, what);
    assert.equal(gh.comments.length, closed ? 1 : 0, what);
  }
});

test("an open version check issue becomes the one issue of the app, and is only that again afterwards", async () => {
  const gh = fake([{ number: 1, state: "open", title: "Version check: arc", labels: [{ name: "run warning" }], user: { login: BOT }, body: "**Status:** warning <!-- discontinued: dia aaaaaaaa -->" }]);
  await syncIssues(gh.api, found(app("arc")), ids);
  assert.equal(gh.issues.length, 1);
  assert.equal(gh.issues[0].title, "Discontinued? Arc");
  assert.deepEqual(gh.issues[0].labels, ["run warning", "discontinued"]);
  assert.match(gh.issues[0].body, /<!-- discontinued: arc aaaaaaaa -->\n\n<!-- version check -->\n\*\*Status:\*\* warning <! -- discontinued: dia[^\n]*\n<!-- \/version check -->$/);
  assert.equal(gh.comments.length, 1);
  await syncIssues(gh.api, found(), ids);
  assert.equal(gh.issues[0].state, "open");
  assert.equal(gh.issues[0].title, "Version check: arc");
  assert.match(gh.issues[0].body, /^\*\*Status:\*\* warning/);
  assert.deepEqual(gh.issues[0].labels, ["run warning"]);
});

test("a person's open Removal issue gets the evidence once; closed issues about the app are named", async () => {
  const by = { user: { login: "octocat" }, labels: [], body: "" };
  const gh = fake([{ number: 1, state: "open", title: "Removal: Arc", ...by }]);
  await syncIssues(gh.api, found(app("arc")), ids);
  await syncIssues(gh.api, found(app("arc")), ids);
  assert.equal(gh.issues.length, 1);
  assert.equal(gh.comments.length, 1);
  const old = fake([{ number: 2, state: "closed", title: "Version check: arc", ...by }, { number: 1, state: "closed", title: "App request: Arc", ...by }, { number: 3, state: "closed", title: "App request: Arc Studio", ...by }]);
  await syncIssues(old.api, found(app("arc")), ids);
  assert.match(old.issues[0].body, /Other issues about this app: #2, #1\./);
});

test("a marker in someone else's issue means nothing, and a run opens only a few", async () => {
  const spoof = fake([{ number: 1, state: "open", title: "x", labels: ["discontinued"], user: { login: "someone" }, body: issueBody(app("arc")) }]);
  await syncIssues(spoof.api, found(app("arc")), ids);
  assert.equal(spoof.issues.length, 2);
  const many = Array.from({ length: MAX_NEW + 2 }, (_, i) => `app-${i}`);
  const gh = fake();
  await syncIssues(gh.api, found(...many.map((id) => app(id))), new Set(many));
  assert.equal(gh.issues.length, MAX_NEW);
  await syncIssues(gh.api, found(...many.map((id) => app(id))), new Set(many));
  assert.equal(gh.issues.length, many.length);
});

test("the weekly report holds what the daily check found", () => {
  const f = { ...found(app("arc"), app("gone", undefined, { decided: "deprecated" })), quiet: [{ id: "b", version: "1", released: "2020-01-01", from: "date of the file", days: 2000, term: 365 }, { id: "c", version: "3.7", released: "2021-01-01", from: "date of the file", days: 1900, term: 365, elsewhere: "5.0" }] };
  const md = weekly([], { versions: {}, status: {}, discontinued: f });
  assert.match(md, /may have stopped \(1\)\n\n- `arc`: Sign/);
  assert.match(md, /\(1\)[\s\S]*\| `b` \| 1 \| 2020-01-01 \| 2000 \| 365 \| date of the file \|/);
  assert.match(md, /may read an old source: `c` \(3\.7 of 2021-01-01, elsewhere 5\.0\)/);
  assert.match(weekly([], { versions: {}, status: {} }), /left no result/);
});

test("a request for an app that Homebrew marks as stopped waits for a maintainer", async () => {
  const ctx = (cask: object): Context => ({
    labels: new Map(),
    casks: [{ ...cask, url: "https://arc.example/Arc.dmg" }],
    recipes: [],
    recentByAuthor: 0,
    recentAuto: 0,
    probe: async () => ({ ok: true, status: 200, finalUrl: "https://arc.example/Arc.dmg", contentType: "application/x-apple-diskimage", size: 50_000_000, format: "dmg" }),
  });
  const form = "### App name\n\nArc\n\n### Homepage\n\nhttps://arc.example/\n\n### Download URL\n\nhttps://arc.example/Arc.dmg\n\n### Team ID (optional)\n\n_No response_\n";
  const d = await precheck(form, ctx(arc));
  assert.equal(d.decision, "review");
  assert.match(d.reasons.join(), /discontinued by its vendor since 2026-12-22/);
  assert.equal((await precheck(form, ctx({ token: "arc" }))).decision, "auto");
});
