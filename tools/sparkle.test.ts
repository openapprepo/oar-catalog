// Sparkle feeds: reading an appcast, and when the feed an app names in its Info.plist may become version_from.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { sparkleFeed } from "./draft.ts";
import { appcastVersion, parseAppcast, xmlText } from "./verify.ts";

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
