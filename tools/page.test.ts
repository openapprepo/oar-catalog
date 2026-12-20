// version_from page: the download link changes with every version and only a page of the vendor names it. What a link
// pattern may be, which links fit it, which link is taken from a page, and that an entry of versions.json can only
// name a link that fits the pattern of its recipe. No network: pages and HEAD are stand-ins.
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkRecipe, compareVersions, fillPattern, findLink, findVersion, fitsPattern, folderMark, linkPattern, newestLink, RecipeError, versionMark, type Recipe } from "./recipe.ts";
import { assemble, checkEntry, currentLink, DAILY, extract, page, plan, VersionsError, type Head, type VersionEntry } from "./versions.ts";

const PATTERN = "https://cdn.example.com/releases/*/App-*.dmg";
const PAGE = "https://example.com/download";
const LINK = "https://cdn.example.com/releases/4.2/App-4.2.1.dmg";
const good = (): Record<string, any> => ({
  id: "x-app",
  name: "X App",
  vendor: "X Corp",
  bundle_id: "com.example.x",
  team_id: "ABCDE12345",
  homepage: "https://example.com/",
  description: "An app that does something useful for its users.",
  category: "utilities",
  install: { format: "dmg", app: "X.app", download: PATTERN, version_from: { type: "page", url: PAGE } },
  sources: { installomator: "xapp" },
});
const recipe = checkRecipe("x-app.yaml", good());
const entry = (over: Partial<VersionEntry> = {}): VersionEntry => ({ id: "x-app", version: "4.2.1", download: LINK, size: 1000, last_modified: "2026-12-03T15:39:51Z", ...over });
const headOf = (e: VersionEntry): Head => ({ finalUrl: e.download, size: e.size, lastModified: e.last_modified });

test("a link pattern is an https URL with stars in its path only", () => {
  for (const ok of [PATTERN, "https://example.com/App-*.dmg", "https://example.com:8443/a/*/b/*/c-*.pkg", "https://example.com/App%20Name-*.zip"]) assert.ok(linkPattern(ok), ok);
  for (const bad of [
    "https://cdn.example.com/releases/App.dmg", // no star: that is a fixed link, for version_from extract
    "https://*.example.com/App-*.dmg",
    "https://*/App-*.dmg",
    "https://example.com*/App.dmg",
    "http://example.com/App-*.dmg",
    "https://user@example.com/App-*.dmg",
    "https://example.com/App-*.dmg?v=1",
    "https://example.com/App.dmg?v=*",
    "https://example.com/App-*.dmg#x",
    "https://example.com/**/App.dmg",
    "https://example.com/a b/App-*.dmg",
    `https://example.com/${"*-".repeat(9)}App.dmg`,
    `https://example.com/${"a".repeat(500)}*`,
    "*",
    7,
    null,
  ]) assert.ok(!linkPattern(bad), String(bad).slice(0, 60));
});

test("a link fits only when every literal part is the same and a star stays inside one path segment", () => {
  for (const ok of [LINK, "https://cdn.example.com/releases/v4/App-4.2.1_arm64+b7.dmg"]) assert.ok(fitsPattern(PATTERN, ok), ok);
  for (const bad of [
    "https://evil.example/releases/4.2/App-4.2.1.dmg",
    "https://cdn.example.com.evil.example/releases/4.2/App-4.2.1.dmg",
    "https://cdn.example.com/releases/4.2/extra/App-4.2.1.dmg",
    "https://cdn.example.com/releases/../App-4.2.1.dmg",
    "https://cdn.example.com/releases/./App-4.2.1.dmg",
    "https://cdn.example.com/releases//App-4.2.1.dmg",
    "https://cdn.example.com/releases/4.2/App-.dmg",
    "https://cdn.example.com/releases/4.2/App-4.2.1.dmg?to=https://evil.example/",
    "https://cdn.example.com/releases/4.2/App-4.2.1.dmg#x",
    "https://cdn.example.com/releases/4.2/App-4%2F2.dmg",
    "https://cdn.example.com/releases/4.2/App-4.2.1.dmg.pkg",
    "https://cdn.example.com/releases/4.2/Other-4.2.1.dmg",
    "http://cdn.example.com/releases/4.2/App-4.2.1.dmg",
    "https://user@cdn.example.com/releases/4.2/App-4.2.1.dmg",
    `https://cdn.example.com/releases/4.2/App-${"1".repeat(101)}.dmg`,
    PATTERN,
    null,
  ]) assert.ok(!fitsPattern(PATTERN, bad), String(bad));
  // A pattern that is no pattern fits nothing.
  assert.ok(!fitsPattern(LINK, LINK));
});

