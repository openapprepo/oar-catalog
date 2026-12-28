// Sparkle feeds: reading an appcast, and when the feed an app names in its Info.plist may become version_from.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { sparkleFeed } from "./draft.ts";
import type { Recipe } from "./recipe.ts";
import { answerSummary, appcastVersion, parseAppcast, resolveDownload, xmlText } from "./verify.ts";

const FIXTURES = resolve(import.meta.dirname, "fixtures");

test("an appcast gives the download and version of its first item", () => {
  const xml = readFileSync(join(FIXTURES, "appcast.xml"), "utf8");
  assert.deepEqual(parseAppcast(xml), { url: "https://downloads.example.com/ExampleApp-2.8.1.zip", version: "2.8.1" });
});

test("the version can also be an attribute of the enclosure", () => {
  const xml = '<rss><channel><item><enclosure url="https://example.com/A-1.2.dmg" sparkle:shortVersionString="1.2"/></item></channel></rss>';
  assert.deepEqual(parseAppcast(xml), { url: "https://example.com/A-1.2.dmg", version: "1.2" });
});

test("TeamViewer's appcast names only sparkle:version, read only when the recipe asks", () => {
  // As it answered on 7 December 2026, shortened: the first item is TeamViewer itself, the second TeamViewer Host.
  const xml = `<rss xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle"><channel>
    <item><enclosure url="https://dl.teamviewer.com/download/version_15x/update/15.84.7/TeamViewer.pkg" sparkle:version="15.84.7" teamviewer:module="full" /></item>
    <item><enclosure url="https://dl.teamviewer.com/download/version_15x/update/15.84.7/TeamViewerHost.pkg" sparkle:version="15.84.8" teamviewer:module="host" /></item>
  </channel></rss>`;
  assert.equal(appcastVersion(xml, "version"), "15.84.7");
  assert.equal(appcastVersion(xml, "shortVersionString"), null);
  assert.equal(appcastVersion("<item><sparkle:version> 2.0 </sparkle:version></item>", "version"), "2.0");
  assert.equal(appcastVersion('<item><enclosure sparkle:version="1.0; rm -rf" /></item>', "version"), null);
});

test("an appcast without an https enclosure is refused", () => {
  assert.throws(() => parseAppcast('<rss><channel><item><enclosure url="http://example.com/A.dmg"/></item></channel></rss>'), /no https enclosure/);
  assert.throws(() => parseAppcast("<rss><channel></channel></rss>"), /no https enclosure/);
});

