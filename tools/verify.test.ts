// The pure parts of the recipe check: JSON paths in vendor feeds, comparing download hosts, recognising an app's own
// uninstall paths and the report. The downloads themselves only run on the macOS runner (tools/verify.ts).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fitsPkgPattern, pkgPattern, type Recipe } from "./recipe.ts";
import { bothAs, bundlesIn, checkedAsRoot, findPkg, flatPkg, topPkgs, installTarget, rootOnly, scriptShell, gatekeeperCounts, jsonPath, readJsonFeed, lacksIcons, ownPath, quietFlag, report, signingTime, siteOf } from "./verify.ts";

test("JSON paths read vendor feeds", () => {
  const doc = { currentRelease: "1.2", releases: [{ updateTo: { url: "https://x.example/1.2.zip" } }] };
  assert.equal(jsonPath(doc, "currentRelease"), "1.2");
  assert.equal(jsonPath(doc, "releases[0].updateTo.url"), "https://x.example/1.2.zip");
  assert.equal(jsonPath(doc, "releases[3].updateTo.url"), undefined);
  assert.equal(jsonPath(doc, "currentRelease.x"), undefined);
});

test("a JSON path chooses exactly one element of a list, or refuses", () => {
  const channel = (n: string) => [{ channel: "beta", download_url: `https://x.example/${n}-beta.zip` }, { channel: "official", download_url: `https://x.example/${n}.zip` }];
  const item = (platform: string, version: unknown, is_test = false) => ({ platform, version, is_test, channels: channel(`${platform}-${version}`) });
  const doc = { data: { apps: [{ app_id: 3, items: [] }, { app_id: 38, items: [item("mac", "6.9.0"), item("win", "7.0"), item("mac", "6.10.1"), item("mac", "6.11", true), item("mac", "6.2")] }] } };
  const mac = "data.apps[app_id=38].items[platform=mac][is_test=false][max:version]";
  assert.equal(jsonPath(doc, `${mac}.version`), "6.10.1");
  assert.equal(jsonPath(doc, `${mac}.channels[channel=official].download_url`), "https://x.example/mac-6.10.1.zip");
  assert.equal(jsonPath(doc, "data.apps[app_id=38].items[platform=win].version"), "7.0", "one left needs no max");
  assert.throws(() => jsonPath(doc, "data.apps[app_id=38].items[platform=mac].version"), /4 elements fit items\[platform=mac\]/);
  assert.throws(() => jsonPath(doc, "data.apps[app_id=4].items[max:version].version"), /no element fits apps\[app_id=4\]/);
  assert.throws(() => jsonPath(doc, "data.apps[app_id=3].items[max:version].version"), /no element fits items/);
  assert.throws(() => jsonPath(doc, "data[app_id=3].x"), /data is not a list/);
  assert.throws(() => jsonPath(doc, "none[app_id=3].x"), /none is not a list/);

  // What a value fits: the same text, a whole number, true or false. Nothing else, and never a field it only inherits.
  const one = (v: unknown, value: string) => jsonPath({ l: [{ k: v, x: "hit" }] }, `l[k=${value}].x`);
  for (const [v, value] of [["38", "38"], [38, "38"], [0, "0"], [true, "true"], ["true", "true"], [false, "false"], ["a.b c/d", "a.b c/d"], ["038", "038"]] as const) assert.equal(one(v, value), "hit", `${v} ${value}`);
  for (const [v, value] of [[38, "038"], [38.5, "38.5"], [1, "true"], [true, "1"], [0, "false"], [null, "null"], [[1], "1"], ["Mac", "mac"], [undefined, "undefined"]] as const) assert.throws(() => one(v, value), /no element fits/, `${v} ${value}`);
  assert.throws(() => jsonPath({ l: ["text", null, [1]] }, "l[length=4].x"), /no element fits/);

  // The highest: numbers, not text, and refused when that says nothing.
  const max = (...vs: unknown[]) => jsonPath({ l: vs.map((v, n) => ({ v, n })) }, "l[max:v].n");
  assert.equal(max("1.9", "1.10", "1.2"), 1);
  assert.equal(max(9, 10, "9.5"), 1);
  assert.throws(() => max("6.1", "6.1.0"), /2 elements of l share the highest v/);
  assert.equal(max("1", "1", "2"), 2, "two lower ones may be equal");
  for (const v of ["2.0-beta", "v2", "", null, undefined, true, 1.5, -1, ["2"], "1..2"]) assert.throws(() => max("1.0", v), /no plain version number/, String(v));
  assert.throws(() => jsonPath({ l: [{ v: "1" }, "2"] }, "l[max:v].v"), /no plain version number/);
});

