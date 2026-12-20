// The catalog site: a list of every app and a page per app, made from the built files. Text from the data is escaped,
// only https links become links, and pages work when versions.json or status.json are missing.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { appPage, day, esc, haystack, homePage, httpsLink, released, writeSite, type MdmInfo, type SiteData } from "./site.ts";
import type { Recipe } from "./recipe.ts";

const ROOT = resolve(import.meta.dirname, "..");
const recipe = (over: Partial<Recipe> = {}): Recipe => ({
  id: "x-app", name: "X App", vendor: "X Corp", bundle_id: "com.example.x", team_id: "ABCDE12345", homepage: "https://www.example.com/",
  description: "An app that does something useful.", category: "utilities", sources: { homebrew: "x-app" },
  install: { format: "dmg", app: "X.app", download: "https://example.com/X.dmg", version_from: { type: "extract" } as Recipe["install"]["version_from"], blocking: ["com.example.x"], self_updates: true },
  uninstall: { quit: ["com.example.x"], remove: ["/Applications/X.app"], remove_user_data: ["~/Library/Application Support/X"] },
  ...over,
});
const mdm: MdmInfo = {
  status: "analysed", analysed: { version: "1.0", at: "2026-12-10T08:00:00Z", method: "install" },
  code: { identifier: "com.example.x", team_id: "ABCDE12345", designated_requirement: 'anchor apple generic and identifier "com.example.x"' },
  helpers: [{ path: "Contents/Library/LoginItems/H.app", identifier_type: "bundleID", identifier: "com.example.x.helper", team_id: "ABCDE12345" }],
  declared_privacy: ["Camera", "SystemPolicyDownloadsFolder"],
  detected_privacy: [{ service: "ScreenCapture", level: "requested", evidence: ["Contents/Frameworks/index.node: CGRequestScreenCaptureAccess"] }],
  system_extensions: [{ bundle_id: "com.example.x.net", team_id: "ABCDE12345", types: ["network"] }],
  kernel_extensions: [], background_items: [{ kind: "daemon", label: "com.example.x.daemon", found_in: "install" }], notifications: true, advice: [],
};
const data = (over: Partial<SiteData> = {}): SiteData => ({
  recipes: [recipe(), recipe({ id: "b-app", name: "B App", bundle_id: "com.example.b", category: "media" })],
  mdm: new Map([["x-app", mdm]]),
  versions: new Map([["x-app", { version: "1.2.3", first_seen: "2026-12-15T10:31:00Z", app_signed_at: "2026-12-14T09:00:00Z", download: "https://example.com/X-1.2.3.dmg" }]]),
  status: new Map(),
  deprecations: new Map(),
  at: "2026-12-17T12:00:00Z",
  ...over,
});

test("text is escaped and only https links are links", () => {
  assert.equal(esc(`<script>"a" & 'b'</script>`), "&lt;script&gt;&quot;a&quot; &amp; &#39;b&#39;&lt;/script&gt;");
  assert.equal(httpsLink("https://example.com/a"), "https://example.com/a");
  for (const bad of ["javascript:alert(1)", "http://example.com/", "https://u:p@example.com/", "data:text/html,x", "", 7, undefined]) assert.equal(httpsLink(bad), undefined, String(bad));
  const evil = data({ recipes: [recipe({ name: `<img src=x onerror=alert(1)>`, homepage: "javascript:alert(1)" })] });
  const html = appPage(evil.recipes[0], evil);
  assert.ok(!html.includes("<img src=x"));
  assert.ok(!html.includes("javascript:"));
  assert.ok(homePage(evil).includes("&lt;img src=x onerror=alert(1)&gt;"));
});

test("dates are written in UTC", () => {
  assert.equal(day("2026-12-17T23:59:00Z"), "17 Dec 2026");
  assert.equal(day("2026-12-17T08:05:00Z", true), "17 Dec 2026, 08:05 UTC");
  assert.equal(day("nonsense"), "");
});