// An appcast is XML: what it says is the text after entities are decoded. A reader on the Mac must decode the
// same way, so the Mac and the catalog read one appcast alike. A null URL means refused.
const APPCAST_CASES: [item: string, url: string | null, version: string | null][] = [
  // HandBrake's real enclosure: with the literal "&amp;" the link serves an HTML page instead of the dmg.
  [
    '<enclosure sparkle:version="2026060700" sparkle:shortVersionString="1.11.2" url="https://handbrake.fr/rotation.php?file=HandBrake-1.11.2.dmg&amp;update=true" length="47978117"/>',
    "https://handbrake.fr/rotation.php?file=HandBrake-1.11.2.dmg&update=true",
    "1.11.2",
  ],
  ['<enclosure url="https://x.example/A.dmg" sparkle:shortVersionString="2.0&#46;1"/>', "https://x.example/A.dmg", "2.0.1"],
  ['<sparkle:shortVersionString>3.0 &#x28;45&#x29;</sparkle:shortVersionString><enclosure url="https://x.example/A.dmg"/>', "https://x.example/A.dmg", "3.0 (45)"],
  // CDATA is taken as it stands; whitespace around the element's text is not part of the version.
  ['<sparkle:shortVersionString><![CDATA[4.1]]></sparkle:shortVersionString><enclosure url="https://x.example/A.dmg"/>', "https://x.example/A.dmg", "4.1"],
  ["<sparkle:shortVersionString>\n  5.2\n</sparkle:shortVersionString><enclosure url='https://x.example/A.dmg'/>", "https://x.example/A.dmg", "5.2"],
  // One pass: "&amp;amp;" is "&amp;", never "&".
  ['<enclosure length="1" url = "https://x.example/a?b=1&amp;amp;c=2"/>', "https://x.example/a?b=1&amp;c=2", null],
  // A bare "&" or an entity XML does not define stays as it is.
  ['<enclosure url="https://x.example/a?b=1&c=2&nbsp;"/>', "https://x.example/a?b=1&c=2&nbsp;", null],
  // What the text says after decoding is checked: no "<", ">", quote, whitespace or control character in a URL.
  ['<enclosure url="https://x.example/a&lt;b.dmg"/>', null, null],
  ['<enclosure url="https://x.example/a&#32;b.dmg"/>', null, null],
  ['<enclosure url="https://x.example/a&#x0A;b.dmg"/>', null, null],
  // Outside one plain shape Foundation and Node read a URL differently, so both refuse it.
  ['<enclosure url="https:///x.example/a.dmg"/>', null, null],
  ['<enclosure url="https://x.example\\evil.example/a.dmg"/>', null, null],
  ['<enclosure url="https://user@x.example:8443/a.dmg#top"/>', null, null],
  ['<enclosure url="https://bücher.example/a{b}.dmg"/>', null, null],
  ['<enclosure url="https://x.example/a%zz.dmg"/>', null, null],
  ['<enclosure url="https://x.example/Wireshark%205.0.0.dmg?a=1&amp;b=(2)"/>', "https://x.example/Wireshark%205.0.0.dmg?a=1&b=(2)", null],
  ['<enclosure url="https://x.example/A.dmg" sparkle:shortVersionString="1.0&quot;; rm -rf"/>', "https://x.example/A.dmg", null],
  // Only the url attribute itself, wherever it stands in the tag.
  ['<enclosure url="https://x.example/A.dmg" type="application/octet-stream" data-url="https://evil.example/x.dmg"/>', "https://x.example/A.dmg", null],
];

test("an appcast is read as XML: entities decoded, then checked as strictly as on the Mac", () => {
  for (const [item, url, version] of APPCAST_CASES) {
    const xml = `<rss><channel><item>${item}</item></channel></rss>`;
    if (url === null) assert.throws(() => parseAppcast(xml), /no https enclosure/, item);
    else assert.deepEqual(parseAppcast(xml), { url, version }, item);
  }
});

test("numeric references outside Unicode, to a surrogate or to NUL are not decoded", () => {
  assert.equal(xmlText("&#0;&#xD800;&#x110000;&#99999999;&#65;&#x42;&apos;&gt;"), "&#0;&#xD800;&#x110000;&#99999999;AB'>");
});

test("the app's own feed is used only on the site of the download or the homepage", () => {
  const home = "https://example.com/app";
  assert.deepEqual(sparkleFeed("https://updates.example.com/appcast.xml", "https://downloads.example.com/A.dmg", home), { feed: "https://updates.example.com/appcast.xml", note: null });
  assert.deepEqual(sparkleFeed(null, "https://downloads.example.com/A.dmg", home), { feed: null, note: null });
  const elsewhere = sparkleFeed("https://feeds.other-host.net/appcast.xml", "https://downloads.example.com/A.dmg", home);
  assert.equal(elsewhere.feed, null);
  assert.match(elsewhere.note!, /not on the site of the download or the homepage/);
  assert.match(sparkleFeed("http://example.com/appcast.xml", "https://example.com/A.dmg", home).note!, /not plain https/);
  assert.match(sparkleFeed("https://user:pw@example.com/appcast.xml", "https://example.com/A.dmg", home).note!, /not plain https/);
  assert.match(sparkleFeed("not a url", "https://example.com/A.dmg", home).note!, /not a URL/);
});