test("a JSON feed gives a version with its link; only an index path may give a link alone", () => {
  const read = (version: string, download: string | undefined, doc: unknown) => readJsonFeed({ install: { format: "zip", download: "https://x.example/latest.zip", version_from: { type: "json", url: "https://x.example/v.json", version, ...(download === undefined ? {} : { download }) } } }, doc);
  const doc = { l: [{ os: "mac", v: "1.2", n: 3, url: "https://x.example/1.2.zip" }], http: "http://x.example/1.zip" };
  assert.deepEqual(read("l[os=mac].v", "l[os=mac].url", doc), { url: "https://x.example/1.2.zip", version: "1.2" });
  assert.deepEqual(read("l[max:v].v", undefined, doc), { url: "https://x.example/latest.zip", version: "1.2" });
  assert.deepEqual(read("l[0].none", "l[0].url", doc), { url: "https://x.example/1.2.zip", version: null });
  for (const [v, d] of [["l[os=mac].none", "l[os=mac].url"], ["l[os=mac].n", "l[os=mac].url"], ["none", "l[os=mac].url"], ["none", undefined]] as const) assert.throws(() => read(v, d, doc), /no version at/, v);
  assert.throws(() => read("l[os=mac].v", "http", doc), /no https URL/);
});

test("without install.pkg the packages at the top of the zip count, and nothing else", () => {
  const dir = mkdtempSync(join(tmpdir(), "oar-top-"));
  const name = "Some Studio(6.1.2).pkg";
  writeFileSync(join(dir, name), "");
  writeFileSync(join(dir, `._${name}`), "");
  writeFileSync(join(dir, "Read me.txt"), "");
  mkdirSync(join(dir, "More"));
  writeFileSync(join(dir, "More/Other.pkg"), "");
  symlinkSync(join(dir, name), join(dir, "Link.pkg"));
  assert.deepEqual(topPkgs(dir), [name]);
  assert.ok(flatPkg(dir, name));
  mkdirSync(join(dir, "Bundle.pkg"));
  assert.deepEqual(topPkgs(dir), ["Bundle.pkg", name], "a bundle package counts, so two are refused");
});