test("the link on a page is the first one that fits, written out or in an href, also relative", () => {
  const old = "https://cdn.example.com/releases/4.1/App-4.1.0.dmg";
  assert.equal(findLink(PAGE, `<a href="${LINK}">Download</a> <a href="${old}">Older</a>`, PATTERN), LINK);
  assert.equal(findLink(PAGE, `<a href='https://evil.example/releases/9/App-9.dmg'>x</a><a href='${LINK}'>y</a>`, PATTERN), LINK);
  assert.equal(findLink("https://cdn.example.com/get/", `<a class="b" href="/releases/4.2/App-4.2.1.dmg">`, PATTERN), LINK);
  assert.equal(findLink(PAGE, `{"mac":{"url":"https:\\/\\/cdn.example.com\\/releases\\/4.2\\/App-4.2.1.dmg"}}`, PATTERN), LINK);
  assert.equal(findLink(PAGE, `window.dl = '${LINK}';`, PATTERN), LINK);
  assert.equal(findLink(PAGE, `<a href="https://cdn.example.com/releases/4.2/App-4.2.1.pkg">`, PATTERN), null);
  assert.equal(findLink(PAGE, "", PATTERN), null);
  assert.equal(findLink(PAGE, `<a href="http://[bad">${"x".repeat(1000)}`, PATTERN), null);
});

test("a recipe with version_from page needs a page and a pattern, and nothing else decides how the link is found", () => {
  assert.equal(recipe.install.download, PATTERN);
  const refuse = (change: (r: Record<string, any>) => void, why: RegExp) => {
    const r = good();
    change(r);
    assert.throws(() => checkRecipe("x-app.yaml", r), (e: unknown) => e instanceof RecipeError && why.test((e as Error).message));
  };
  refuse((r) => (r.install.download = LINK), /install\.download.*link pattern/);
  refuse((r) => delete r.install.download, /install\.download.*link pattern/);
  refuse((r) => (r.install.download = "https://*.example.com/App-*.dmg"), /install\.download.*link pattern/);
  refuse((r) => delete r.install.version_from.url, /version_from\.url/);
  refuse((r) => (r.install.version_from.url = "http://example.com/download"), /version_from\.url/);
  refuse((r) => (r.install.version_from.regex = "href=\"(.*)\""), /version_from\.regex.*unknown field/);
  refuse((r) => (r.install.version_from.script = "curl | sh"), /version_from\.script.*unknown field/);
  // A pattern belongs to page alone: the other types keep a fixed link.
  for (const vf of [{ type: "extract" }, { type: "redirect" }]) refuse((r) => (r.install.version_from = vf), /install\.download.*only version_from page/);
});

test("an entry for a page recipe may only name a link that fits the recipe's pattern", () => {
  assert.deepEqual(checkEntry(entry(), [recipe]), entry());
  for (const download of ["https://evil.example/releases/4.2/App-4.2.1.dmg", "https://cdn.example.com/releases/4.2/x/App-4.2.1.dmg", "https://cdn.example.com/releases/../App-4.2.1.dmg", PATTERN, "", null]) {
    assert.throws(() => checkEntry(entry({ download: download as string }), [recipe]), (e: unknown) => e instanceof VersionsError && /does not fit the pattern/.test((e as Error).message), String(download));
  }
});

