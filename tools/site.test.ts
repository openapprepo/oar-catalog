// The catalog site: a list of every app and a page per app, made from the built files. Text from the data is escaped,
// only https links become links, and pages work when versions.json or status.json are missing.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { appPage, PROFILE_AUDIENCE, PROFILE_WARNING, profileCheck, day, readWith, esc, haystack, homePage, httpsLink, released, writeSite, type MdmInfo, type SiteData } from "./site.ts";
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

test("what the app can ask for is said in plain words first, with the precise findings folded below", () => {
  const d = data();
  const html = appPage(d.recipes[0], d);
  const asks = html.slice(html.indexOf(`<ul class="asks">`), html.indexOf(`<details class="more precise">`));
  assert.match(asks, /<strong>May ask you for access to<\/strong> [^<]*Screen Recording/);
  assert.match(asks, /in the background<\/strong>/);
  assert.ok(html.indexOf(`<details class="more precise">`) < html.indexOf("<h3>Privacy the app may ask for</h3>"));
  const quiet = data({ mdm: new Map([["x-app", { ...mdm, declared_privacy: [], detected_privacy: [{ service: "ScreenCapture", level: "possible", evidence: ["x"] }], background_items: [], system_extensions: [], notifications: false }]]) });
  const q = appPage(quiet.recipes[0], quiet);
  assert.match(q, /<strong>Could ask you for access to<\/strong> Screen Recording, but only some parts of it use that\./);
  assert.match(q, /<strong>Runs nothing in the background<\/strong>/);
  assert.match(q, /<strong>Sends no notifications<\/strong>/);
  assert.ok(!q.includes("Adds a system extension"));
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

test("an app's configuration profile can be downloaded from its MDM facts, with what each version was made from", () => {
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
      entries: [{ kind: "mdm", at: "2026-12-16T08:00:00Z", version: "1.2.3", added: [{ type: "privacy", value: "Camera" }], removed: [] }],
    }]]),
  });
  const html = appPage(d.recipes[0], d);
  const card = html.slice(html.indexOf(`<h3 id="profile">`));
  // Named as MDM profiles, under the last heading of the page, which says who it is for: every width shows this order.
  assert.ok(card.startsWith(`<h3 id="profile">MDM configuration profiles</h3>`));
  assert.ok(html.includes(`<h2 id="mdm-h">For MDM administrators</h2>\n${PROFILE_AUDIENCE}`));
  assert.equal(html.lastIndexOf("<h2"), html.indexOf(`<h2 id="mdm-h">`));
  assert.ok(html.indexOf(`<h2 id="mdm-h">`) < html.indexOf(`<h3 id="ids">Identifiers`) && html.indexOf("<h2>Uninstall") < html.indexOf(`<h2 id="mdm-h">`));
  assert.match(card, /<strong>v3<\/strong>/);
  assert.match(card, /href="\.\.\/\.\.\/profiles\/x-app\/X-App_Permissions_v3\.mobileconfig" download="X-App_Permissions_v3\.mobileconfig"/);
  assert.match(card, /href="\.\.\/\.\.\/profiles\/x-app\/X-App_Permissions_v3\.app-settings\.json"/);
  assert.match(card, /Version 3, made 16 Dec 2026 from app version <code>1\.2\.3<\/code> for macOS 27\.3\./);
  assert.match(card, /Why: the app&#39;s MDM facts changed \(2 changes\)/);
  assert.match(card, /Versions of these profiles \(3\)/);
  assert.match(card, /<strong>v2<\/strong> <span class="note">10 Dec 2026 · app <code>1\.2\.2<\/code> · macOS 27\.3<\/span>/);
  assert.match(card, /Why: Apple&#39;s schemas changed/);
  assert.ok(!html.includes("X-App_Permissions_v2.app-settings.json"));
  assert.match(card, /First version \(1 grant\)/);
  assert.match(card, /href="\.\.\/\.\.\/profiles\/x-app\/index\.json"/);
  // Only in the card: the history stays as it was.
  const table = html.slice(html.indexOf(`<table class="history">`), html.indexOf("</table>"));
  assert.ok(!table.includes("Permissions_v"));
  // Without a check state nothing is said about later versions.
  assert.ok(!card.includes("the latest version"));
  const none = data();
  assert.ok(!appPage(none.recipes[0], none).includes("MDM configuration profiles"));
});