test("the list has every app A to Z, with its version and what the search matches", () => {
  const html = homePage(data());
  assert.ok(html.indexOf(`href="apps/b-app/"`) < html.indexOf(`href="apps/x-app/"`));
  assert.match(html, /data-f="sysext bg"/);
  assert.match(html, /data-t="2026-12-14T09:00:00Z"/);
  assert.match(html, /<span class="mono">1\.2\.3<\/span>/);
  const hay = haystack(recipe(), mdm);
  for (const w of ["x app", "x corp", "com.example.x", "abcde12345", "com.example.x.helper", "com.example.x.net", "com.example.x.daemon"]) assert.ok(hay.includes(w), w);
});

test("an app page shows the version, install and uninstall data and the MDM facts", () => {
  const d = data();
  const html = appPage(d.recipes[0], d);
  for (const s of ["1.2.3", "15 Dec 2026, 10:31 UTC", "14 Dec 2026", "/Applications/X.app", "com.example.x.helper", "Downloads folder", "com.example.x.net", "com.example.x.daemon", `href="../../?q=ABCDE12345"`, `href="https://example.com/X-1.2.3.dmg"`, "example.com</a>"]) {
    assert.ok(html.includes(s), s);
  }
});

test("privacy read from the code shows with its level and where it was found, and says when the code was not read yet", () => {
  const d = data();
  const html = appPage(d.recipes[0], d);
  for (const s of ["Screen Recording", "asks for it", "Contents/Frameworks/index.node: CGRequestScreenCaptureAccess"]) assert.ok(html.includes(s), s);
  const old = data({ mdm: new Map([["x-app", { ...mdm, detected_privacy: undefined }]]) });
  assert.match(appPage(old.recipes[0], old), /code was not read for them yet/);
  const none = data({ mdm: new Map([["x-app", { ...mdm, detected_privacy: [] }]]) });
  assert.match(appPage(none.recipes[0], none), /No sign in its code of Screen Recording/);
  const evil = data({ mdm: new Map([["x-app", { ...mdm, detected_privacy: [{ service: "ScreenCapture", level: "used", evidence: ["<img src=x>: SCStream"] }] }]]) });
  assert.ok(!appPage(evil.recipes[0], evil).includes("<img src=x>"));
});

test("an app without a version, MDM facts or status still has a page", () => {
  const d = data();
  const html = appPage(d.recipes[1], d);
  assert.match(html, /not read yet/);
  assert.match(html, /Not analysed yet/);
});

test("a deprecated app says why and links its successor", () => {
  const d = data({
    status: new Map([["b-app", { deprecated: { since: "2026-12-17T00:00:00Z", reason: "maintainer", removed_after: "2027-03-17T00:00:00Z", successor: "x-app" } }]]),
    deprecations: new Map([["b-app", { id: "b-app", reason: "Replaced by X App.", successor: "x-app", deprecated_by: "someone", deprecated_on: "2026-12-17" }]]),
  });
  const html = appPage(d.recipes[1], d);
  assert.match(html, /Deprecated since 17 Dec 2026\./);
  assert.match(html, /Replaced by X App\./);
  assert.match(html, /href="\.\.\/x-app\/">X App<\/a>/);
  assert.match(homePage(d), /data-f="deprecated"/);
});

test("writeSite writes the list, a page per app and the static files", () => {
  const out = mkdtempSync(join(tmpdir(), "oar-site-"));
  assert.equal(writeSite(data(), out, ROOT), 2);
  for (const f of ["index.html", "apps/x-app/index.html", "apps/b-app/index.html", "site.css", "catalog.js", "app.js"]) assert.ok(existsSync(join(out, f)), f);
  assert.match(readFileSync(join(out, "apps", "x-app", "index.html"), "utf8"), /<link rel="stylesheet" href="\.\.\/\.\.\/site\.css">/);
});