test("the plan looks the link up and keeps an entry only while link, size and date are the same", async () => {
  const head = async (url: string) => {
    if (url !== LINK) throw new Error("HEAD: HTTP 404");
    return headOf(entry());
  };
  const previous = { versions: [entry()] };
  assert.deepEqual(await plan([recipe], previous, head, () => {}, async () => LINK), { keep: [entry()], todo: [], seen: [], stale: [] });
  // The page names a new link: the old entry describes another file, however alike.
  const next = "https://cdn.example.com/releases/4.3/App-4.3.0.dmg";
  assert.deepEqual(await plan([recipe], previous, async () => headOf(entry()), () => {}, async () => next), { keep: [], todo: ["x-app"], seen: [{ id: "x-app", version: "4.2.1" }], stale: [entry()] });
  // No link on the page: nothing to keep and nothing to do, with a warning. What was published stays.
  const warnings: string[] = [];
  assert.deepEqual(await plan([recipe], previous, head, (m) => void warnings.push(m), async () => { throw new Error("page: no link fits"); }), { keep: [], todo: [], seen: [{ id: "x-app", version: "4.2.1" }], stale: [entry()] });
  assert.deepEqual(warnings, ["x-app: page: no link fits; the published version (4.2.1) stays"]);
});

test("a page recipe keeps its last confirmed entry while the page gives no link, so the app stays installable", async () => {
  const first = "2026-12-03T18:00:00Z";
  const last = "2026-12-05T04:00:00Z";
  const head = { catalog: "oar", sequence: 1796465192, generated_at: "2026-12-05T10:00:00Z", recipes: [recipe] };
  const was = entry({ first_seen: first, last_seen: last });
  const published = { ...head, generated_at: last, versions: [was] };
  const noLink = async (): Promise<string> => { throw new Error("page: no link fits"); };
  const warnings: string[] = [];
  const planDoc = await plan([recipe], published, async () => headOf(entry()), (m) => void warnings.push(m), noLink);
  assert.deepEqual(planDoc, { keep: [], todo: [], seen: [{ id: "x-app", version: "4.2.1", first_seen: first }], stale: [was] });
  assert.deepEqual(warnings, [`x-app: page: no link fits; the published version (4.2.1, last confirmed ${last}) stays`]);
  // The same link and SHA-256 as were checked, with the date of the last build that confirmed them.
  const doc = assemble(head, planDoc, undefined);
  assert.deepEqual(doc.versions, [was]);
  assert.equal(Object.hasOwn(doc, "seen"), false);
  // Also without a plan, from the published file alone; and the link back means confirmed now.
  assert.deepEqual(assemble(head, undefined, undefined, undefined, published).versions, [was]);
  const back = await plan([recipe], doc, async () => headOf(entry()), () => {}, async () => LINK);
  assert.deepEqual(assemble({ ...head, generated_at: "2026-12-05T16:00:00Z" }, back, undefined).versions, [entry({ first_seen: first, last_seen: "2026-12-05T16:00:00Z" })]);
  // The page names another link whose file does not pass the check: the old entry stays, never one for the new link.
  const next = "https://cdn.example.com/releases/4.3/App-4.3.0.dmg";
  const moved = await plan([recipe], doc, async () => headOf(entry()), () => {}, async () => next);
  assert.deepEqual(moved.todo, ["x-app"]);
  assert.deepEqual(assemble(head, moved, { entries: [] }).versions, [was]);
});

test("the macOS step checks the link it found and puts that link in the entry", async () => {
  const checked: string[] = [];
  const ok = { failures: [], appVersion: "4.2.1", size: 1000 };
  const got = await extract(["x-app"], [recipe], async (url) => ({ ...headOf(entry()), finalUrl: url }), async (_r, link) => (checked.push(link), ok), () => {}, async () => LINK);
  assert.deepEqual(got, [entry()]);
  assert.deepEqual(checked, [LINK]);
  // A link outside the pattern never becomes an entry, whatever the lookup returns.
  const warnings: string[] = [];
  assert.deepEqual(await extract(["x-app"], [recipe], async () => headOf(entry()), async () => ok, (m) => void warnings.push(m), async () => "https://evil.example/App-1.dmg"), []);
  assert.match(warnings[0]!, /does not fit the pattern/);
});