test("the signing time is read from codesign in whatever date format the Mac uses", () => {
  const out = (line: string) => `Identifier=com.google.Chrome\nAuthority=Apple Root CA\n${line}\nInfo.plist entries=44\nTeamIdentifier=EQHXZ8M8AV\n`;
  // The first is what codesign printed on the Macs it was tried on; the rest are other ways a region may write the same.
  for (const line of [
    "Timestamp=2 Dec 2026 at 05:23:52",
    "Timestamp=Dec 2, 2026 at 5:23:52 AM",
    "Timestamp=Dec 2, 2026 at 5:23:52\u202fAM",
    "Timestamp=Dec 2, 2026 at 05:23:52",
    "Timestamp=2 Dec 2026 at 5:23:52 am",
    "Timestamp=2 Dec 2026, 05:23:52",
    "Timestamp=2 Dec 2026 05.23.52",
    "Timestamp=2 December 2026 at 05:23:52",
  ]) {
    assert.equal(signingTime(out(line)), "2026-12-02T05:23:52Z", line);
  }
  assert.equal(signingTime(out("Timestamp=Dec 2, 2026 at 5:23:52 PM")), "2026-12-02T17:23:52Z");
  assert.equal(signingTime(out("Timestamp=Dec 2, 2026 at 12:00:01 AM")), "2026-12-02T00:00:01Z");
  assert.equal(signingTime(out("Timestamp=Dec 2, 2026 at 12:00:01 PM")), "2026-12-02T12:00:01Z");
  assert.equal(signingTime(out("Timestamp=29 Feb 2028 at 23:59:59")), "2028-02-29T23:59:59Z");
  // No timestamp of Apple's service (ad hoc: only the signer's own clock), or a form that is not known: no date.
  for (const line of ["Signed Time=6 Nov 2026 at 06:30:16", "Timestamp=none", "Timestamp=", "Timestamp=2 dec. 2026 om 05:23:52", "Timestamp=2026-12-02 05:23:52 +0000", "Timestamp=31 Feb 2026 at 05:23:52", "Timestamp=2 Dec 2026 at 25:23:52", "Timestamp=Dec 2, 2026 at 13:23:52 PM", "Timestamp=2 Foo 2026 at 05:23:52", `Timestamp=${"2 Dec 2026 at 05:23:52".padEnd(80, " ")}x`]) {
    assert.equal(signingTime(out(line)), null, line);
  }
  assert.equal(signingTime(""), null);
});

test("download hosts are compared by site", () => {
  assert.equal(siteOf("dl.google.com"), "google.com");
  assert.equal(siteOf("www.Google.com"), "google.com");
  assert.notEqual(siteOf("google.com.evil.example"), "google.com");
  assert.equal(siteOf("visualvm.github.io"), "visualvm.github.io");
  assert.notEqual(siteOf("visualvm.github.io"), siteOf("forel-app.github.io"));
  assert.equal(siteOf("www.example.co.uk"), "example.co.uk");
  assert.equal(siteOf("bucket.s3.amazonaws.com"), "bucket.s3.amazonaws.com");
  assert.equal(siteOf("github.io"), "github.io");
});

test("uninstall paths are recognised as the app's own", () => {
  const r = { id: "google-chrome", name: "Google Chrome", bundle_id: "com.google.Chrome", team_id: "EQHXZ8M8AV" } as Recipe;
  assert.ok(ownPath(r, "/Applications/Google Chrome.app"));
  assert.ok(ownPath(r, "~/Library/Application Support/Google/Chrome"));
  assert.ok(!ownPath(r, "/Library/Application Support/Microsoft"));
});

test("the report fails, flags and passes", () => {
  const base = { version: "1", url: "https://x.example/x.dmg", sha256: "ab".repeat(32), size: 1000, appVersion: "1", signedAt: null, install: "passed" as const, notes: [] };
  const md = report(
    [
      { ...base, id: "ok", failures: [], flags: [] },
      { ...base, id: "look", failures: [], flags: ["new recipe"] },
      { ...base, id: "bad", failures: ["signed by Team ID none"], flags: [] },
    ],
    { install: true, system: "macOS 26.1 (arm64)" },
  );
  assert.match(md, /\| ✅ \| `ok` \| 1 \| x\.example \| `abababababab` \| passed \|/);
  assert.match(md, /Needs a person:\*\* new recipe/);
  assert.match(md, /Fails:\*\* signed by Team ID none/);
  assert.match(md, /has to look at/);
  assert.match(md, /Fix the points marked ❌/);
  const clean = report([{ ...base, id: "ok", failures: [], flags: [] }], { install: true, system: "x" });
  assert.match(clean, /Nothing for a person to look at/);
  assert.doesNotMatch(report([{ ...base, id: "bad", failures: ["x"], flags: [] }], { install: true, system: "x" }), /Nothing for a person/);
});