test("a profile split in parts links each part, and every profile card warns to review before deploying", () => {
  const v = {
    version: 4, date: "2026-12-21", file: "X-App_Permissions_v4.mobileconfig", privacy_file: "X-App_Privacy-REVIEW_v4.mobileconfig", notifications_file: null, declaration: "X-App_Privacy-REVIEW_v4.app-settings.json",
    hash: "0".repeat(64), schema: "27.3", app_version: "1.2.3", causes: ["generator" as const], added: [], removed: [], facts_sha256: "1".repeat(64), schema_commit: "abc", grants: ["pppc.ScreenCapture AllowStandardUserToSetSystemService", "pppc.BluetoothAlways Allow", "app-settings.privacy.Camera Allow", "login-items.rules Label com.example.x.daemon (ABCDE12345)", "login-items.rules Label com.example.x.<b> (ABCDE12345)"],
  };
  const d = data({ profiles: new Map([["x-app", { schema: "oar.profiles.v1" as const, id: "x-app", name: "X App", current: 4, versions: [v] }]]) });
  const card = appPage(d.recipes[0], d);
  const block = card.slice(card.indexOf(`<h3 id="profile">`));
  assert.ok(block.includes(PROFILE_WARNING));
  assert.match(block, /Review before you deploy\./);
  const row = (name: string) => block.match(new RegExp(`<li class="part"><div class="what"><h4>${name}[ <].*?</a></li>`, "s"))?.[0] ?? "";
  assert.match(row("Permissions"), /Allows 2 background items\. Lets a standard user turn on Screen Recording\. Gives no access to data by itself\./);
  assert.match(row("Permissions"), /<strong>Screen Recording<\/strong> <span class="note">the app asks for it: <code>Contents\/Frameworks\/index\.node/);
  assert.ok(row("Permissions").includes("<code>com.example.x.daemon</code>") && row("Permissions").includes("com.example.x.&lt;b&gt;"));
  assert.match(row("Permissions"), /download="X-App_Permissions_v4\.mobileconfig"/);
  assert.ok(!row("Permissions").includes("Review first"));
  assert.match(row("Privacy"), /Review first.*Turns on Bluetooth, without asking the user\..*download="X-App_Privacy-REVIEW_v4\.mobileconfig"/s);
  assert.match(row("Privacy declaration"), /Review first.*Sets Camera for supervised Macs.*not both\. The declaration does not set Bluetooth\..*download="X-App_Privacy-REVIEW_v4\.app-settings\.json"/s);
  assert.equal(row("Notifications"), "");
  // A file that is missing keeps its place and says why, so every app shows the same four.
  assert.equal(block.match(/<li class="part/g)?.length, 4);
  assert.match(block, /<li class="part none"><div class="what"><h3>Notifications<\/h3><p>The analysis found no sign[^<]*<\/p><\/div><span class="get">No file<\/span>/);
  const noPrivacy = data({ profiles: new Map([["x-app", { schema: "oar.profiles.v1" as const, id: "x-app", name: "X App", current: 4, versions: [{ ...v, privacy_file: null }] }]]) });
  assert.match(appPage(noPrivacy.recipes[0], noPrivacy), /<h3>Privacy<\/h3><p>The analysis found nothing a profile can turn on\. Camera: Apple leaves that to the user\.<\/p>/);
});

test("the profile card says whether the current profile holds for the latest version, from the MDM check state", () => {
  const cur = { version: 3, date: "2026-12-16", file: "X_Permissions_v3.mobileconfig", declaration: null, hash: "0".repeat(64), schema: "27.3", app_version: "1.2.3", causes: ["app" as const], added: [], removed: [], facts_sha256: "1".repeat(64), schema_commit: "abc", grants: [] };
  const m = { ...mdm, analysed: { version: "1.2.3", at: "2026-12-16T07:00:00Z", method: "install", source_sha256: "a".repeat(64) } };
  const c = (o: object) => ({ version: "1.2.4", sha256: "b".repeat(64), at: "2026-12-18T09:00:00Z", result: "analysed" as const, ...o });
  // No check state: nothing.
  assert.equal(profileCheck(cur, m, undefined, "1.2.4"), "");
  // Never checked since the state began, and the latest is newer than the profile's facts.
  assert.match(profileCheck(cur, m, null, "1.2.4"), /class="pstate wait".*Not checked yet against the latest version, <code>1\.2\.4<\/code>/);
  assert.match(profileCheck(cur, m, null, "1.2.3"), /class="pstate ok".*Made from the latest version, <code>1\.2\.3<\/code>/);
  // A newer version came after the last check.
  assert.match(profileCheck(cur, m, c({ facts: "same" }), "1.2.5"), /class="pstate wait".*latest version, <code>1\.2\.5<\/code>.*Last checked: 1\.2\.4/);
  // The latest was checked: the same facts, changed facts not yet in mdm/, failed, or a state from before `facts`.
  assert.match(profileCheck(cur, m, c({ facts: "same" }), "1.2.4"), /class="pstate ok".*Applies to the latest version, <code>1\.2\.4<\/code>.*Checked <time datetime="2026-12-18T09:00:00Z">18 Dec 2026<\/time>/);
  assert.match(profileCheck(cur, m, c({ facts: "new" }), "1.2.4"), /class="pstate wait".*<code>1\.2\.4<\/code>, and waits for review.*This profile is from <code>1\.2\.3<\/code>/);
  assert.match(profileCheck(cur, { ...m, analysed: { ...m.analysed, version: "1.2.4", source_sha256: "b".repeat(64) } }, c({ facts: "new" }), "1.2.4"), /class="pstate ok"/);
  assert.match(profileCheck(cur, m, c({ result: "failed" }), "1.2.4"), /class="pstate bad".*failed .*This profile is from <code>1\.2\.3<\/code>/);
  assert.match(profileCheck(cur, m, c({}), "1.2.4"), /class="pstate wait".*was checked <time[^>]*>18 Dec 2026<\/time>/);
});

test("an app whose current profiles grant nothing offers no download and no warning, and still lists the older versions", () => {
  const v = { version: 2, date: "2026-12-21", file: null, privacy_file: null, notifications_file: null, declaration: null, hash: "0".repeat(64), schema: "27.3", app_version: "1.2.3", causes: ["app" as const], added: [], removed: ["pppc.Accessibility Allow"], facts_sha256: "1".repeat(64), schema_commit: "abc", grants: [] };
  const old = { ...v, version: 1, file: "X-App_Permissions_v1.mobileconfig", removed: [], added: ["pppc.Accessibility Allow"], grants: ["pppc.Accessibility Allow"] };
  const d = data({ profiles: new Map([["x-app", { schema: "oar.profiles.v1" as const, id: "x-app", name: "X App", current: 2, versions: [v, old] }]]) });
  const html = appPage(d.recipes[0], d);
  assert.ok(!html.includes(PROFILE_WARNING) && !html.includes("How to use these profiles"));
  assert.equal(html.match(/<li class="part none">/g)?.length, 4);
  // An analysed app that never had a profile shows the same four places; one that was not analysed shows none.
  const never = data({ profiles: new Map() });
  assert.equal(appPage(never.recipes[0], never).match(/<li class="part none">/g)?.length, 4);
  assert.ok(appPage(never.recipes[0], never).includes(PROFILE_AUDIENCE));
  assert.ok(!appPage(never.recipes[1], never).includes("MDM configuration profiles"));
  assert.match(html, /download="X-App_Permissions_v1\.mobileconfig"/);
});

test("an app's page says where and with which detection its facts were read, and a re-read of their privacy", () => {
  const base = { version: "1.0", at: "2026-12-01T10:00:00Z", method: "install" };
  // Facts written before the platform and detection were recorded: macOS, detection 1.
  assert.equal(readWith(base), "Read on macOS with detection 1.");
  assert.equal(readWith({ ...base, detector: 4, platform: "macos" }), "Read on macOS with detection 4.");
  const re = readWith({ ...base, detector: 4, platform: "macos", privacy_reread: { at: "2026-12-21T10:00:00Z", detector: 5, platform: "linux" } });
  assert.match(re, /^Read on macOS with detection 4\. Its privacy was read again on Linux with detection 5, from the same file, <time datetime="2026-12-21T10:00:00Z">/);
  assert.equal(readWith({ ...base, platform: "<b>" }), "Read on &lt;b&gt; with detection 1.");
});

test("an update manager is marked in the list and on its page, any other app is not", () => {
  const d = data({ recipes: [recipe({ info: { role: "update-manager" } }), recipe({ id: "b-app", name: "B App", bundle_id: "com.example.b" })] });
  const home = homePage(d);
  assert.equal(home.match(/<span class="badge">Update manager<\/span>/g)?.length, 1);
  assert.match(home, /data-f="[^"]*\bmanager\b/);
  assert.match(home, /data-flag="manager"/);
  assert.match(appPage(d.recipes[0], d), /An update manager: it installs and updates other software itself\./);
  assert.doesNotMatch(appPage(d.recipes[1], d), /[Uu]pdate manager/);
});