test("a page is read over https only, through its redirects, and not beyond its size limit", async () => {
  const respond = (routes: Record<string, () => Response>) => (async (url: string | URL | Request) => routes[String(url)]!()) as typeof fetch;
  const html = `<a href="/releases/4.2/App-4.2.1.dmg">Download</a>`;
  const fetchFn = respond({
    [PAGE]: () => new Response(null, { status: 302, headers: { location: "https://cdn.example.com/get/" } }),
    "https://cdn.example.com/get/": () => new Response(html),
  });
  assert.deepEqual(await page(PAGE, { fetch: fetchFn }), { finalUrl: "https://cdn.example.com/get/", body: html });
  // Relative links count from where the page ended up.
  assert.equal(await currentLink(recipe, { fetch: fetchFn }), LINK);
  await assert.rejects(page(PAGE, { fetch: respond({ [PAGE]: () => new Response(null, { status: 301, headers: { location: "http://example.com/" } }) }) }), /non-https/);
  await assert.rejects(page(PAGE, { fetch: respond({ [PAGE]: () => new Response("no", { status: 503 }) }) }), /HTTP 503/);
  await assert.rejects(page(PAGE, { fetch: respond({ [PAGE]: () => new Response("x".repeat(2 * 1024 * 1024 + 1)) }) }), /larger than 2 MB/);
  await assert.rejects(currentLink(recipe, { fetch: respond({ [PAGE]: () => new Response("<p>Coming soon</p>") }) }), /no link on .* fits/);
  // A recipe with a fixed link needs no page.
  const fixed = { ...recipe, install: { ...recipe.install, download: "https://example.com/App.dmg", version_from: { type: "extract" } } } as Recipe;
  assert.equal(await currentLink(fixed, { fetch: respond({}) }), "https://example.com/App.dmg");
});

test("the workflow token goes to the GitHub API alone, per hop, and only when there is one", async () => {
  const API = "https://api.github.com/repos/x/y/releases/latest";
  const seen: Record<string, string | null> = {};
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    seen[String(url)] = new Headers(init?.headers).get("authorization");
    if (String(url) === API) return new Response(null, { status: 302, headers: { location: "https://api.github.com.example.com/next" } });
    if (String(url) === PAGE) return new Response(null, { status: 302, headers: { location: API } });
    return new Response("ok");
  }) as typeof fetch;
  // To the API, with the token; a redirect from there to another host (even one that starts with the same name) without it.
  await page(API, { fetch: fetchFn, githubToken: "t0ken" });
  assert.deepEqual(seen, { [API]: "Bearer t0ken", "https://api.github.com.example.com/next": null });
  // A vendor's page never gets it, also not when it redirects to the API: there only the API hop carries it.
  for (const k of Object.keys(seen)) delete seen[k];
  await page(PAGE, { fetch: fetchFn, githubToken: "t0ken" });
  assert.deepEqual(seen, { [PAGE]: null, [API]: "Bearer t0ken", "https://api.github.com.example.com/next": null });
  // Without a token the request is as it always was.
  for (const k of Object.keys(seen)) delete seen[k];
  await page(API, { fetch: fetchFn, githubToken: undefined });
  assert.equal(seen[API], null);
  // The token is read from the environment once and removed from it, so nothing started later inherits it.
  assert.equal(process.env.OAR_GITHUB_API_TOKEN, undefined);
});

