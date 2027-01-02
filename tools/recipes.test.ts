// Every recipe in recipes/ fits the recipe format and has both icons; the format refuses what does not fit; the
// importer reads labels as text and drafts recipes that a person still has to finish.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { checkIcon } from "./icon-check.ts";
import { caskBundleIds, caskMismatch, draftRecipe, readLabels, recipeId } from "./import-local.ts";
import { fixedLatest, vendorSource } from "./draft.ts";
import { installsPackage, onlyPackage, buildSplit, bundlePlace, bundleRelativePath, checkRecipe, toolBinary, toolHomeData, toolLink, toolReceipt, comparableVersion, githubRelease, notReaderComparable, readerComparable, leadingNumber, readerVersion, RecipeError, sameVersion, userDataPattern, versionInFileName, type Recipe } from "./recipe.ts";

const ROOT = resolve(import.meta.dirname, "..");

test("every recipe fits the format, is unique and has a 512 and a 128 icon", () => {
  const bundles = new Set<string>();
  for (const f of readdirSync(join(ROOT, "recipes")).filter((n) => n.endsWith(".yaml"))) {
    const r = checkRecipe(f, parse(readFileSync(join(ROOT, "recipes", f), "utf8")));
    assert.ok(!bundles.has(r.bundle_id), `${f}: duplicate bundle_id`);
    bundles.add(r.bundle_id);
    for (const size of [512, 128] as const) checkIcon(readFileSync(join(ROOT, "icons", `${r.id}-${size}.avif`)), size, `${r.id}-${size}.avif`);
  }
  assert.ok(bundles.size > 0);
});

const good = (): Recipe => ({
  id: "x-app",
  name: "X",
  vendor: "X Inc.",
  bundle_id: "com.x.app",
  team_id: "ABCDE12345",
  homepage: "https://x.example/",
  description: "An app for testing recipes.",
  category: "utilities",
  install: { format: "dmg", app: "X.app", download: "https://x.example/x.dmg", version_from: { type: "extract" }, blocking: ["com.x.app"], self_updates: true },
  uninstall: { quit: ["com.x.app"], remove: ["/Applications/X.app"], remove_user_data: ["~/Library/Application Support/X"] },
  aliases: [],
  sources: { installomator: "xapp", homebrew: "x-app" },
});

test("the format accepts a complete recipe and every version_from type", () => {
  assert.equal(checkRecipe("x-app.yaml", good()).id, "x-app");
  const feed = (vf: Recipe["install"]["version_from"]) => {
    const r = structuredClone(good());
    delete r.install.download;
    r.install.version_from = vf;
    return r;
  };
  assert.ok(checkRecipe("x-app.yaml", feed({ type: "github", repo: "x/x", asset: "X-*.dmg" })));
  assert.ok(checkRecipe("x-app.yaml", feed({ type: "github", repo: "x/x", asset: "X.dmg" })), "a fixed name");
  // The file of a GitHub release is named, never matched: one "*" for the version at most, no other wildcard, no path.
  for (const asset of [undefined, "", "X-*-*.dmg", "X-?.dmg", "../X.dmg", "x/X.dmg", "X-{version}.dmg", "..", "X".repeat(101)]) {
    assert.throws(() => checkRecipe("x-app.yaml", feed({ type: "github", repo: "x/x", ...(asset === undefined ? {} : { asset }) })), /install\.version_from\.asset/, String(asset));
  }
  assert.ok(checkRecipe("x-app.yaml", feed({ type: "sparkle", feed: "https://x.example/appcast.xml" })));
  assert.ok(checkRecipe("x-app.yaml", feed({ type: "sparkle", feed: "https://x.example/appcast.xml", item: "first" })));
  for (const item of ["highest_build", "newest", "latest", "", 1]) {
    assert.throws(() => checkRecipe("x-app.yaml", feed({ type: "sparkle", feed: "https://x.example/appcast.xml", item } as never)), /install\.version_from\.item/, String(item));
  }
  for (const enclosure of ["*/TeamViewerHost.pkg", "https://dl.example/*/X.pkg"]) {
    assert.ok(checkRecipe("x-app.yaml", feed({ type: "sparkle", feed: "https://x.example/appcast.xml", enclosure })), enclosure);
  }
  assert.ok(checkRecipe("x-app.yaml", feed({ type: "sparkle", feed: "https://x.example/appcast.xml", enclosure_attribute: { "teamviewer:module": "host" } })));
  assert.ok(checkRecipe("x-app.yaml", feed({ type: "sparkle", feed: "https://x.example/appcast.xml", item: "first", channel: "release" })));
  for (const channel of ["", "my beta", "a/b", "x".repeat(61), 1, ["release"], null]) {
    assert.throws(() => checkRecipe("x-app.yaml", feed({ type: "sparkle", feed: "https://x.example/appcast.xml", channel } as never)), /install\.version_from\.channel/, JSON.stringify(channel));
  }
  for (const enclosure_attribute of [{}, [], "host", { module: "host" }, { "sparkle:version": "1" }, { "teamviewer:module": "" }, { "teamviewer:module": " host" }, { "teamviewer:module": 1 }, { "a:a": "1", "a:b": "1", "a:c": "1", "a:d": "1", "a:e": "1" }]) {
    assert.throws(() => checkRecipe("x-app.yaml", feed({ type: "sparkle", feed: "https://x.example/appcast.xml", enclosure_attribute } as never)), /install\.version_from\.enclosure_attribute/, JSON.stringify(enclosure_attribute));
  }
  for (const enclosure of ["", "*", "**", "TeamViewer.pkg", "http://x.example/*", "*/a b.pkg", "*" + "x".repeat(300), 1]) {
    assert.throws(() => checkRecipe("x-app.yaml", feed({ type: "sparkle", feed: "https://x.example/appcast.xml", enclosure } as never)), /install\.version_from\.enclosure/, String(enclosure));
  }
  // The schema says the same about enclosure as the check, at the edges too.
  const schemaText = readFileSync(resolve("schemas/oar.recipes.v1.schema.json"), "utf8");
  const enclosureSchema = JSON.parse(schemaText.slice(schemaText.indexOf('{', schemaText.indexOf('"enclosure":')), schemaText.indexOf("}", schemaText.indexOf('"enclosure":')) + 1));
  const bySchema = (x: string) => x.length <= enclosureSchema.maxLength && new RegExp(enclosureSchema.pattern, "u").test(x);
  for (const enclosure of ["*", "**", "*/a.zip", "https://x/*.zip", "*" + "a".repeat(292), "*" + "a".repeat(299), "*" + "a".repeat(300), "https://" + "a".repeat(292), "https://" + "a".repeat(293), "http://x", "*/a b"]) {
    let byCheck = true;
    try { checkRecipe("x-app.yaml", feed({ type: "sparkle", feed: "https://x.example/appcast.xml", enclosure })); } catch { byCheck = false; }
    assert.equal(bySchema(enclosure), byCheck, `${enclosure.slice(0, 20)}… (${enclosure.length})`);
  }
  assert.ok(checkRecipe("x-app.yaml", feed({ type: "json", url: "https://x.example/latest.json", version: "version", download: "sources[0].url" })));
  // The types that keep the fixed "latest" URL: the source only gives the version.
  const fixed = (vf: Recipe["install"]["version_from"]) => ({ ...good(), install: { ...good().install, version_from: vf } });
  assert.ok(checkRecipe("x-app.yaml", fixed({ type: "json", url: "https://x.example/latest.json", version: "releases[0].version" })));
  // A field name may hold "-" after its first character (Autodesk's full.json names build-version); nothing else is new.
  assert.ok(checkRecipe("x-app.yaml", fixed({ type: "json", url: "https://x.example/full.json", version: "build-version" })));
  assert.ok(checkRecipe("x-app.yaml", fixed({ type: "json", url: "https://x.example/full.json", version: "build-info[0].app-version" })));
  for (const bad of ["-version", "build-version.", "a.-b", "a[0]-b", "a b", "a..b", "a[x]"]) {
    assert.throws(() => checkRecipe("x-app.yaml", fixed({ type: "json", url: "https://x.example/j", version: bad })), /version_from/, bad);
  }
  assert.ok(checkRecipe("x-app.yaml", fixed({ type: "redirect" })));
  assert.ok(checkRecipe("x-app.yaml", fixed({ type: "extract" })));
  assert.ok(checkRecipe("x-app.yaml", fixed({ type: "sparkle", feed: "https://x.example/appcast.xml" })));
  assert.ok(checkRecipe("x-app.yaml", fixed({ type: "sparkle", feed: "https://x.example/appcast.xml", version: "version" })));
});