test("an installed app is checked as root, and Gatekeeper's verdict on an app inside a package does not count (#384, #359, #444, #440)", () => {
  // The install test puts the app in place as root; some apps then hold files only root can read.
  assert.ok(checkedAsRoot("installed"));
  assert.ok(checkedAsRoot("installed app"));
  assert.ok(!checkedAsRoot("download"));
  assert.ok(!checkedAsRoot("package payload"));
  // Gatekeeper refuses some apps inside an expanded package; the package's notarisation counts, as on the Mac.
  assert.ok(!gatekeeperCounts("package payload"));
  // Nor on the app a package installed (Engine DJ, #444): the Mac checks its code signature, not Gatekeeper's verdict.
  assert.ok(checkedAsRoot("installed from the package"));
  assert.ok(!gatekeeperCounts("installed from the package"));
  // An app copied from a disk image or zip, and the app an installer app put in place, must be notarised as an app.
  for (const where of ["download", "installed", "installed app"]) assert.ok(gatekeeperCounts(where), where);
});

test("--icons-missing renders only the icons a recipe does not have yet", () => {
  const root = mkdtempSync(join(tmpdir(), "lacks-icons-"));
  mkdirSync(join(root, "icons"));
  writeFileSync(join(root, "icons", "both-512.avif"), "");
  writeFileSync(join(root, "icons", "both-128.avif"), "");
  writeFileSync(join(root, "icons", "half-512.avif"), "");
  assert.equal(lacksIcons(root, "both"), false);
  assert.equal(lacksIcons(root, "half"), true);
  assert.equal(lacksIcons(root, "none"), true);
});