test("a \"latest\" link that redirects to a link that fits gives that link, without fetching the file", async () => {
  const fetched: string[] = [];
  const respond = (routes: Record<string, () => Response>) =>
    (async (url: string | URL | Request) => {
      fetched.push(String(url));
      const route = routes[String(url)];
      if (!route) throw new Error(`fetched ${url}`);
      return route();
    }) as typeof fetch;
  const latest = "https://example.com/download/latest";
  const r = good();
  r.install.version_from = { type: "page", url: latest };
  const redirecting = checkRecipe("x-app.yaml", r);
  // Through more than one hop; the file at the end is never asked for.
  const hops = respond({
    [latest]: () => new Response(null, { status: 302, headers: { location: "/get?os=mac" } }),
    "https://example.com/get?os=mac": () => new Response(null, { status: 302, headers: { location: LINK } }),
  });
  assert.equal(await currentLink(redirecting, { fetch: hops }), LINK);
  assert.deepEqual(fetched, [latest, "https://example.com/get?os=mac"]);
  assert.deepEqual(await page(latest, { fetch: hops, stopAt: (u) => u === LINK }), { finalUrl: LINK, body: "" });
  // A redirect elsewhere is followed and read as a page, as before: no fit there means no link.
  const elsewhere = respond({
    [latest]: () => new Response(null, { status: 302, headers: { location: "https://cdn.example.com/releases/4.2/App-4.2.1.pkg" } }),
    "https://cdn.example.com/releases/4.2/App-4.2.1.pkg": () => new Response("binary"),
  });
  await assert.rejects(currentLink(redirecting, { fetch: elsewhere }), /no link on .* fits/);
  // Another server is never taken, even with the same path.
  const otherHost = respond({
    [latest]: () => new Response(null, { status: 302, headers: { location: "https://evil.example/releases/4.2/App-4.2.1.dmg" } }),
    "https://evil.example/releases/4.2/App-4.2.1.dmg": () => new Response("binary"),
  });
  await assert.rejects(currentLink(redirecting, { fetch: otherHost }), /no link on .* fits/);
  // Over http the redirect is refused before anything is matched.
  const plain = respond({ [latest]: () => new Response(null, { status: 302, headers: { location: "http://cdn.example.com/releases/4.2/App-4.2.1.dmg" } }) });
  await assert.rejects(currentLink(redirecting, { fetch: plain }), /non-https/);
});

test("a page that names only the version: the highest one at the mark, filled into the pattern", async () => {
  const listing = `<a href="LightBurn-v1.7.08/">LightBurn-v1.7.08/</a> <a href="LightBurn-v2.0.05/">LightBurn-v2.0.05/</a> <a href="LightBurn-v2.0.5-RC1/">x</a> <a href="LightBurn-v1.10.0/">LightBurn-v1.10.0/</a>`;
  assert.equal(findVersion(listing, "LightBurn-v*"), "2.0.05");
  // A pre-release is never taken, however the mark is written: nobody looks at what the scheduled job picks.
  assert.equal(findVersion(listing, "LightBurn-v*/"), "2.0.05");
  assert.equal(findVersion("App-3.0-beta2.dmg App-2.9.dmg", "App-*.dmg"), "2.9");
  assert.equal(findVersion("App-3.0-beta2.dmg App-3.0rc1.dmg App-2.9.dmg", "App-*"), "2.9");
  assert.equal(findVersion("App-3.0-beta2.dmg", "App-*"), null);
  assert.equal(findVersion(`<a href="131.0.5856.59/">x</a><a href="99.0.1.2/">y</a><a href="../">up</a>`, `href="*/"`), "131.0.5856.59");
  assert.equal(findVersion("Version 4.2.1 (build 7)", "Version * ("), "4.2.1");
  // A space in the mark stands for any run of white space, line breaks included (Ableton's release notes, PR 756).
  const ableton = `<div class="release-notes" id="live-12417"><div class="body-text"><h2 class="">\n      12.4.17\n      Release Notes</h2>\n<h2 class="">\n  12.4.9\n  Release Notes</h2>`;
  assert.equal(findVersion(ableton, `<h2 class=""> * Release Notes`), "12.4.17");
  assert.equal(findVersion("Version\t\t4.2.1  (build 7)", "Version * ("), "4.2.1");
  // White space is never made up where the mark has none, and letters still have to match.
  assert.equal(findVersion("Version4.2.1", "Version *"), null);
  assert.equal(findVersion(ableton, `<h2 class=""> * Release Note `), null);
  assert.equal(findVersion("Version four", "Version *"), null);
  assert.equal(findVersion(listing, "v(.*)"), null, "a mark is text, not an expression");
  assert.equal(findVersion(listing, "*"), null);

  for (const [a, b, want] of [["1.10", "1.9", 1], ["1.9", "1.10", -1], ["2.0", "2.0.0", 0], ["2.0.05", "2.0.5", 0], ["1.0-2", "1.0.10", -1], ["131.0.5856.59", "99.9", 1], ["2.1-beta", "2.1", -1], ["2.1", "2.1-rc.1", 1], ["2.1-beta", "2.0.9", 1]] as const) assert.equal(compareVersions(a, b), want, `${a} ${b}`);

  for (const ok of ["LightBurn-v*", `href="*/"`, "Version * (", "v*."]) assert.ok(versionMark(ok), ok);
  for (const bad of ["*", "v*", "a*b*c", "no star", "a\n*", "é-*", "x".repeat(100) + "*", 7, null]) assert.ok(!versionMark(bad), String(bad));

  assert.equal(fillPattern("https://files.example.com/Release/App-v*/App.V*.dmg", "2.0.05"), "https://files.example.com/Release/App-v2.0.05/App.V2.0.05.dmg");
  assert.equal(fillPattern("https://files.example.com/App-*.dmg", "1/../2"), null);
  assert.equal(fillPattern("https://files.example.com/App-*.dmg", "1".repeat(101)), null);

  const r = good();
  r.install.download = "https://files.example.com/Release/App-v*/App.V*.dmg";
  r.install.version_from = { type: "page", url: PAGE, version: "LightBurn-v*" };
  const marked = checkRecipe("x-app.yaml", r);
  const respond = (body: string) => (async () => new Response(body)) as unknown as typeof fetch;
  assert.equal(await currentLink(marked, { fetch: respond(listing) }), "https://files.example.com/Release/App-v2.0.05/App.V2.0.05.dmg");
  await assert.rejects(currentLink(marked, { fetch: respond("<p>Coming soon</p>") }), /no version on .* at LightBurn-v\*/);
  r.install.version_from.version = "v(.*)*x*";
  assert.throws(() => checkRecipe("x-app.yaml", r), /version_from\.version/);
});