test("an app with a history lists its versions and MDM changes, newest first", () => {
  const d = data({
    history: new Map([["x-app", {
      schema: "oar.history.v1", id: "x-app", name: "X App", state: { version: "1.2.3" },
      entries: [
        { kind: "mdm", at: "2026-12-16T08:00:00Z", version: "1.2.3", added: [{ type: "privacy", value: "Camera" }], removed: [{ type: "system_extension", value: "com.example.x.net (network)" }] },
        { kind: "version", at: "2026-12-15T10:31:00Z", version: "1.2.3", previous: "1.2.2", signed_at: "2026-12-14T09:00:00Z" },
        { kind: "version", at: "2026-12-01T10:00:00Z", version: "1.2.2" },
      ],
    }]]),
  });
  const html = appPage(d.recipes[0], d);
  assert.ok(html.indexOf("MDM facts changed in version") < html.indexOf(`data-v="1.2.3"`));
  assert.ok(html.indexOf(`data-v="1.2.3"`) < html.indexOf(`data-v="1.2.2"`));
  assert.match(html, /\+<\/span> <code>Privacy: Camera<\/code>/);
  assert.match(html, /−<\/span> <code>System extension: com\.example\.x\.net \(network\)<\/code>/);
  assert.match(html, /href="\.\.\/\.\.\/history\/x-app\.json"/);
});

test("the release date is the developer's signature, else the file's date on the vendor's server", () => {
  assert.deepEqual(released({ app_signed_at: "2026-12-14T09:00:00Z", last_modified: "2026-12-15T00:00:00Z" }), { at: "2026-12-14T09:00:00Z", from: "signature" });
  assert.deepEqual(released({ last_modified: "2026-12-15T00:00:00Z" }), { at: "2026-12-15T00:00:00Z", from: "server" });
  assert.equal(released({}), undefined);
  const d = data({ versions: new Map([["x-app", { version: "6.5.2", last_modified: "2026-11-20T10:00:00Z" }]]) });
  assert.match(homePage(d), /<span class="mono">6\.5\.2<\/span><span title="Released: date of the file on the vendor&#39;s server"><time datetime="2026-11-20T10:00:00Z">20 Nov 2026<\/time>/);
  assert.match(appPage(d.recipes[0], d), /released <time datetime="2026-11-20T10:00:00Z">20 Nov 2026<\/time>/);
});

test("labels only the uninstall recipe names are listed apart and do not count as running in the background", () => {
  const only = { ...mdm, background_items: [{ kind: "unknown", label: "com.example.x.old", found_in: "recipe" }] };
  const d = data({ mdm: new Map([["x-app", only]]) });
  assert.doesNotMatch(homePage(d), /data-f="[^"]*\bbg\b/);
  const html = appPage(d.recipes[0], d);
  assert.match(html, /Nothing found in the app, its package or after installing it\./);
  assert.match(html, /<details class="named"><summary>1 more label the uninstall recipe removes<\/summary>/);
  const both = { ...mdm, background_items: [...mdm.background_items!, { kind: "unknown", label: "com.example.x.late", found_in: "template" }, ...only.background_items] };
  const d2 = data({ mdm: new Map([["x-app", both]]) });
  const page = appPage(d2.recipes[0], d2);
  assert.match(page, /<span class="bk">daemon<\/span><code>com\.example\.x\.daemon<\/code><span class="found">on a Mac after installing<\/span>/);
  assert.match(page, /<span class="bk">launchd job<\/span><code>com\.example\.x\.late<\/code><span class="found">written by the app when it runs<\/span>/);
  assert.match(homePage(d2), /data-f="sysext bg"/);
});