test("install.download is required or refused, depending on version_from", () => {
  const refuse = (vf: unknown, download: boolean, why: RegExp) => {
    const r = structuredClone(good()) as Record<string, any>;
    r.install.version_from = vf;
    if (!download) delete r.install.download;
    assert.throws(() => checkRecipe("x-app.yaml", r), (e: unknown) => e instanceof RecipeError && why.test((e as Error).message), JSON.stringify(vf));
  };
  // The bare word was a way to find the version once; it is gone, with or without a link.
  refuse("download", false, /version_from.*no longer/);
  refuse("download", true, /version_from.*no longer/);
  refuse({ type: "download" }, true, /version_from\.type/);
  refuse({ type: "redirect" }, false, /install\.download.*always serves the latest/);
  refuse({ type: "extract" }, false, /install\.download.*always serves the latest/);
  refuse({ type: "json", url: "https://x.example/j", version: "version" }, false, /install\.download.*always serves the latest/);
  refuse({ type: "json", url: "https://x.example/j", version: "version", download: "url" }, true, /install\.download.*the feed gives the URL/);
  // sparkle:version (usually a build number) is also allowed next to the appcast's own download (rule S); see below.
  refuse({ type: "sparkle", feed: "https://x.example/appcast.xml", version: "build" }, true, /version_from\.version/);
  // No pattern, URL or anything else in a redirect or catalog source: how the version is read is fixed code.
  refuse({ type: "redirect", pattern: "[0-9.]+" }, true, /version_from\.pattern.*unknown field/);
  refuse({ type: "redirect", url: "https://x.example/latest" }, true, /version_from\.url.*unknown field/);
  refuse({ type: "extract", version: "1.0" }, true, /version_from\.version.*unknown field/);
  refuse({ type: "json", url: "https://x.example/j", version: "version", header: "x" }, true, /version_from\.header.*unknown field/);
  refuse({ type: "json", url: "https://x.example/j" }, true, /version_from/);
  refuse({ type: "versions" }, true, /version_from\.type/);
});

test("the version in the file name a download redirects to", () => {
  assert.equal(versionInFileName("https://update-software.sonos.com/software/vHbjDs9q4X/Sonos_90.0-82050.dmg"), "90.0-82050");
  assert.equal(versionInFileName("https://x.example/dl/App-2.8.0.zip"), "2.8.0");
  assert.equal(versionInFileName("https://x.example/dl/App_12_3_1.pkg?token=9.9.9#7.7.7"), "12_3_1");
  assert.equal(versionInFileName("https://x.example/dl/App%201.2.dmg"), "1.2");
  // Only the last path component counts, and one number alone is not a version.
  assert.equal(versionInFileName("https://x.example/v2.8.0/App.dmg"), null);
  assert.equal(versionInFileName("https://x.example/dl/App2.dmg"), null);
  assert.equal(versionInFileName("https://x.example/dl/1.2.3/"), "1.2.3");
  assert.equal(versionInFileName("https://x.example/"), null);
  assert.equal(versionInFileName("not a url"), null);
  assert.equal(versionInFileName("https://x.example/dl/App-%E0%A4%A.dmg"), null);
});

test("versions are compared with '.', '_' and '-' as the same separator", () => {
  assert.ok(sameVersion("90.0-82050", "90.0.82050"));
  assert.ok(sameVersion("12_3_1", "12.3.1"));
  assert.ok(sameVersion("2026.12.0-298", "2026.12.0+298"));
  assert.ok(sameVersion("1.2.3", "1.2.3"));
  assert.ok(!sameVersion("1.2.3", "1.2.30"));
  assert.ok(!sameVersion("1.2", "1.2.0"));
});

test("only versions made of numbers can be compared, as a reader compares them", () => {
  for (const v of ["1", "1.2.3", "90.0-82050", "12_3_1", "0.4.30+2", "2026.11.1+204", "1.2.3.4.5.6.7.8.9.10.11.12", "123456789012"]) assert.ok(comparableVersion(v), v);
  for (const v of ["", "0.1.936-beta", "2026.11.261430-latest", "R 4.6.2 GUI 1.84 High Sierra build", "1.26b", "7.0.0b57", "2.0beta", "v2.1.7-beta", "Build 2136", "10.0.3 (build 6610)", "AI-262.10968.63.2623.17128235", "6.6.3-20260603142618+f60f2ff97e", "1234567890123", "1.2.3.4.5.6.7.8.9.10.11.12.13", "(1.2)", "1.2.3\n", "1.60.1 (92169)", "10.0.3 (6610)", "1..2", "1.2.", ".1.2", "1.2 3", "1.2+", "1.2-_3"]) assert.ok(!comparableVersion(v), v);
});

test("version_number: leading reads only the number at the start, and gives nothing rather than a guess", () => {
  const cases: [string, string | null][] = [
    ["1.27.1b", "1.27.1"],
    ["v2.1.0", "2.1.0"],
    ["V2.1.0", "2.1.0"],
    ["v2.1.7-beta", "2.1.7"],
    ["7.86.0_f6d0464u", "7.86.0"],
    ["7.86.0_6d0464u", "7.86.0"], // a hash that starts with a digit is not part of the number
    ["0.1.939-beta", "0.1.939"],
    ["2026.12.180832-latest", "2026.12.180832"],
    ["6.6.3-20260603142618+f60f2ff97e", "6.6.3"],
    ["6.7.0-demo", "6.7.0"],
    ["1.2.3.4b", "1.2.3.4"],
    ["1.2.3", "1.2.3"],
    ["1.2.3-4", "1.2.3"],
    ["126.12.19", "126.12.19"],
    ["1.2.3.4.5.6.7.8.9.10.11.12", "1.2.3.4.5.6.7.8.9.10.11.12"],
    ["", null],
    ["beta", null],
    ["vv1.2", null],
    ["Build 2136", null],
    ["AI-262.10968.63", null],
    ["1.2.", null], // a dot after the number: not a number, not a tag
    ["1..2", null],
    // A build in brackets or a word after a space (Airy, CloudMounter, CursorSense, Adobe DNG Converter, macOS InstantView).
    ["3.29.2(400)", "3.29.2"],
    ["4.19(2622)", "4.19"],
    ["2.5.2(2F3A)", "2.5.2"],
    ["19.1 (2837)", "19.1"],
    ["4.8 R0004", "4.8"],
    ["1.2 beta", "1.2"],
    ["1.2 3", null], // a second number after a space is never dropped
    ["1.2  (3)", null], // one space at most
    ["1.2  b", null],
    ["1.2 ", null],
    ["1.2 (3", null],
    ["1.2 3)", null],
    ["1.2()", null],
    ["1.2(3 4)", null],
    ["1.2 (3) x", null],
    ["1.2(3)(4)", null],
    ["1.2b (3)", null],
    ["1.2 beta 2", null],
    ["1.2\t(3)", null],
    ["1.2\u00a0(3)", null],
    ["1.2 (3)\n", null],
    ["1.2/3", null],
    ["1.2b\n", null],
    ["1.2.3.4.5.6.7.8.9.10.11.12.13", null],
    ["1234567890123", null],
    [`1.2-${"x".repeat(60)}`, null],
    ["\u0661.2", null], // digits are ASCII digits only
  ];
  for (const [v, want] of cases) {
    assert.equal(leadingNumber(v), want, JSON.stringify(v));
    if (want !== null) {
      assert.ok(comparableVersion(want), want);
      assert.equal(leadingNumber(want), want, `applied twice: ${want}`);
    }
  }
  assert.equal(readerVersion({}, "1.27.1b"), "1.27.1b");
  assert.equal(readerVersion({ version_number: "leading" }, "1.27.1b"), "1.27.1");
  assert.equal(readerVersion({ version_number: "leading" }, "Build 2136"), "Build 2136"); // left for the check to refuse
  const r = { ...structuredClone(good()), version_number: "leading" };
  assert.equal(checkRecipe("x-app.yaml", r).version_number, "leading");
  for (const v of ["trailing", "", true, "Leading"]) assert.throws(() => checkRecipe("x-app.yaml", { ...structuredClone(good()), version_number: v }), /version_number/);
});