test("a page with a folder step reads the listing, then the newest release folder, and takes the newest build there", async () => {
  for (const ok of ["Blender*/", "*/", "release-*/", "v*.x/", "release-*/macos-arm64/", "*/a/b/c/"]) assert.ok(folderMark(ok), ok);
  const bad = ["Blender*", "*/x", "*/x*/", "*/../", "*/./", "*//", "*/a/b/c/d/", "x/*/", "../*/", "a*b*/", "/*/", "Blen der*/", "x".repeat(100) + "*/", 7, null];
  for (const b of bad) assert.ok(!folderMark(b), String(b));

  const LISTING = "https://download.example.org/release/";
  const r = good();
  r.install.download = "https://download.example.org/release/Blender*/blender-*-macos-arm64.dmg";
  r.install.version_from = { type: "page", url: LISTING, folder: "Blender*/" };
  const foldered = checkRecipe("x-app.yaml", r);
  const listing = `<a href="Blender4.5/">Blender4.5/</a><a href="Blender5.10/">Blender5.10/</a><a href="Blender5.9/">Blender5.9/</a><a href="../">up</a>`;
  const builds = `<a href="blender-5.10.0-macos-arm64.dmg">x</a><a href="blender-5.10.2-macos-arm64.dmg">x</a><a href="blender-5.10.1-macos-arm64.dmg">x</a><a href="blender-5.10.2-macos-x64.dmg">x</a>`;
  const seen: string[] = [];
  const routes: Record<string, string> = { [LISTING]: listing, [`${LISTING}Blender5.10/`]: builds };
  const fetchFn = (async (url: string | URL | Request) => {
    seen.push(String(url));
    return routes[String(url)] === undefined ? new Response("no", { status: 404 }) : new Response(routes[String(url)]);
  }) as typeof fetch;
  // 5.10 is above 5.9, and in the folder the highest build wins, not the first one listed.
  assert.equal(await currentLink(foldered, { fetch: fetchFn }), "https://download.example.org/release/Blender5.10/blender-5.10.2-macos-arm64.dmg");
  assert.deepEqual(seen, [LISTING, `${LISTING}Blender5.10/`]);
  await assert.rejects(currentLink(foldered, { fetch: (async () => new Response("<p>empty</p>")) as unknown as typeof fetch }), /no folder on .* at Blender\*\//);
  routes[`${LISTING}Blender5.10/`] = "<p>nothing yet</p>";
  await assert.rejects(currentLink(foldered, { fetch: fetchFn }), /no link on .*Blender5\.10\/ fits/);

  // With a version mark the folder's page names only the version, as on a page without a folder step.
  r.install.download = "https://download.example.org/release/v*/App-*.dmg";
  r.install.version_from = { type: "page", url: LISTING, folder: "*/", version: "App-*.dmg" };
  const marked = checkRecipe("x-app.yaml", r);
  routes[LISTING] = `<a href="1.9/">1.9/</a><a href="2.0/">2.0/</a>`;
  routes[`${LISTING}2.0/`] = "Download App-2.0.dmg";
  assert.equal(await currentLink(marked, { fetch: fetchFn }), "https://download.example.org/release/v2.0/App-2.0.dmg");
  // A bare "*" counts only as a relative link: a number in another link's path is no release (KDE's listings link
  // https://www.linkedin.com/company/29561/ in their footer).
  routes[LISTING] = `<a href="1.9/">1.9/</a><a href="2.0/">2.0/</a><a href="https://www.linkedin.com/company/29561/">in</a><a href='/release/7.0/'>x</a>`;
  assert.equal(await currentLink(marked, { fetch: fetchFn }), "https://download.example.org/release/v2.0/App-2.0.dmg");

  r.install.version_from = { type: "page", url: LISTING, folder: "../*/" };
  assert.throws(() => checkRecipe("x-app.yaml", r), /version_from\.folder/);

  // A release folder that keeps its builds one level down (KDE's CI builds: release-26.12/macos-arm64/): the listing
  // names only the release folder, and the builds are read from the literal folder below it.
  const KDE = "https://cdn.example.org/ci-builds/kate/";
  r.install.download = "https://cdn.example.org/ci-builds/kate/release-*/macos-arm64/kate-release_*-*-macos-clang-arm64.dmg";
  r.install.version_from = { type: "page", url: KDE, folder: "release-*/macos-arm64/" };
  const nested = checkRecipe("x-app.yaml", r);
  routes[KDE] = `<a href="master/">master/</a><a href="release-26.08/">release-26.08/</a><a href="release-26.12/">release-26.12/</a><a href="release-25.12/">x</a>`;
  routes[`${KDE}release-26.12/macos-arm64/`] = `<a href="kate-release_26.12-13100-macos-clang-arm64.dmg">a</a><a href="kate-release_26.12-13186-macos-clang-arm64.dmg">b</a>`;
  seen.length = 0;
  assert.equal(await currentLink(nested, { fetch: fetchFn }), "https://cdn.example.org/ci-builds/kate/release-26.12/macos-arm64/kate-release_26.12-13186-macos-clang-arm64.dmg");
  assert.deepEqual(seen, [KDE, `${KDE}release-26.12/macos-arm64/`]);
  r.install.version_from = { type: "page", url: KDE, folder: "release-*/../" };
  assert.throws(() => checkRecipe("x-app.yaml", r), /version_from\.folder/);

  assert.equal(newestLink("https://x.example/", `<a href="https://x.example/a/App-1.dmg">`, "https://x.example/b/App-*.dmg"), null);
});

test("a recipe with check: daily is asked at most once a day", async () => {
  const t = Date.parse("2026-12-18T12:00:00Z");
  const at = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
  let asked = 0;
  const link = async () => (asked++, LINK);
  const head = async () => headOf(entry());
  const run = (lastSeen: string, rule: boolean, now = t) => plan([recipe], { versions: [entry({ last_seen: lastSeen })] }, head, () => {}, link, undefined, 0, () => now, { checksDaily: () => rule });
  // Confirmed an hour ago: the vendor is not asked, and the entry stays as it is, with its last_seen.
  const hourAgo = at(t - 3600_000);
  assert.deepEqual(await run(hourAgo, true), { keep: [], todo: [], seen: [{ id: "x-app", version: "4.2.1" }], stale: [entry({ last_seen: hourAgo })] });
  assert.equal(asked, 0);
  // A day later it is asked again, and kept when the file is the same.
  assert.deepEqual((await run(at(t - DAILY), true)).keep, [entry({ last_seen: at(t - DAILY) })]);
  assert.equal(asked, 1);
  // Without check: daily a recipe is asked every run; a last_seen after now (a clock that is off) does not hold it back.
  await run(hourAgo, false);
  await run(at(t + 3600_000), true);
  assert.equal(asked, 3);
});