test("the GitHub API token is taken out of the environment before anything runs (PR 720)", () => {
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(join(import.meta.dirname, "verify.ts"))}); console.log(JSON.stringify(process.env.OAR_GITHUB_API_TOKEN ?? null));`], {
    env: { ...process.env, OAR_GITHUB_API_TOKEN: "secret" },
    encoding: "utf8",
  });
  assert.equal(out.trim().split("\n").pop(), "null");
});

test("a JSON path field name may hold a hyphen (Autodesk's build-version)", () => {
  assert.equal(jsonPath({ "build-version": "2707.1.23", "build-info": [{ "x-y": 1 }] }, "build-version"), "2707.1.23");
  assert.equal(jsonPath({ "build-info": [{ "x-y": 1 }] }, "build-info[0].x-y"), 1);
  assert.equal(jsonPath({ "-x": 1 }, "-x"), undefined);
});

test("install.pkg may hold a * where the version is, and exactly one package must fit", () => {
  const READER = "AcroRdrDC_*_MUI/AcroRdrDC_*_MUI.pkg";
  for (const ok of ["Install.pkg", "Acrobat/Acrobat DC Installer.pkg", ".jdc.sparkle_guided.pkg", READER, "App-*.pkg"]) assert.ok(pkgPattern(ok), ok);
  for (const bad of ["/Install.pkg", "../Install.pkg", "a//b.pkg", "Install.app", "*/x.pkg", "A*B*C.pkg", "aaa-*/bbb-*/ccc-*/ddd-*/eee-*.pkg", "App-?.pkg", "App-[1].pkg", "x\\y.pkg"]) assert.ok(!pkgPattern(bad), bad);
  assert.ok(fitsPkgPattern(READER, "AcroRdrDC_2600322210_MUI/AcroRdrDC_2600322210_MUI.pkg"));
  // A * stays inside one folder or name and takes only the characters of a version.
  assert.ok(!fitsPkgPattern(READER, "AcroRdrDC_26/x_MUI/AcroRdrDC_26_MUI.pkg"));
  assert.ok(!fitsPkgPattern(READER, "AcroRdrDC_2600 322210_MUI/AcroRdrDC_2600322210_MUI.pkg"));
  assert.ok(!fitsPkgPattern(READER, "AcroRdrDC__MUI/AcroRdrDC__MUI.pkg"));

  const dmg = mkdtempSync(join(tmpdir(), "pkg-"));
  mkdirSync(join(dmg, "AcroRdrDC_2600322210_MUI"));
  writeFileSync(join(dmg, "AcroRdrDC_2600322210_MUI/AcroRdrDC_2600322210_MUI.pkg"), "");
  writeFileSync(join(dmg, "AcroRdrDC_2600322210_MUI/Uninstall.pkg"), "");
  assert.deepEqual(findPkg(dmg, READER), ["AcroRdrDC_2600322210_MUI/AcroRdrDC_2600322210_MUI.pkg"]);
  assert.deepEqual(findPkg(dmg, "AcroRdrDC_2600322210_MUI/AcroRdrDC_2600322210_MUI.pkg"), ["AcroRdrDC_2600322210_MUI/AcroRdrDC_2600322210_MUI.pkg"]);
  assert.deepEqual(findPkg(dmg, "Install.pkg"), []);
  // Two that fit: the caller refuses to choose.
  mkdirSync(join(dmg, "AcroRdrDC_2500000000_MUI"));
  writeFileSync(join(dmg, "AcroRdrDC_2500000000_MUI/AcroRdrDC_2500000000_MUI.pkg"), "");
  assert.equal(findPkg(dmg, READER).length, 2);

  // From a zip only a flat package counts: a bundle package is a folder, and a link is never followed.
  const zip = mkdtempSync(join(tmpdir(), "zip-"));
  writeFileSync(join(zip, "Flat.pkg"), "");
  mkdirSync(join(zip, "Bundle.pkg"));
  symlinkSync(join(zip, "Flat.pkg"), join(zip, "Link.pkg"));
  mkdirSync(join(zip, "Real"));
  writeFileSync(join(zip, "Real/Inner.pkg"), "");
  symlinkSync(join(zip, "Real"), join(zip, "Linked"));
  assert.deepEqual(findPkg(zip, "Flat.pkg"), ["Flat.pkg"]);
  assert.ok(flatPkg(zip, "Flat.pkg"));
  assert.deepEqual(findPkg(zip, "Bundle.pkg"), ["Bundle.pkg"]);
  assert.ok(!flatPkg(zip, "Bundle.pkg"));
  assert.deepEqual(findPkg(zip, "Link.pkg"), []);
  assert.deepEqual(findPkg(zip, "Real/Inner.pkg"), ["Real/Inner.pkg"]);
  assert.deepEqual(findPkg(zip, "Linked/Inner.pkg"), []);
  // A folder that fits next to a file that fits are two: a reader never quietly takes the file.
  writeFileSync(join(zip, "App-1.0.pkg"), "");
  mkdirSync(join(zip, "App-2.0.pkg"));
  assert.equal(findPkg(zip, "App-*.pkg").length, 2);
});

test("a package without an app: its bundle is found by name and bundle ID, never inside another bundle or through a link", () => {
  const root = mkdtempSync(join(tmpdir(), "bundle-"));
  const ids = new Map<string, string>();
  const make = (rel: string, id: string) => {
    mkdirSync(join(root, rel, "Contents"), { recursive: true });
    writeFileSync(join(root, rel, "Contents/Info.plist"), "");
    ids.set(join(root, rel), id);
  };
  const idOf = (p: string) => ids.get(p) ?? null;
  make("core.pkg/Payload/Library/Filesystems/x.fs", "com.x.fs");
  make("core.pkg/Payload/Library/Frameworks/X.framework", "com.x.framework");
  // The same name inside another bundle (the framework) and inside an app: not looked at.
  make("core.pkg/Payload/Library/Frameworks/X.framework/Versions/A/x.fs", "com.x.fs");
  make("other.pkg/Payload/Applications/X.app/Contents/Resources/x.fs", "com.x.fs");
  assert.deepEqual(bundlesIn(root, "x.fs", "com.x.fs", idOf), [join(root, "core.pkg/Payload/Library/Filesystems/x.fs")]);
  assert.deepEqual(bundlesIn(root, "x.fs", "com.y.fs", idOf), [], "another bundle ID");
  // A link with the bundle's name is never followed or taken.
  mkdirSync(join(root, "link.pkg/Payload"), { recursive: true });
  symlinkSync(join(root, "core.pkg/Payload/Library/Filesystems/x.fs"), join(root, "link.pkg/Payload/x.fs"));
  assert.equal(bundlesIn(root, "x.fs", "com.x.fs", idOf).length, 1);
  // Two real ones: both are returned, and the check refuses that.
  make("second.pkg/Payload/Library/Filesystems/x.fs", "com.x.fs");
  assert.equal(bundlesIn(root, "x.fs", "com.x.fs", idOf).length, 2);
});

test("a package without an app is installed to and checked at its bundle's path", () => {
  const r = { name: "X", install: { format: "pkg", bundle: "/Library/Filesystems/x.fs", version_from: { type: "extract" } }, uninstall: { remove: ["/Applications/X.app"] } } as unknown as Recipe;
  assert.equal(installTarget(r), "/Library/Filesystems/x.fs");
});

test("a vendor script runs only from a path that is root's alone, with one of three shells", () => {
  const tree: Record<string, { uid: number; mode: number; link: boolean }> = {
    "/": { uid: 0, mode: 0o40755, link: false },
    "/Library": { uid: 0, mode: 0o40755, link: false },
    "/Library/Filesystems": { uid: 0, mode: 0o40755, link: false },
    "/Library/Filesystems/x.fs": { uid: 0, mode: 0o40755, link: false },
    "/Library/Filesystems/x.fs/u.sh": { uid: 0, mode: 0o100755, link: false },
  };
  const stat = (t: typeof tree) => (p: string) => t[p] ?? null;
  assert.ok(rootOnly("/Library/Filesystems/x.fs/u.sh", stat(tree)));
  assert.ok(!rootOnly("/Library/Filesystems/x.fs/missing.sh", stat(tree)));
  assert.ok(!rootOnly("Library/Filesystems/x.fs/u.sh", stat(tree)), "relative");
  for (const [path, change] of [
    ["/Library/Filesystems/x.fs/u.sh", { uid: 501 }],
    ["/Library/Filesystems/x.fs/u.sh", { mode: 0o100777 }],
    ["/Library/Filesystems", { mode: 0o40775 }],
    ["/Library/Filesystems/x.fs", { link: true }],
  ] as const) {
    const t = structuredClone(tree);
    Object.assign(t[path]!, change);
    assert.ok(!rootOnly("/Library/Filesystems/x.fs/u.sh", stat(t)), `${path} ${JSON.stringify(change)}`);
  }
  assert.equal(scriptShell("#!/bin/bash"), "/bin/bash");
  assert.equal(scriptShell("#!/bin/sh "), "/bin/sh");
  assert.equal(scriptShell("#!/bin/zsh\r"), "/bin/zsh");
  for (const no of ["#!/usr/bin/env bash", "#!/bin/bash -e", "#!/usr/bin/python3", "#! /bin/sh", "echo hi", ""]) assert.equal(scriptShell(no), null, no);
});

test("all that codesign says is read, also when it is more than 1 MB and codesign fails", () => {
  const out = bothAs("/bin/sh", ["-c", 'i=0; while [ $i -lt 6000 ]; do printf "%0250d\\n" $i; i=$((i+1)); done >&2; echo last >&2; exit 1']);
  assert.equal(out.length, 6000 * 251 + 5);
  assert.ok(out.endsWith("\nlast\n"));
});

test("a new app whose newest version was signed more than 180 days ago asks a person; a recent one or one without a signing time does not", () => {
  const now = new Date("2026-12-28T12:00:00Z");
  assert.match(quietFlag("2021-03-12T00:05:00Z", now)!, /signed 2117 days ago \(2021-03-12\); check that the vendor still supports the app/);
  assert.equal(quietFlag("2026-07-01T00:00:00Z", now), null);
  assert.equal(quietFlag(null, now), null);
  assert.equal(quietFlag("not a date", now), null);
});