test("the format refuses what does not fit", () => {
  const refuse = (change: (r: Record<string, any>) => void, field: RegExp) => {
    const r = structuredClone(good()) as Record<string, any>;
    change(r);
    assert.throws(() => checkRecipe("x-app.yaml", r), (e: unknown) => e instanceof RecipeError && field.test((e as Error).message));
  };
  assert.throws(() => checkRecipe("other.yaml", good()), /id/);
  refuse((r) => (r.team_id = "abcde12345"), /team_id/);
  refuse((r) => (r.category = "REVIEW"), /category/);
  refuse((r) => (r.description = "REVIEW"), /description/);
  refuse((r) => (r.homepage = "http://x.example/"), /homepage/);
  refuse((r) => (r.script = "curl | sh"), /script.*unknown field/);
  refuse((r) => (r.install.preinstall = "rm -rf /"), /install\.preinstall.*unknown field/);
  refuse((r) => (r.install.version_from = "REVIEW"), /version_from/);
  refuse((r) => (r.install.version_from = { type: "shell", command: "x" }), /version_from/);
  refuse((r) => {
    delete r.install.download;
    r.install.version_from = { type: "json", url: "https://x.example/j", version: "version", download: "x; rm" };
  }, /version_from/);
  refuse((r) => (r.install.version_from = { type: "github", repo: "x/x", asset: "X-*.dmg" }), /install\.download.*not with this version_from/);
  refuse((r) => (r.install.download = "http://x.example/x.dmg"), /install\.download/);
  refuse((r) => (r.install.app = "../../etc/x.app"), /install\.app/);
  refuse((r) => (r.install.pkg = "X.pkg"), /either app or pkg, not both/);
  refuse((r) => (r.install.installer = { app: "Install X.app", kind: "installbuilder" }), /install\.installer.*instead of app or pkg/);
  refuse((r) => {
    delete r.install.app;
    r.install.installer = { app: "Install X.app", kind: "shell" };
  }, /install\.installer\.kind/);
  refuse((r) => {
    delete r.install.app;
    r.install.installer = { app: "Install X.app", kind: "installbuilder", args: ["--evil"] };
  }, /install\.installer\.args.*unknown field/);
  refuse((r) => {
    delete r.install.app;
    r.install.installer = { app: "../Install X.app", kind: "installbuilder" };
  }, /install\.installer\.app/);
  refuse((r) => {
    delete r.install.app;
    r.install.installer = { app: "Install X.app", kind: "installbuilder" };
    r.uninstall.remove = ["/Library/Application Support/X"];
  }, /uninstall\.remove.*installer/);
  {
    const cc = structuredClone(good()) as Record<string, any>;
    delete cc.install.app;
    cc.install.installer = { app: "Install.app", kind: "adobe-creative-cloud" };
    cc.uninstall.remove = ["/Applications/Utilities/Adobe Creative Cloud/ACC/Creative Cloud.app"];
    assert.equal(checkRecipe("x-app.yaml", cc).install.installer?.kind, "adobe-creative-cloud");
  }
  // A kind with a fixed place: the recipe names exactly that place, and nothing deeper is open to other kinds.
  refuse((r) => {
    delete r.install.app;
    r.install.installer = { app: "Install.app", kind: "adobe-creative-cloud" };
    r.uninstall.remove = ["/Applications/Creative Cloud.app"];
  }, /uninstall\.remove.*always installs \/Applications\/Utilities\/Adobe Creative Cloud\/ACC\/Creative Cloud\.app/);
  refuse((r) => (r.install.format = "pkg"), /installed whole/);
  // A dmg takes one of app, pkg and installer; a zip at most one (without any, its only package is installed).
  for (const format of ["dmg", "zip"]) {
    refuse((r) => { r.install.format = format; r.install.pkg = "Install X.pkg"; }, new RegExp(`a ${format} takes either app or pkg, not both`));
    refuse((r) => { r.install.format = format; delete r.install.app; r.install.pkg = "../X.pkg"; }, /install\.pkg/);
  }
  refuse((r) => (r.uninstall.remove = ["/System/Library/x"]), /uninstall\.remove/);
  refuse((r) => (r.uninstall.remove = ["/Applications/X*.app"]), /uninstall\.remove/);
  refuse((r) => (r.uninstall.remove_user_data = ["~/Library/../../.ssh"]), /remove_user_data/);
  refuse((r) => (r.uninstall.remove_user_data = ["~/Documents"]), /remove_user_data/);
  refuse((r) => (r.uninstall.pkgutil = ["com.x.*"]), /pkgutil/);
  refuse((r) => (r.sources.installomator = "x; rm -rf /"), /sources\.installomator/);
  refuse((r) => (r.sources.installomator = "REVIEW"), /sources\.installomator \(REVIEW/);
  refuse((r) => (r.install.self_updates_when = "always"), /install\.self_updates_when/);
  refuse((r) => { r.install.self_updates = false; r.install.self_updates_when = "background"; }, /install\.self_updates_when.*only with self_updates/);
  refuse((r) => { delete r.install.self_updates; r.install.self_updates_when = "running"; }, /install\.self_updates_when.*only with self_updates/);
  refuse((r) => (r.install.app = "REVIEW"), /install\.app \(REVIEW/);
  refuse((r) => (r.uninstall.quit = ["com.x.app", "REVIEW"]), /uninstall\.quit\[1\] \(REVIEW/);
});

test("install.pkg names a package in a dmg or a zip, with a * where the version is", () => {
  for (const format of ["dmg", "zip"] as const) {
    for (const pkg of ["Install X.pkg", "App_*/App_*.pkg"]) {
      const r = structuredClone(good()) as Record<string, any>;
      r.install.format = format;
      delete r.install.app;
      r.install.pkg = pkg;
      assert.equal(checkRecipe("x-app.yaml", r).install.pkg, pkg);
    }
  }
});

test("a zip without app, pkg and installer installs the only package in it; a dmg needs one of them", () => {
  const r = structuredClone(good()) as Record<string, any>;
  delete r.install.app;
  r.install.format = "dmg";
  assert.throws(() => checkRecipe("x-app.yaml", r), /a dmg needs either app, pkg or installer/);
  r.install.format = "zip";
  assert.ok(checkRecipe("x-app.yaml", r));
  assert.ok(onlyPackage(r.install) && installsPackage(r.install));
  assert.throws(() => checkRecipe("x-app.yaml", { ...r, install: { ...r.install, app: "X.app", pkg: "X.pkg" } }), /not both/);
  assert.ok(!installsPackage({ format: "zip", app: "X.app" }) && !onlyPackage({ format: "zip", pkg: "X.pkg" }) && !onlyPackage({ format: "dmg" }));
});

test("a json path can choose from a list", () => {
  const json = (version: unknown, download?: unknown) => {
    const r = structuredClone(good()) as Record<string, any>;
    if (download !== undefined) delete r.install.download;
    r.install.version_from = { type: "json", url: "https://x.example/apps.json", version, ...(download === undefined ? {} : { download }) };
    return r;
  };
  const mac = "data.apps[app_id=38].items[platform=mac][is_test=false][max:version]";
  assert.ok(checkRecipe("x-app.yaml", json(`${mac}.version`, `${mac}.channels[channel=official].download_url`)));
  assert.ok(checkRecipe("x-app.yaml", json(`${mac}.version`)), "a version only");
  assert.ok(checkRecipe("x-app.yaml", json("version", "files[platform=mac].url")), "a filter alone may differ");
  assert.ok(checkRecipe("x-app.yaml", json("items[max:version].version")));
  for (const path of ["a[b=]", "a[=b]", "a[b= c]", "a[b=c ]", "a[b=*]", "a[b=c]d", "a[b=c][0]", "a[0][b=c]", "a[max:]", "a[max:b][max:c]", "a[max:b][c=d]", "a[max:b].c[max:d]", "a[min:b]", "a[b.c=d]", "[b=c]", "a[b=c][b=c][b=c][b=c][b=c]", `a[b=${"c".repeat(61)}]`, `a.${"b".repeat(299)}`, "a[b=c]\n"])
    assert.throws(() => checkRecipe("x-app.yaml", json(path)), /version and download are paths/, path);
  assert.ok(checkRecipe("x-app.yaml", json(`a[b=${"c".repeat(60)}]`)));
  // Version and download come from one element: the same text up to and including [max:...].
  for (const [v, d] of [[`${mac}.version`, "data.url"], ["version", "items[max:version].url"], ["items[p=mac][max:version].version", "items[p=win][max:version].url"], ["items[max:version].version", "items[max:build].url"]])
    assert.throws(() => checkRecipe("x-app.yaml", json(v, d)), /both come from one element/, `${v} ${d}`);
});

test("self_updates_when takes running or background next to self_updates", () => {
  for (const when of ["running", "background"] as const) {
    const r = structuredClone(good());
    r.install.self_updates_when = when;
    assert.equal(checkRecipe("x-app.yaml", r).install.self_updates_when, when);
  }
});

const fuse = (): Recipe => ({
  id: "x-app",
  name: "X FS",
  vendor: "X Inc.",
  bundle_id: "com.x.filesystems.fs.x",
  team_id: "ABCDE12345",
  homepage: "https://x.example/",
  description: "A file system for testing package recipes without an app.",
  category: "utilities",
  install: { format: "dmg", pkg: "Install X.pkg", bundle: "/Library/Filesystems/x.fs", version_from: { type: "github", repo: "x/x", asset: "x-*.dmg", tag_prefix: "x-" } },
  uninstall: {
    remove: ["/Library/Filesystems/x.fs", "/Library/Frameworks/X.framework", "/Library/PreferencePanes/X.prefPane"],
    launchd: ["com.x.daemon"],
    pkgutil: ["com.x.core", "com.x.prefpane"],
    vendor_script: "Contents/Resources/uninstall_x.app/Contents/Resources/Scripts/uninstall_x.sh",
  },
  sources: {},
});

test("install.bundle: a package without an app, one bundle in a fixed place", () => {
  assert.equal(checkRecipe("x-app.yaml", fuse()).install.bundle, "/Library/Filesystems/x.fs");
  const pkg = structuredClone(fuse());
  pkg.install = { format: "pkg", bundle: "/Library/Frameworks/X.framework", download: "https://x.example/x.pkg", version_from: { type: "extract" } };
  assert.ok(checkRecipe("x-app.yaml", pkg), "a flat package");
  const without = structuredClone(fuse());
  delete without.uninstall;
  assert.ok(checkRecipe("x-app.yaml", without), "uninstall stays optional");

  for (const ok of ["/Library/Filesystems/macfuse.fs", "/Library/Frameworks/macFUSE.framework", "/Library/PreferencePanes/macFUSE.prefPane", "/Library/Filesystems/a b.fs", "/Library/Java/JavaVirtualMachines/temurin-25.jdk", "/Library/Audio/Plug-Ins/HAL/BlackHole2ch.driver"]) assert.ok(bundlePlace(ok), ok);
  for (const no of [
    "/Applications/X.app",
    "/Library/Filesystems/.x.fs",
    "/Library/Filesystems/.fs",
    "/Library/Filesystems/x.framework",
    "/Library/Filesystems/sub/x.fs",
    "/Library/Filesystems/../Frameworks/x.fs",
    "/Library/Filesystems/x:y.fs",
    "/Library/Filesystems/x\ny.fs",
    "/Library/Extensions/x.kext",
    "/Library/Java/JavaVirtualMachines/x.jdk/Contents/Home",
    "/Library/Java/JavaVirtualMachines/x.driver",
    "/Library/Java/x.jdk",
    "/Library/Audio/Plug-Ins/HAL/x.jdk",
    "/Library/Audio/Plug-Ins/Components/x.component",
    "/Library/Audio/Plug-Ins/HAL/.x.driver",
    "/usr/local/lib/libfuse.dylib",
    "Library/Filesystems/x.fs",
    `/Library/Filesystems/${"x".repeat(98)}.fs`,
  ]) {
    assert.ok(!bundlePlace(no), no);
    const r = structuredClone(fuse());
    r.install.bundle = no;
    assert.throws(() => checkRecipe("x-app.yaml", r), RecipeError, no);
  }
  assert.ok(bundlePlace(`/Library/Filesystems/${"x".repeat(97)}.fs`), "100 characters with the extension");
});

test("install.bundle: only a package installs it, and never with an app or an installer", () => {
  const app = structuredClone(fuse());
  app.install = { format: "dmg", app: "X.app", bundle: "/Library/Filesystems/x.fs", download: "https://x.example/x.dmg", version_from: { type: "extract" } };
  assert.throws(() => checkRecipe("x-app.yaml", app), /install/);
  const zip = structuredClone(fuse());
  zip.install = { format: "zip", app: "X.app", bundle: "/Library/Filesystems/x.fs", download: "https://x.example/x.zip", version_from: { type: "extract" } };
  assert.throws(() => checkRecipe("x-app.yaml", zip), /install\.bundle/);
  const installer = structuredClone(fuse());
  installer.install = { format: "dmg", installer: { app: "Install.app", kind: "installbuilder" }, bundle: "/Library/Filesystems/x.fs", download: "https://x.example/x.dmg", version_from: { type: "extract" } };
  installer.uninstall = { remove: ["/Applications/X.app"] };
  assert.throws(() => checkRecipe("x-app.yaml", installer), /install\.installer/);
});

test("install.bundle: uninstall.remove holds only bundles in the fixed places, and at most 20; pkgutil at most 20", () => {
  const withRemove = (remove: string[]) => {
    const r = structuredClone(fuse());
    r.uninstall!.remove = remove;
    return r;
  };
  assert.throws(() => checkRecipe("x-app.yaml", withRemove(["/Library/Filesystems/x.fs", "/usr/local/lib/libx.dylib"])), /uninstall\.remove/);
  assert.throws(() => checkRecipe("x-app.yaml", withRemove(["/Library/LaunchDaemons/com.x.daemon.plist"])), /uninstall\.remove/);
  assert.throws(() => checkRecipe("x-app.yaml", withRemove(Array.from({ length: 21 }, (_, n) => `/Library/Frameworks/X${n}.framework`))), /uninstall\.remove/);
  assert.ok(checkRecipe("x-app.yaml", withRemove(Array.from({ length: 20 }, (_, n) => `/Library/Frameworks/X${n}.framework`))));
  const ids = structuredClone(fuse());
  ids.uninstall!.pkgutil = Array.from({ length: 21 }, (_, n) => `com.x.c${n}`);
  assert.throws(() => checkRecipe("x-app.yaml", ids), /uninstall\.pkgutil/);
  // An app recipe keeps the looser rule: a path under /Library/ that is not a bundle place.
  const appRecipe = structuredClone(good());
  appRecipe.uninstall!.remove = ["/Applications/X.app", "/Library/LaunchDaemons/com.x.daemon.plist"];
  assert.ok(checkRecipe("x-app.yaml", appRecipe));
});

test("uninstall.vendor_script: only with install.bundle, a plain path inside the bundle", () => {
  const app = structuredClone(good());
  app.uninstall!.vendor_script = "Contents/Resources/uninstall.sh";
  assert.throws(() => checkRecipe("x-app.yaml", app), /uninstall\.vendor_script/);
  for (const ok of ["Contents/Resources/uninstall.sh", "Contents/a b/c.sh", `Contents/${Array.from({ length: 19 }, () => "a").join("/")}`]) assert.ok(bundleRelativePath(ok), ok);
  for (const no of [
    "Resources/uninstall.sh",
    "/Contents/uninstall.sh",
    "Contents",
    "Contents/",
    "Contents//x.sh",
    "Contents/../x.sh",
    "Contents/./x.sh",
    "Contents/.hidden.sh",
    "Contents/a:b.sh",
    "Contents/a\tb.sh",
    "Contents/a\u200bb.sh",
    `Contents/${Array.from({ length: 20 }, () => "a").join("/")}`,
    `Contents/${"a".repeat(292)}`,
  ]) {
    assert.ok(!bundleRelativePath(no), no);
    const r = structuredClone(fuse());
    r.uninstall!.vendor_script = no;
    assert.throws(() => checkRecipe("x-app.yaml", r), /uninstall\.vendor_script/, no);
  }
});

test("remove_user_data takes one bounded wildcard for data folders per version, and no other", () => {
  const withUserData = (path: string) => {
    const r = structuredClone(good());
    r.uninstall!.remove_user_data = [path];
    return r;
  };
  for (const path of [
    "~/Library/Application Support/JetBrains/PhpStorm20*",
    "~/Library/Caches/JetBrains/GoLand20*",
    "~/Library/Logs/JetBrains/IntelliJIdea20*",
    "~/Library/Caches/JetBrains/Go2*",
    "~/Library/Caches/Vendor Name/App 2026.1-beta1*",
  ]) {
    assert.ok(checkRecipe("x-app.yaml", withUserData(path)), path);
  }
  assert.deepEqual(userDataPattern("~/Library/Caches/JetBrains/GoLand20*"), { folder: "~/Library/Caches/JetBrains", prefix: "GoLand20" });

  for (const path of [
    "~/Library/Preferences/JetBrains/GoLand20*", // no wildcard under Preferences
    "~/Library/Containers/JetBrains/GoLand20*", // nor under any other root
    "~/Library/Caches/GoLand20*", // directly under a root
    "~/Library/Caches/JetBrains/GoLand/GoLand20*", // one level too deep
    "~/Library/Caches/Jet*/GoLand20", // the "*" in the folder
    "~/Library/Caches/*/GoLand20*",
    "~/Library/Caches/JetBrains/GoLand*", // the prefix does not end in a digit
    "~/Library/Caches/JetBrains/G2*", // a prefix of two characters
    "~/Library/Caches/JetBrains/*",
    "~/Library/Caches/JetBrains/GoLand20*x", // the "*" not at the end
    "~/Library/Caches/JetBrains/GoLand20**",
    "~/Library/Caches/JetBrains/Go*Land20*",
    "~/Library/Caches/.JetBrains/GoLand20*", // hidden folder
    "~/Library/Caches/JetBrains/.GoLand20*", // hidden prefix
    "~/Library/Caches/../JetBrains/GoLand20*",
    "~/Library/Caches/./GoLand20*",
    "~/Library/Caches//GoLand20*", // an empty component
    "~/Library/Caches/JetBrains/GoLand?0*",
    "~/Library/Caches/JetBrains/GoLand[2]0*",
    "~/Library/Caches/JetBrains\\GoLand20*",
    "~/Library/Caches/Jet\nBrains/GoLand20*",
    "~/Library/Caches/Jet\u202eBrains/GoLand20*", // a format character
    "~/Library/Caches/JetBrains/GoLand20*.log",
    "~/Library/Caches/JetBrains/..2*",
    "~/Library/caches/JetBrains/GoLand20*", // the root is literal
    "~/Library/Group Containers/JetBrains/GoLand20*",
    "~/Library/*",
    "/Library/Caches/JetBrains/GoLand20*",
    "~/Documents/JetBrains/GoLand20*",
    `~/Library/Caches/${"J".repeat(300)}/GoLand20*`,
  ]) {
    assert.equal(userDataPattern(path), null, path);
    assert.throws(() => checkRecipe("x-app.yaml", withUserData(path)), /uninstall\.remove_user_data/, path);
  }
  // uninstall.remove keeps refusing every wildcard.
  const r = structuredClone(good());
  r.uninstall!.remove = ["/Applications/JetBrains/GoLand20*"];
  assert.throws(() => checkRecipe("x-app.yaml", r), /uninstall\.remove/);
});

test("the Installomator and Homebrew names are optional", () => {
  const r = good() as Recipe;
  delete r.sources.installomator;
  assert.equal(checkRecipe("x-app.yaml", r).sources.installomator, undefined);
  r.sources = {};
  assert.ok(checkRecipe("x-app.yaml", r));
});

test("a draft without an Installomator label names none", () => {
  const none = { names: [], type: null, downloadURL: null, pkgName: null, versionKey: null };
  const { recipe } = draftRecipe({ id: "x-app", name: "X", vendor: "X Inc.", bundleId: "com.x.app", team: "ABCDE12345", label: none, labelName: null, cask: { token: "x-app" } });
  assert.deepEqual(recipe.sources, { homebrew: "x-app" });
});

test("labels are read as text, also when their names span lines, and shell values are ignored", () => {
  const dir = mkdtempSync(join(tmpdir(), "labels-"));
  writeFileSync(
    join(dir, "x.sh"),
    'xapp|\\\nxappalt)\n    name="X"\n    type="pkgInDmg"\n    pkgName="Install X.pkg"\n    downloadURL="https://x.example/x.dmg"\n    expectedTeamID="ABCDE12345"\n    ;;\n' +
      'yapp)\n    name="Y"\n    type="zip"\n    downloadURL=$(curl -fs https://y.example | grep zip)\n    expectedTeamID="BCDEF23456"\n    ;;\n',
  );
  const labels = readLabels(dir);
  assert.deepEqual(labels.get("X\u0000ABCDE12345"), [{ names: ["xapp", "xappalt"], type: "pkgInDmg", downloadURL: "https://x.example/x.dmg", pkgName: "Install X.pkg", versionKey: null }]);
  assert.equal(labels.get("Y\u0000BCDEF23456")![0]!.downloadURL, null);
});

test("a draft takes install data from the label or Homebrew and leaves the rest to a person", () => {
  const cask = {
    token: "x-app",
    desc: "App that does x for the whole team",
    homepage: "https://x.example/",
    url: "https://github.com/x/x/releases/download/v1/X-1.dmg",
    auto_updates: true,
    artifacts: [{ uninstall: [{ quit: "com.x.app", launchctl: ["com.x.helper"], pkgutil: ["com.x.*"] }] }, { app: ["X.app"] }, { zap: [{ trash: ["~/Library/Application Support/X", "~/Library/Caches/X*", "/Library/Shared/X"] }] }],
  };
  const { recipe, review } = draftRecipe({ id: "x-app", name: "X", vendor: "X Inc.", bundleId: "com.x.app", team: "ABCDE12345", label: { names: ["xapp"], type: "dmg", downloadURL: null, pkgName: null, versionKey: null }, labelName: "xapp", cask });
  assert.deepEqual(recipe.install, { format: "dmg", app: "X.app", version_from: { type: "github", repo: "x/x", asset: "X-*.dmg" }, blocking: ["com.x.app"], self_updates: true });
  assert.deepEqual(recipe.uninstall, { quit: ["com.x.app"], remove: ["/Applications/X.app"], launchd: ["com.x.helper"], remove_user_data: ["~/Library/Application Support/X"] });
  assert.equal(recipe.category, "REVIEW");
  assert.ok(review.some((r) => r.startsWith("category")));
  assert.throws(() => checkRecipe("x-app.yaml", recipe), /description|category/, "a draft never builds before a person finishes it");
});

test("a draft names the package in a zip, from the label or from Homebrew", () => {
  const base = { id: "z-app", name: "Z", vendor: "Z Inc.", bundleId: "com.z.app", team: "ABCDE12345", labelName: "zapp" };
  const cask = { token: "z-app", homepage: "https://z.example/", url: "https://z.example/Z-1.zip", artifacts: [{ pkg: ["Install Z.pkg"] }] };
  const label = draftRecipe({ ...base, label: { names: ["zapp"], type: "pkgInZip", downloadURL: "https://z.example/z.zip", pkgName: "Z.pkg", versionKey: null }, cask: null }).recipe.install as Record<string, unknown>;
  assert.deepEqual([label.format, label.pkg, label.app], ["zip", "Z.pkg", undefined]);
  const brew = draftRecipe({ ...base, label: { names: ["zapp"], type: null, downloadURL: null, pkgName: null, versionKey: null }, cask }).recipe.install as Record<string, unknown>;
  assert.deepEqual([brew.format, brew.pkg, brew.app], ["zip", "Install Z.pkg", undefined]);
});

test("a draft never takes the Homebrew description: a person writes it in our own words", () => {
  const cask = { token: "y-app", desc: "App that does y for the whole team", homepage: "https://y.example/", artifacts: [{ app: ["Y.app"] }] };
  const { recipe, review } = draftRecipe({ id: "y-app", name: "Y", vendor: "Y Inc.", bundleId: "com.y.app", team: "ABCDE12345", label: { names: ["yapp"], type: "dmg", downloadURL: null, pkgName: null, versionKey: null }, labelName: "yapp", cask });
  assert.equal(recipe.description, "REVIEW");
  assert.ok(review.some((r) => r.startsWith("description") && r.includes("own words")));
});

test("rule S: sparkle version: version also without a fixed download; other values stay refused", () => {
  const r = structuredClone(good());
  delete r.install.download;
  r.version_key = "CFBundleVersion";
  r.install.format = "zip";
  r.install.version_from = { type: "sparkle", feed: "https://x.example/appcast.xml", version: "version" };
  assert.ok(checkRecipe("x-app.yaml", r));
  for (const version of ["build", "Version", "", 1, null, "version; rm -rf /"]) {
    const bad = structuredClone(r) as Record<string, any>;
    bad.install.version_from.version = version;
    assert.throws(() => checkRecipe("x-app.yaml", bad), /install\.version_from\.version/, String(version));
  }
  // Without version (or with shortVersionString) nothing changed.
  for (const vf of [{ type: "sparkle", feed: "https://x.example/appcast.xml" }, { type: "sparkle", feed: "https://x.example/appcast.xml", version: "shortVersionString" }]) {
    const ok = structuredClone(r);
    ok.install.version_from = vf as Recipe["install"]["version_from"];
    assert.ok(checkRecipe("x-app.yaml", ok));
  }
});

test("rule G: github tag_prefix is a short literal, never a path, an encoding or a pattern", () => {
  const r = (tag_prefix: unknown) => {
    const x = structuredClone(good()) as Record<string, any>;
    delete x.install.download;
    x.install.version_from = { type: "github", repo: "Kong/insomnia", asset: "Insomnia.Core-*.dmg", tag_prefix };
    return x;
  };
  for (const p of ["core@", "macfuse-", "v", "release-", "Pkg_1.x+", "a".repeat(40)]) assert.ok(checkRecipe("x-app.yaml", r(p)), p);
  for (const p of ["", "a/b", "core/", "/", "..", "a..b", "x..", "a%40", "%", "core @", " core@", "core@\n", "-x", "@core", ".x", "a".repeat(41), "a*", "a?", 1, null, ["core@"]]) {
    assert.throws(() => checkRecipe("x-app.yaml", r(p)), /install\.version_from\.tag_prefix/, JSON.stringify(p));
  }
  // Only on github.
  const s = structuredClone(good()) as Record<string, any>;
  delete s.install.download;
  s.install.version_from = { type: "sparkle", feed: "https://x.example/a.xml", tag_prefix: "v" };
  assert.throws(() => checkRecipe("x-app.yaml", s), /tag_prefix.*unknown field/);
});

test("rule G: a tag with a prefix gives the version without it and a download with @ as %40", () => {
  const at = (tail: string, repo = "Kong/insomnia") => `https://github.com/${repo}/releases/tag/${tail}`;
  const insomnia = { url: "https://github.com/Kong/insomnia/releases/download/core%4013.5.0/Insomnia.Core-13.5.0.dmg", version: "13.5.0" };
  // GitHub sends the "@" as it is; "%40" is accepted too.
  assert.deepEqual(githubRelease(at("core@13.5.0"), "Kong/insomnia", "Insomnia.Core-*.dmg", "core@"), insomnia);
  assert.deepEqual(githubRelease(at("core%4013.5.0"), "Kong/insomnia", "Insomnia.Core-*.dmg", "core@"), insomnia);
  assert.deepEqual(githubRelease(at("core@v13.5.0"), "Kong/insomnia", "Insomnia.Core-*.dmg", "core@").version, "13.5.0");
  assert.deepEqual(githubRelease(at("macfuse-5.5.0", "macfuse/macfuse"), "macfuse/macfuse", "macfuse-*.dmg", "macfuse-"), {
    url: "https://github.com/macfuse/macfuse/releases/download/macfuse-5.5.0/macfuse-5.5.0.dmg",
    version: "5.5.0",
  });
  for (const tail of ["Core@13.5.0", "13.5.0", "v13.5.0", "core@", "core@v", "core@1@2", "core%2F13.5.0", "core%4013%2e5", "core%40", "core%2540", "core@../x", "core@1..2",
    "core@13.5.0/x", "core@13.5.0?x=1", "core@13 5", "core@" + "1".repeat(100), "xcore@13.5.0"]) {
    assert.throws(() => githubRelease(at(tail), "Kong/insomnia", "Insomnia.Core-*.dmg", "core@"), /GitHub/, tail);
  }
  // ".." over the prefix and the rest together.
  assert.throws(() => githubRelease(at("a..1"), "Kong/insomnia", "A-*.dmg", "a."), /GitHub/);
  // Another repository, or no release, as without a prefix.
  assert.throws(() => githubRelease(at("core@13.5.0", "evil/insomnia"), "Kong/insomnia", "A-*.dmg", "core@"), /no published release/);
  // A prefix the recipe check would refuse is refused here too.
  for (const p of ["core/", "..", "a%", "c d", ""]) assert.throws(() => githubRelease(at("core@1.0"), "Kong/insomnia", "A-*.dmg", p), /tag prefix/, p);
  // Without a prefix nothing changed: "@" and "%" in a tag are refused as before.
  assert.throws(() => githubRelease(at("core@13.5.0"), "Kong/insomnia", "A-*.dmg"), /not a version/);
  assert.throws(() => githubRelease(at("core%4013.5.0"), "Kong/insomnia", "A-*.dmg"), /not a version/);
});

// Homebrew's cask jetbrains-air (formulae.brew.sh, December 2026): JetBrains' Air, which installs Air.app like AirLabs' Air.
const jetbrainsAir = {
  token: "jetbrains-air",
  homepage: "https://air.dev/",
  desc: "Agentic development environment",
  url: "https://download.jetbrains.com/air/installers/macos_aarch64/Air-262.834.70-aarch64.dmg",
  artifacts: [
    { app: ["Air.app"], target: "/Applications/Air.app" },
    { zap: [{ trash: ["~/Library/Application Support/JetBrains/Air", "~/Library/Caches/JetBrains/Air", "~/Library/Logs/JetBrains/Air", "~/Library/Preferences/com.jetbrains.air.plist"] }] },
  ],
};
const airLabel = { names: ["airflow"], type: "dmg", downloadURL: null, pkgName: null, versionKey: null };

test("a draft refuses a cask that names another vendor's bundle IDs (two apps called Air.app)", () => {
  assert.deepEqual(caskBundleIds(jetbrainsAir), ["com.jetbrains.air"]);
  const { recipe, review, cask } = draftRecipe({ id: "air", name: "Air", vendor: "AirLabs", bundleId: "com.airlabs.air", team: "8RBYE8TY7T", label: airLabel, labelName: "airflow", cask: jetbrainsAir });
  assert.equal(cask, null);
  assert.equal(recipe.homepage, "REVIEW");
  assert.equal(recipe.description, "REVIEW");
  assert.deepEqual(recipe.sources, { installomator: "airflow" });
  assert.deepEqual(recipe.uninstall, { quit: ["com.airlabs.air"], remove: ["/Applications/Air.app"] });
  assert.ok(review.some((r) => r.startsWith("sources.homebrew:") && r.includes("jetbrains-air") && r.includes("com.jetbrains.air")), review.join("\n"));
});

test("a draft keeps a cask that names the app's own bundle ID or its vendor", () => {
  for (const bundleId of ["com.jetbrains.air", "com.jetbrains.air-preview", "com.JetBrains.Air"]) {
    const { recipe, cask } = draftRecipe({ id: "jetbrains-air", name: "Air", vendor: "JetBrains s.r.o.", bundleId, team: "2ZEFAR8TH3", label: airLabel, labelName: "air", cask: jetbrainsAir });
    assert.equal(cask, jetbrainsAir, bundleId);
    assert.equal(recipe.homepage, "https://air.dev/");
    assert.deepEqual((recipe.sources as Record<string, string>).homebrew, "jetbrains-air");
    assert.deepEqual((recipe.uninstall as Record<string, unknown>).remove_user_data, jetbrainsAir.artifacts[1]!.zap![0]!.trash);
  }
});

test("a cask without bundle IDs in its data is kept: no evidence that it is another app", () => {
  const plainCask = { token: "air", homepage: "https://air.example/", desc: "Air for creative teams and their files", artifacts: [{ app: ["Air.app"] }, { zap: [{ trash: ["~/Library/Application Support/Air", "~/Library/Preferences/com.apple.LSSharedFileList.plist"] }] }] };
  assert.deepEqual(caskBundleIds(plainCask), [], "Apple's own IDs are no evidence");
  const { recipe, cask } = draftRecipe({ id: "air", name: "Air", vendor: "AirLabs", bundleId: "com.airlabs.air", team: "8RBYE8TY7T", label: airLabel, labelName: "airflow", cask: plainCask });
  assert.equal(cask, plainCask);
  assert.equal(recipe.homepage, "https://air.example/");
});

test("bundle IDs are read from quit, launchctl, pkgutil, signal and reverse-DNS path names", () => {
  const cask = {
    token: "z",
    artifacts: [
      { uninstall: [{ quit: "com.z.app", launchctl: ["com.z.helper"], pkgutil: "com.z.pkg.*", signal: [["TERM", "com.z.agent"]], delete: ["/Library/PrivilegedHelperTools/com.z.daemon"] }] },
      { zap: [{ trash: ["~/Library/Group Containers/ABCDE12345.com.z.shared", "~/Library/Saved Application State/com.z.app.savedState", "~/Library/Caches/Z.app", "~/Library/Application Support/Z.Tool.app", "~/Library/Logs/z-1.2.3"] }] },
    ],
  };
  assert.deepEqual(caskBundleIds(cask), ["com.z.app", "com.z.helper", "com.z.pkg.*", "com.z.agent", "com.z.daemon", "com.z.shared"]);
  assert.equal(caskMismatch(cask, "com.z.app"), null);
  assert.equal(caskMismatch(cask, "net.z.app"), null, "the same vendor under another top-level domain");
  assert.deepEqual(caskBundleIds({ token: "w", artifacts: [{ zap: [{ trash: ["~/Library/Preferences/com.w.app*"] }] }] }), ["com.w.app"], "a trailing wildcard still names the id");
  assert.match(caskMismatch(cask, "io.github.other.z") ?? "", /another vendor/);
  // A shared root like io.github is not one vendor: someone else's io.github app does not make the cask this app's.
  assert.match(caskMismatch({ token: "g", artifacts: [{ uninstall: [{ quit: "io.github.alice.g" }] }] }, "io.github.bob.g") ?? "", /another vendor/);
  assert.equal(caskMismatch({ token: "g", artifacts: [{ uninstall: [{ quit: "io.github.bob.g-helper" }] }] }, "io.github.bob.g"), null);
});

test("recipe ids from app names", () => {
  assert.equal(recipeId("Google Chrome"), "google-chrome");
  assert.equal(recipeId("iMazing Profile Editor"), "imazing-profile-editor");
  assert.equal(recipeId("1Password"), "1password");
});

test("a GitHub release is read from where releases/latest redirects to, by the same rule as the app", () => {
  const tag = "https://github.com/rxhanson/Rectangle/releases/tag/v2.0.5";
  assert.deepEqual(githubRelease(tag, "rxhanson/Rectangle", "Rectangle*.dmg"), { url: "https://github.com/rxhanson/Rectangle/releases/download/v2.0.5/Rectangle2.0.5.dmg", version: "2.0.5" });
  assert.equal(githubRelease(tag, "rxhanson/rectangle", "Stats.dmg").url, "https://github.com/rxhanson/rectangle/releases/download/v2.0.5/Stats.dmg");
  assert.equal(githubRelease("https://github.com/o/r/releases/tag/26.3.0", "o/r", "App-*-arm64.dmg").version, "26.3.0");
  for (const location of ["https://github.com/o/r/releases", "https://github.com/evil/r/releases/tag/v1.0", "http://github.com/o/r/releases/tag/v1.0",
    "https://github.com/o/r/releases/tag/production/6.1.0", "https://github.com/o/r/releases/tag/v1.0%2F..%2Fx", "https://github.com/o/r/releases/tag/..",
    "https://github.com/o/r/releases/tag/v", "https://github.com/o/r/releases/tag/v1.0?x=1"]) {
    assert.throws(() => githubRelease(location, "o/r", "App-*.dmg"), /GitHub/, location);
  }
});

test("a draft from a fixed latest link takes its version from CI (extract), so a Mac knows the version without downloading", () => {
  const { recipe, review } = draftRecipe({ id: "z-app", name: "Z", vendor: "Z Inc.", bundleId: "com.z.app", team: "ABCDE12345", label: { names: ["zapp"], type: "dmg", downloadURL: "https://z.example/latest.dmg", pkgName: null, versionKey: null }, labelName: "zapp", cask: null });
  const install = recipe.install as Record<string, unknown>;
  assert.deepEqual(install.version_from, { type: "extract" });
  assert.equal(install.download, "https://z.example/latest.dmg");
  assert.ok(review.some((l) => l.startsWith("version_from: extract assumes")));
  assert.ok(fixedLatest({ type: "extract" }) && !fixedLatest("download") && !fixedLatest({ type: "redirect" }));
});

test("before extract a draft takes an update file or a redirect, but only when it says the downloaded app's version", async () => {
  const sha = Buffer.alloc(64, 1).toString("base64");
  const yml = (v: string) => `version: ${v}\nfiles:\n  - url: App-${v}-universal-mac.zip\n    sha512: ${sha}\n  - url: App-${v}-universal.dmg\n    sha512: ${sha}\npath: App-${v}-universal-mac.zip\nsha512: ${sha}\n`;
  const site = (pages: Record<string, { url?: string; body?: string; status?: number }>) =>
    (async (u: string) => {
      const p = pages[u] ?? { status: 404 };
      return { ok: (p.status ?? 200) < 400, status: p.status ?? 200, url: p.url ?? u, text: async () => p.body ?? "" };
    }) as unknown as typeof fetch;
  // An update file next to the file the link ends at, with a dmg: electron, without the link.
  const electron = site({ "https://x.example/mac": { url: "https://cdn.x.example/rel/App-2.1.0-universal.dmg" }, "https://cdn.x.example/rel/latest-mac.yml": { body: yml("2.1.0") } });
  assert.deepEqual(await vendorSource("https://x.example/mac", "dmg", "2.1.0", electron), { vf: { type: "electron", feed: "https://cdn.x.example/rel/latest-mac.yml", asset: "App-*-universal.dmg" }, download: false, note: "version_from: electron, the update file https://cdn.x.example/rel/latest-mac.yml next to the download names 2.1.0, the version of the downloaded app; the dmg or zip comes from that file's list" });
  // The update file says another version than the app: not taken; the file name still names the app's version: redirect.
  const stale = site({ "https://x.example/mac": { url: "https://cdn.x.example/rel/App-2.1.0-universal.dmg" }, "https://cdn.x.example/rel/latest-mac.yml": { body: yml("2.0.9") } });
  assert.deepEqual((await vendorSource("https://x.example/mac", "dmg", "2.1.0", stale))?.vf, { type: "redirect" });
  // 2_1_0 in a file name is 2.1.0 to a reader.
  const underscores = site({ "https://x.example/mac": { url: "https://cdn.x.example/App_2_1_0.dmg" } });
  assert.deepEqual((await vendorSource("https://x.example/mac", "dmg", "2.1.0", underscores))?.vf, { type: "redirect" });
  // No redirect, or a file name with another version: nothing, so the draft stays extract.
  assert.equal(await vendorSource("https://x.example/App.dmg", "dmg", "2.1.0", site({ "https://x.example/App.dmg": {} })), null);
  assert.equal(await vendorSource("https://x.example/mac", "dmg", "2.1.0", site({ "https://x.example/mac": { url: "https://cdn.x.example/App-2.0.9.dmg" } })), null);
  // A file name with a space cannot be an asset: the redirect decides.
  const spaced = site({ "https://x.example/mac": { url: "https://cdn.x.example/rel/My%20App-2.1.0-universal.dmg" }, "https://cdn.x.example/rel/latest-mac.yml": { body: yml("2.1.0").replaceAll("App-", "My App-") } });
  assert.deepEqual((await vendorSource("https://x.example/mac", "dmg", "2.1.0", spaced))?.vf, { type: "redirect" });
  // A server that refuses HEAD gives a Mac nothing to read.
  assert.equal(await vendorSource("https://x.example/mac", "dmg", "2.1.0", site({ "https://x.example/mac": { status: 405 } })), null);
  // An update file in a folder named after the version never moves on.
  const pinned = site({ "https://x.example/mac": { url: "https://cdn.x.example/2.1.0/App.dmg" }, "https://cdn.x.example/2.1.0/latest-mac.yml": { body: yml("2.1.0") } });
  assert.equal(await vendorSource("https://x.example/mac", "dmg", "2.1.0", pinned), null);
});

test("version_build: suffix splits a version number from its build number, and gives nothing rather than a guess", () => {
  assert.deepEqual(buildSplit("0.4.32+3"), { number: "0.4.32", build: "3" });
  assert.deepEqual(buildSplit("0.4.32-3"), { number: "0.4.32", build: "3" });
  assert.deepEqual(buildSplit("2026.12.0_298"), { number: "2026.12.0", build: "298" });
  assert.deepEqual(buildSplit("0.4.32"), { number: "0.4.32", build: null });
  assert.deepEqual(buildSplit("1.2.3.4.5.6.7.8.9.10.11+12"), { number: "1.2.3.4.5.6.7.8.9.10.11", build: "12" });
  for (const v of ["", "0.4.32+3+1", "0.4-32+3", "0.4.32+", "+3", "0.4.32 (3)", "1.2.3.4.5.6.7.8.9.10.11.12", "0.4.32+1234567890123", "v0.4.32+3", "0.4.32+3b"]) assert.equal(buildSplit(v), null, v);
  const r = { version_build: "suffix" as const };
  assert.ok(readerComparable(r, "0.4.32+3"));
  assert.ok(!readerComparable(r, "0.4-32+3"));
  assert.match(notReaderComparable(r, "0.4-32+3"), /version_build: suffix/);
  assert.ok(readerComparable({}, "0.4-32+3"), "without the field the separators only separate");
  assert.equal(checkRecipe("x-app.yaml", { ...structuredClone(good()), version_build: "suffix" }).version_build, "suffix");
  for (const v of ["prefix", "", true]) assert.throws(() => checkRecipe("x-app.yaml", { ...structuredClone(good()), version_build: v }), /version_build/);
  assert.throws(() => checkRecipe("x-app.yaml", { ...structuredClone(good()), version_build: "suffix", version_number: "leading" }), /version_build/);
});

test("major_upgrade takes auto, confirm or hold, and only where the version shows the major version", () => {
  for (const v of ["auto", "confirm", "hold"]) assert.equal(checkRecipe("x-app.yaml", { ...structuredClone(good()), major_upgrade: v }).major_upgrade, v);
  assert.equal(checkRecipe("x-app.yaml", structuredClone(good())).major_upgrade, undefined, "optional: without it a new major version is an update like any other");
  for (const v of ["silent", "", true, null]) assert.throws(() => checkRecipe("x-app.yaml", { ...structuredClone(good()), major_upgrade: v }), /major_upgrade/);
  for (const v of ["confirm", "hold"]) assert.throws(() => checkRecipe("x-app.yaml", { ...structuredClone(good()), version_key: "CFBundleVersion", major_upgrade: v }), /major_upgrade.*CFBundleVersion/);
  assert.equal(checkRecipe("x-app.yaml", { ...structuredClone(good()), version_key: "CFBundleVersion", major_upgrade: "auto" }).major_upgrade, "auto");
});

/** A command-line tool from a package, shaped like the AWS CLI: its own folder, and links in /usr/local/bin. */
const awsLike = (): Recipe => ({
  id: "x-app",
  kind: "tool",
  component_type: "cli",
  name: "X CLI",
  vendor: "X Inc.",
  bundle_id: "com.x.cli2",
  team_id: "ABCDE12345",
  homepage: "https://x.example/",
  description: "A command-line tool for testing tool recipes.",
  category: "development",
  install: { format: "pkg", receipt: "com.x.cli2", binary: "/usr/local/x-cli/x", version_from: { type: "github", repo: "x/x", asset: "x-*.pkg" } },
  uninstall: { remove: ["/usr/local/bin/x", "/usr/local/bin/x_completer"], pkgutil: ["com.x.cli2"], remove_user_data: ["~/.x"] },
  sources: {},
});

/** Shaped like 1Password CLI: one program in /usr/local/bin with a fixed signing identifier. */
const opLike = (): Recipe => ({
  ...awsLike(),
  bundle_id: "com.x.op",
  install: { format: "pkg", receipt: "com.x.op", binary: "/usr/local/bin/op", binary_identifier: "com.x.op", download: "https://x.example/op.pkg", version_from: { type: "extract" } },
  uninstall: { pkgutil: ["com.x.op"], remove_user_data: ["~/.config/op"] },
});

test("kind tool: a command-line tool from a package, found by its receipt and its signed program", () => {
  assert.equal(checkRecipe("x-app.yaml", awsLike()).install.binary, "/usr/local/x-cli/x");
  assert.equal(checkRecipe("x-app.yaml", opLike()).install.receipt, "com.x.op");
  // A dmg with a pkg works too, and a receipt prefix with one * when uninstall.pkgutil names the same string.
  const dmg = awsLike() as Record<string, any>;
  dmg.install = { ...dmg.install, format: "dmg", pkg: "X.pkg", receipt: "com.x.cli2.*" };
  dmg.uninstall.pkgutil = ["com.x.cli2.*", "com.x.other"];
  checkRecipe("x-app.yaml", dmg);
  const refuse = (change: (r: Record<string, any>) => void, why: RegExp, base = awsLike) => {
    const r = structuredClone(base()) as Record<string, any>;
    change(r);
    assert.throws(() => checkRecipe("x-app.yaml", r), why);
  };
  refuse((r) => (r.kind = "cli"), /kind/);
  refuse((r) => (r.kind = "bundle"), /kind.*install\.bundle/);
  refuse((r) => delete r.install.receipt, /install\.receipt/);
  refuse((r) => delete r.install.binary, /install\.binary/);
  refuse((r) => (r.install.receipt = "com.x*"), /install\.receipt/); // a prefix shorter than 8
  refuse((r) => (r.install.receipt = "com.x.*.cli"), /install\.receipt/);
  refuse((r) => (r.install.binary_identifier = "x y"), /install\.binary_identifier/);
  refuse((r) => (r.install.app = "X.app"), /install/);
  refuse((r) => (r.install = { format: "zip", app: "X.app", receipt: "com.x.cli2", binary: "/usr/local/x-cli/x", download: "https://x.example/x.zip", version_from: { type: "extract" } }), /install/);
  refuse((r) => (r.uninstall.pkgutil = ["com.x.other"]), /uninstall\.pkgutil.*install\.receipt/);
  refuse((r) => delete r.uninstall, /uninstall\.pkgutil.*install\.receipt/);
  refuse((r) => (r.uninstall.pkgutil = [...Array.from({ length: 20 }, (_, n) => `com.x.p${n}`), "com.x.cli2"]), /uninstall\.pkgutil/);
  refuse((r) => (r.uninstall.remove = ["/usr/local/lib/x"]), /uninstall\.remove/);
  refuse((r) => (r.uninstall.remove = ["/Applications/X.app"]), /uninstall\.remove/);
  refuse((r) => (r.uninstall.remove = ["/usr/local/bin/x"]), /uninstall\.remove.*own folder/, opLike);
  refuse((r) => (r.uninstall.vendor_script = "Contents/x.sh"), /vendor_script/);
  refuse((r) => (r.uninstall.remove_user_data = ["~/.ssh"]), /remove_user_data/);
  refuse((r) => (r.uninstall.remove_user_data = ["~/.aws/credentials"]), /remove_user_data/);
  // Tool fields only with kind tool; home data only for a tool; component_type never on an app.
  refuse((r) => (delete r.kind, delete r.component_type), /install\.receipt.*only with kind tool/);
  const app = fuse() as Record<string, any>;
  app.uninstall.remove_user_data = ["~/.x"];
  assert.throws(() => checkRecipe("x-app.yaml", app), /remove_user_data/);
  const typed = fuse() as Record<string, any>;
  typed.kind = "bundle";
  typed.component_type = "driver";
  checkRecipe("x-app.yaml", typed);
  typed.kind = "app";
  assert.throws(() => checkRecipe("x-app.yaml", typed), /kind/);
  const { bundle: _, ...noBundle } = (fuse() as Record<string, any>).install;
  assert.throws(() => checkRecipe("x-app.yaml", { ...fuse(), kind: "bundle", install: { ...noBundle, format: "dmg", pkg: "Install X.pkg" }, uninstall: {} }), /kind/);
});

test("kind tool: the fixed places of its program, its links, its receipt and its home data", () => {
  assert.equal(toolBinary("/usr/local/bin/op"), "");
  assert.equal(toolBinary("/usr/local/aws-cli/aws"), "/usr/local/aws-cli");
  assert.equal(toolBinary("/usr/local/X/a/b/c/d/e/f/g/h/i"), "/usr/local/X"); // 10 names
  for (const no of ["/usr/local/X/a/b/c/d/e/f/g/h/i/j", "/usr/local/bin/sub/op", "/usr/local/op", "/usr/local/share/x/op", "/usr/local/Homebrew/bin/x", "/usr/local/Cellar/x/1/bin/x", "/opt/x/bin/x", "/usr/local/x//y", "/usr/local/x/y/", "/usr/local/.x/y", "/usr/local/x/../y", "/usr/local/x/a:b", "/usr/local/x/a*b", `/usr/local/x/${"a".repeat(290)}`, "usr/local/bin/x"]) assert.equal(toolBinary(no), null, no);
  for (const ok of ["/usr/local/bin/x", "/usr/local/share/man/man1/x.1", "/usr/local/share/zsh/site-functions/_x", "/usr/local/share/bash-completion/completions/x", "/usr/local/share/fish/vendor_completions.d/x.fish"]) assert.ok(toolLink(ok), ok);
  for (const no of ["/usr/local/bin/sub/x", "/usr/local/share/man", "/usr/local/share/man/", "/usr/local/share/x/y", "/usr/local/lib/x", "/usr/local/share/man/a/b/c/d/e/f/g", "/usr/local/bin/.x"]) assert.ok(!toolLink(no), no);
  for (const ok of ["com.x.op", "com.x.cli2.*", "org.fuse-t.core.*"]) assert.ok(toolReceipt(ok), ok);
  for (const no of ["com.x*", "*", "com.x.*.y", "-com.x", "com x"]) assert.ok(!toolReceipt(no), no);
  for (const ok of ["~/.config/op", "~/.aws", "~/.config/gh"]) assert.ok(toolHomeData(ok), ok);
  for (const no of ["~/.config", "~/.config/", "~/.config/op/sub", "~/.ssh", "~/.SSH", "~/.zshrc", "~/.config/local", "~/.aws/credentials", "~/.x..y", "~/x", "~/.", "~/.config/.x"]) assert.ok(!toolHomeData(no), no);
});

test("info is free, but info.role has one value", () => {
  const withInfo = (info: unknown) => ({ ...good(), info });
  assert.ok(checkRecipe("x-app.yaml", withInfo({ role: "update-manager", anything: 1 })));
  assert.throws(() => checkRecipe("x-app.yaml", withInfo({ role: "update_manager" })), /info\.role/);
});