test("rule S: the appcast's own download with its sparkle:version, only when the recipe asks for version", () => {
  const item = '<rss><channel><item><enclosure url="https://x.example/Dia-1.60.1-92169.zip" sparkle:version="92169" sparkle:shortVersionString="1.60.1 (92169)"/></item></channel></rss>';
  assert.deepEqual(parseAppcast(item, "version"), { url: "https://x.example/Dia-1.60.1-92169.zip", version: "92169" });
  assert.deepEqual(parseAppcast(item), { url: "https://x.example/Dia-1.60.1-92169.zip", version: "1.60.1 (92169)" });
  // The element form, and a hostile value that the version charset refuses.
  assert.equal(parseAppcast('<item><sparkle:version>6610</sparkle:version><enclosure url="https://x.example/T.zip"/></item>', "version").version, "6610");
  assert.equal(parseAppcast('<item><enclosure url="https://x.example/T.zip" sparkle:version="1; rm -rf /"/></item>', "version").version, null);
});

const recipe = (version_from: unknown, download?: string) =>
  ({ id: "x", name: "X", bundle_id: "com.x", team_id: "ABCDE12345", install: { format: "zip", app: "X.app", version_from, ...(download ? { download } : {}) } }) as unknown as Recipe;

async function withFetch<T>(answer: (url: string, init?: RequestInit) => Response, run: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => answer(String(url), init)) as typeof fetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = real;
  }
}

test("rule S: resolveDownload takes the enclosure and sparkle:version without a fixed download", async () => {
  const feed = "https://x.example/appcast.xml";
  const xml = (attrs: string) => `<rss><channel><item><enclosure url="https://x.example/X-2.0.zip" ${attrs}/></item></channel></rss>`;
  const vf = { type: "sparkle", feed, version: "version" };
  assert.deepEqual(await withFetch(() => new Response(xml('sparkle:version="200" sparkle:shortVersionString="2.0 (build 200)"')), () => resolveDownload(recipe(vf))), { url: "https://x.example/X-2.0.zip", version: "200" });
  // Asked for by name: an item without a valid sparkle:version is of no use.
  await assert.rejects(withFetch(() => new Response(xml('sparkle:shortVersionString="2.0"')), () => resolveDownload(recipe(vf))), /sparkle:version/);
  await assert.rejects(withFetch(() => new Response(xml('sparkle:version="2.0&quot;; x"')), () => resolveDownload(recipe(vf))), /sparkle:version/);
  // Without version: unchanged, the shortVersionString or nothing.
  assert.deepEqual(await withFetch(() => new Response(xml('sparkle:version="200"')), () => resolveDownload(recipe({ type: "sparkle", feed }))), { url: "https://x.example/X-2.0.zip", version: null });
  // With a fixed download: unchanged, the appcast only gives the version.
  assert.deepEqual(await withFetch(() => new Response(xml('sparkle:version="200"')), () => resolveDownload(recipe(vf, "https://x.example/latest.pkg"))), { url: "https://x.example/latest.pkg", version: "200" });
});

test("rule G: resolveDownload passes the tag prefix to the GitHub redirect", async () => {
  const redirect = (location: string) => () => new Response(null, { status: 302, headers: { location } });
  const vf = { type: "github", repo: "Kong/insomnia", asset: "Insomnia.Core-*.dmg", tag_prefix: "core@" };
  assert.deepEqual(await withFetch(redirect("https://github.com/Kong/insomnia/releases/tag/core@13.5.0"), () => resolveDownload(recipe(vf))), {
    url: "https://github.com/Kong/insomnia/releases/download/core%4013.5.0/Insomnia.Core-13.5.0.dmg",
    version: "13.5.0",
  });
  await assert.rejects(withFetch(redirect("https://github.com/Kong/insomnia/releases/tag/lib@1.0.0"), () => resolveDownload(recipe(vf))), /does not start with core@/);
  const { tag_prefix: _, ...plain } = vf;
  await assert.rejects(withFetch(redirect("https://github.com/Kong/insomnia/releases/tag/core@13.5.0"), () => resolveDownload(recipe(plain))), /not a version/);
});