test("an app's configuration profile can be downloaded, and each version is placed with the change that made it", () => {
  const pv = (version: number, date: string, causes: ("app" | "schema" | "generator")[], app_version: string, added: string[], removed: string[] = []) => ({
    version, date, file: `X-App_Permissions_v${version}.mobileconfig`, declaration: version === 2 ? null : `X-App_Permissions_v${version}.app-settings.json`,
    hash: "0".repeat(64), schema: "27.3", app_version, causes, added, removed, facts_sha256: "1".repeat(64), schema_commit: "abc", grants: added,
  });
  const profiles = { schema: "oar.profiles.v1" as const, id: "x-app", name: "X App", current: 3, versions: [
    pv(3, "2026-12-16", ["app"], "1.2.3", ["pppc.Camera Allow"], ["system-extensions com.example.x.net"]),
    pv(2, "2026-12-10", ["schema"], "1.2.2", ["notifications.settings com.example.x"]),
    pv(1, "2026-12-02", ["app", "schema"], "1.2.2", ["pppc.Accessibility Allow"]),
  ] };
  const d = data({
    profiles: new Map([["x-app", profiles]]),
    history: new Map([["x-app", {
      schema: "oar.history.v1", id: "x-app", name: "X App", state: { version: "1.2.3" },
      entries: [
        { kind: "mdm", at: "2026-12-16T08:00:00Z", version: "1.2.3", added: [{ type: "privacy", value: "Camera" }], removed: [] },
        { kind: "version", at: "2026-12-15T10:31:00Z", version: "1.2.3", previous: "1.2.2" },
        { kind: "version", at: "2026-12-01T10:00:00Z", version: "1.2.2" },
      ],
    }]]),
  });
  const html = appPage(d.recipes[0], d);
  // The current version in the MDM facts card, the older ones below it.
  const card = html.slice(html.indexOf(`<h3 id="profile">`));
  assert.match(card, /<strong>v3<\/strong>/);
  assert.match(card, /href="\.\.\/\.\.\/profiles\/x-app\/X-App_Permissions_v3\.mobileconfig" download="X-App_Permissions_v3\.mobileconfig"/);
  assert.match(card, /href="\.\.\/\.\.\/profiles\/x-app\/X-App_Permissions_v3\.app-settings\.json"/);
  assert.match(card, /2 older versions/);
  // What each version was made from: the app version of its facts and the macOS release of Apple's schemas.
  assert.match(card, /<dt>App version<\/dt><dd><code>1\.2\.3<\/code>/);
  assert.match(card, /<dt>macOS<\/dt><dd>27\.3 /);
  assert.match(card, /v2, 10 Dec 2026<\/span> <span class="based">app <code>1\.2\.2<\/code> · macOS 27\.3<\/span>/);
  // The facts on the page are from version 1.0, read before v3 was made: no "still holds for".
  assert.ok(!card.includes("Still holds for"));
  assert.match(card, /href="\.\.\/\.\.\/profiles\/x-app\/index\.json"/);
  // v3 came with the MDM change of 16 Dec; v2 (Apple's schemas) and v1 (the first) have lines of their own, by date.
  const table = html.slice(html.indexOf(`<table class="history">`), html.indexOf("</table>"));
  const mdmRow = table.slice(table.indexOf(`<tr class="hm">`), table.indexOf("</tr>", table.indexOf(`<tr class="hm">`)));
  assert.match(mdmRow, /Configuration profile <strong>v3<\/strong>.*Permissions_v3\.mobileconfig/);
  assert.ok(table.indexOf(`data-v="1.2.3"`) < table.indexOf("<strong>v2</strong>"));
  assert.match(table, /<strong>v2<\/strong>: Apple&#39;s schemas changed \(macOS 27\.3\)/);
  assert.ok(!/X-App_Permissions_v2\.app-settings\.json/.test(html));
  assert.ok(table.indexOf("<strong>v2</strong>") < table.indexOf("First configuration profile"));
  assert.ok(table.indexOf("First configuration profile") < table.indexOf(`data-v="1.2.2"`));
  assert.match(mdmRow, /<span class="based">app <code>1\.2\.3<\/code> · macOS 27\.3<\/span>/);
  // Facts read later from a newer version that gave the same profile: the current version still holds for it.
  const later = data({ profiles: d.profiles, mdm: new Map([["x-app", { ...mdm, analysed: { version: "1.2.4", at: "2026-12-18T08:00:00Z", method: "install" } }]]) });
  assert.match(appPage(later.recipes[0], later), /<dt>Still holds for<\/dt><dd><code>1\.2\.4<\/code>/);
  // Without profiles, nothing about them.
  const none = data();
  assert.ok(!appPage(none.recipes[0], none).includes("Configuration profile"));
});