test("a warning about an appcast says what came back", () => {
  assert.equal(
    answerSummary(200, "text/html; charset=UTF-8", null, '<!DOCTYPE html>\n<html lang="en">\n  <head><title>Just a moment...</title>'),
    "HTTP 200, text/html; charset=UTF-8, 72 bytes, starts with: <!DOCTYPE html> <html lang=en> <head><title>Just a moment...</title>",
  );
  assert.equal(answerSummary(200, null, "https://example.com/other.xml", ""), "HTTP 200, no Content-Type, 0 bytes, redirected to https://example.com/other.xml, empty body");
  assert.ok(!/[`"']/.test(answerSummary(200, "application/xml", null, "`a` \"b\" 'c'")));
});

test("the item with the highest sparkle:version outside a channel counts, as Sparkle picks; item: first takes the first", () => {
  // Shaped like Luna Display's appcast on 28 December 2026: the oldest item first, then the newest, then the rest.
  const xml = `<rss xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle"><channel>
    <item><enclosure url="https://x.example/Luna-5.3.5.4919.dmg" sparkle:version="4919" sparkle:shortVersionString="5.3.5"/></item>
    <item><enclosure url="https://x.example/Luna-5.3.10.5049.dmg" sparkle:version="5049" sparkle:shortVersionString="5.3.10"/></item>
    <item><sparkle:channel>beta</sparkle:channel><enclosure url="https://x.example/Luna-5.4.0.5100.dmg" sparkle:version="5100" sparkle:shortVersionString="5.4.0"/></item>
    <item><enclosure url="https://x.example/Luna-5.3.9.5015.dmg" sparkle:version="5015" sparkle:shortVersionString="5.3.9"/></item>
  </channel></rss>`;
  assert.deepEqual(parseAppcast(xml), { url: "https://x.example/Luna-5.3.5.4919.dmg", version: "5.3.5" });
  assert.deepEqual(parseAppcast(xml, "shortVersionString", "highest_build"), { url: "https://x.example/Luna-5.3.10.5049.dmg", version: "5.3.10" });
  assert.equal(appcastVersion(xml, "version", "highest_build"), "5049");
  // Dotted build numbers are compared number by number: 1.10 is newer than 1.9.
  const dotted = '<item><enclosure url="https://x.example/A.dmg" sparkle:version="1.9"/></item><item><enclosure url="https://x.example/B.dmg" sparkle:version="1.10"/></item>';
  assert.equal(parseAppcast(dotted, "version", "highest_build").url, "https://x.example/B.dmg");
  // An item may carry attributes: Deckset's newest item declares the sparkle namespace on <item> itself.
  const deckset = `<item><enclosure url="https://x.example/2823.dmg" sparkle:version="2823" sparkle:shortVersionString="2.1.0"/></item>
    <item xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle"><sparkle:version>2836</sparkle:version><sparkle:shortVersionString>2.1.1</sparkle:shortVersionString><enclosure url="https://x.example/2836.dmg"/></item>`;
  assert.deepEqual(parseAppcast(deckset, "shortVersionString", "highest_build"), { url: "https://x.example/2836.dmg", version: "2.1.1" });
  // Only an item element counts, not another element whose name starts with item.
  assert.equal(parseAppcast(`<items><enclosure url="https://x.example/9.dmg" sparkle:version="9"/></items>` + deckset, "version", "highest_build").url, "https://x.example/2836.dmg");
});

test("a commented-out item and the delta enclosures of an item never count, with either pick", () => {
  const deltas = `<item><sparkle:deltas><enclosure url="https://x.example/9-8.delta" sparkle:version="9" sparkle:deltaFrom="8"/></sparkle:deltas><enclosure url="https://x.example/9.dmg" sparkle:version="9"/></item>`;
  for (const pick of ["first", "highest_build"] as const) {
    assert.equal(parseAppcast(deltas, "version", pick).url, "https://x.example/9.dmg", pick);
    const commented = `<!-- <item><enclosure url="https://x.example/99.dmg" sparkle:version="99"/></item> -->` + deltas;
    assert.deepEqual(parseAppcast(commented, "version", pick), { url: "https://x.example/9.dmg", version: "9" }, pick);
  }
  // A comment inside CDATA is text, not a comment: the item around it stays.
  const cdata = `<item><description><![CDATA[<!-- not a comment ]]></description><enclosure url="https://x.example/5.dmg" sparkle:version="5"/></item>-->`;
  assert.equal(parseAppcast(cdata, "version", "highest_build").url, "https://x.example/5.dmg");
});

test("enclosure picks the items of one app in an appcast with several; a tie or a build that is not a plain number refuses the appcast", () => {
  const item = (v: string, name = v) => `<item><enclosure url="https://x.example/${name}.pkg" sparkle:version="${v}"/></item>`;
  // TeamViewer's appcast on 28 December 2026: TeamViewer and TeamViewer Host with one build.
  const tv = item("15.85.6", "TeamViewer") + item("15.85.6", "TeamViewerHost");
  assert.throws(() => parseAppcast(tv, "version", "highest_build"), /share the highest sparkle:version.*enclosure/);
  assert.equal(parseAppcast(tv, "version", "highest_build", { enclosure: "*/TeamViewerHost.pkg" }).url, "https://x.example/TeamViewerHost.pkg");
  assert.equal(parseAppcast(tv, "version", "highest_build", { enclosure: "*/TeamViewer.pkg" }).url, "https://x.example/TeamViewer.pkg");
  assert.equal(parseAppcast(item("15.80", "TeamViewerHost") + tv, "version", "first", { enclosure: "*/TeamViewerHost.pkg" }).version, "15.80");
  assert.throws(() => parseAppcast(tv, "version", "highest_build", { enclosure: "*/TeamViewerQS.pkg" }), /no item with an enclosure that matches/);
  // TeamViewer's own attribute picks the same items; with both, an item must match both.
  const tva = `<item><enclosure url="https://x.example/TeamViewer.pkg" sparkle:version="15.85.6" teamviewer:module="full"/></item><item><enclosure url="https://x.example/TeamViewerHost.pkg" sparkle:version='15.85.6' teamviewer:module='host'/></item>`;
  assert.equal(parseAppcast(tva, "version", "highest_build", { attributes: { "teamviewer:module": "host" } }).url, "https://x.example/TeamViewerHost.pkg");
  assert.equal(parseAppcast(tva, "version", "highest_build", { attributes: { "teamviewer:module": "full" } }).url, "https://x.example/TeamViewer.pkg");
  assert.equal(parseAppcast(tva, "version", "highest_build", { enclosure: "*/TeamViewerHost.pkg", attributes: { "teamviewer:module": "host" } }).url, "https://x.example/TeamViewerHost.pkg");
  assert.throws(() => parseAppcast(tva, "version", "highest_build", { enclosure: "*/TeamViewer.pkg", attributes: { "teamviewer:module": "host" } }), /no item with an enclosure that matches \*\/TeamViewer\.pkg and teamviewer:module="host"/);
  assert.throws(() => parseAppcast(tva, "version", "highest_build", { attributes: { "teamviewer:module": "Host" } }), /no item/);
  // An item without an enclosure (release notes only, as Captin and Default Folder X list) is no update and does not count.
  assert.equal(parseAppcast(item("209", "Captin") + "<item><sparkle:version>209</sparkle:version></item>" + item("179", "Captin1.3.1"), "version", "highest_build").url, "https://x.example/Captin.pkg");
  // "." and other characters stand for themselves: only "*" is a wildcard.
  assert.throws(() => parseAppcast(tv, "version", "highest_build", { enclosure: "*/TeamViewer.pkgX" }), /no item/);
  assert.throws(() => parseAppcast(item("1", "aXpkg"), "version", "highest_build", { enclosure: "*/a.pkg" }), /no item/);
  assert.throws(() => parseAppcast(item("12") + item("12a"), "version", "highest_build"), /numeric sparkle:version.*item: first/);
  assert.throws(() => parseAppcast("<rss><channel><item><sparkle:channel>beta</sparkle:channel>" + item("3").slice(6), "version", "highest_build"), /no item outside a channel/);
});
