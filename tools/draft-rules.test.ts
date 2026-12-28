// The pure parts of drafting and checking that do not need a download: what the draft does with an appcast's file
// type, a moved GitHub repository, an app one folder down in a disk image, and a package whose payload is the app
// bundle itself (rule P). The file trees here are made by the test; nothing is downloaded and no macOS tool runs.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { adoptFound, appcastPlan, appsOneFolderDown, entries, hiddenPkgs, isUninstaller, pkgsOneFolderDown, rankPackageApps, enclosureKind, githubRedirectNote, movedRepo, proposedTagPrefix, proposeLeading, pickPackageApp, systemUserData, cleanUp, formatOf } from "./draft.ts";
import type { Recipe } from "./recipe.ts";
import { distributionLocation, installTarget, packageApp, packageBundle, packageReceipts, packageTool, receiptMatches, toolRemovalPlan, toolRequirement, packageInfoAppName, packageInstallLocation, packedApp, payloadBundles } from "./verify.ts";

const tree = (files: Record<string, string>): string => {
  const root = mkdtempSync(join(tmpdir(), "draft-rules-"));
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), body);
  }
  return root;
};
const pkgInfo = (location: string) => `<?xml version="1.0"?>\n<pkg-info format-version="2" identifier="org.x.pkg" version="1" install-location="${location}" auth="root"></pkg-info>`;

test("the kind of file an appcast offers, from its enclosure's extension", () => {
  assert.equal(enclosureKind("https://x.example/Dia-1.60.1-92169.zip"), "zip");
  assert.equal(enclosureKind("https://x.example/A.DMG"), "dmg");
  assert.equal(enclosureKind("https://x.example/A.pkg?x=1"), "pkg");
  assert.equal(enclosureKind("https://x.example/A.mpkg"), "pkg");
  for (const e of ["tar.xz", "tar.gz", "tar.bz2", "tgz", "tbz", "tbz2", "txz", "TGZ"]) assert.equal(enclosureKind(`https://x.example/A-3.2.0.${e}?x=1`), "tar", e);
  for (const u of ["https://x.example/A.delta", "https://x.example/A.tar", "https://x.example/A.tar.zst", "https://x.example/download", "https://x.example/A.zip.sig", "not a url"]) assert.equal(enclosureKind(u), "other", u);
});

test("what a draft does when the appcast's file differs from the requested download", () => {
  assert.equal(appcastPlan("dmg", "dmg", true), "same");
  assert.equal(appcastPlan("zip", "zip", false), "same");
  assert.equal(appcastPlan("zip", "dmg", false), "zip");
  assert.equal(appcastPlan("zip", "pkg", true), "zip");
  // No install format: keep the requested link when it is a "latest" link, otherwise a person decides.
  assert.equal(appcastPlan("other", "dmg", true), "fixed");
  // A tar archive in the feed of an app with a dmg is often only its update archive.
  assert.equal(appcastPlan("tar", "tar", false), "same");
  assert.equal(appcastPlan("tar", "dmg", true), "fixed");
  assert.equal(appcastPlan("tar", "dmg", false), "review");
  assert.equal(appcastPlan("other", "dmg", false), "review");
  assert.equal(appcastPlan("pkg", "dmg", true), "fixed");
  assert.equal(appcastPlan("dmg", "pkg", false), "review");
});

test("a GitHub repository that moved, or has no release, is told to the reviewer", () => {
  assert.equal(githubRedirectNote("https://github.com/o/r/releases/tag/v1.0", "o/r"), null);
  assert.equal(githubRedirectNote("https://github.com/O/R/releases/tag/v1.0", "o/r"), null);
  assert.match(githubRedirectNote("https://github.com/kubernetes-sigs/headlamp/releases/latest", "headlamp-k8s/headlamp")!, /another repository, kubernetes-sigs\/headlamp/);
  assert.match(githubRedirectNote(null, "o/r")!, /no published release/);
  assert.match(githubRedirectNote("https://evil.example/o/r/releases/tag/v1", "o/r")!, /outside its releases/);
});

test("an app one folder down in a disk image, never through a symbolic link", () => {
  const mnt = tree({ "KiCad/KiCad.app/Contents/Info.plist": "", "KiCad/demos/readme.txt": "", ".hidden/Evil.app/Contents/Info.plist": "", "Top.app.txt": "" });
  symlinkSync("/Applications", join(mnt, "Applications"));
  mkdirSync(join(mnt, "Links"));
  symlinkSync(join(mnt, "KiCad/KiCad.app"), join(mnt, "Links/Linked.app"));
  assert.deepEqual(appsOneFolderDown(mnt), ["KiCad/KiCad.app"]);
  assert.deepEqual(appsOneFolderDown(join(mnt, "missing")), []);
});

test("a package one folder down in a disk image, flat or bundle, never through a symbolic link (#367, #368)", () => {
  const mnt = tree({ "Adobe Acrobat/Acrobat Installer.pkg": "", "Jump/Old.pkg/Contents/Info.plist": "", "Jump/readme.txt": "", ".hidden/Evil.pkg": "", "Top.pkg": "", "X.app/Contents/Inner.pkg": "" });
  mkdirSync(join(mnt, "Links"));
  symlinkSync(join(mnt, "Adobe Acrobat/Acrobat Installer.pkg"), join(mnt, "Links/Linked.pkg"));
  assert.deepEqual(pkgsOneFolderDown(mnt), ["Adobe Acrobat/Acrobat Installer.pkg", "Jump/Old.pkg"]);
  assert.deepEqual(pkgsOneFolderDown(join(mnt, "missing")), []);
});

test("an uninstaller beside the installer is never the app a draft takes (GPG Suite, #544)", () => {
  // GPG Suite 2023.3's disk image: Install.pkg and Uninstall.app at its top.
  const mnt = tree({ "Install.pkg": "", "Uninstall.app/Contents/Info.plist": "", "GPGSuite-dmg.png": "", ".VolumeIcon.icns": "" });
  assert.deepEqual(entries(mnt, ".app"), []);
  assert.deepEqual(entries(mnt, ".pkg"), ["Install.pkg"]);
  const nested = tree({ "Foo/Foo.app/Contents/Info.plist": "", "Foo/Foo Uninstaller.app/Contents/Info.plist": "", "Bar/Uninstall Bar.pkg": "", "Bar/Bar.pkg": "" });
  assert.deepEqual(appsOneFolderDown(nested), ["Foo/Foo.app"]);
  assert.deepEqual(pkgsOneFolderDown(nested), ["Bar/Bar.pkg"]);
  for (const n of ["Uninstall.app", "Foo Uninstaller.app", "UninstallFoo.pkg", "x/uninstall.app"]) assert.ok(isUninstaller(n), n);
  for (const n of ["Install.pkg", "GPG Keychain.app", "Installer.app"]) assert.ok(!isUninstaller(n), n);
});

test("a package hidden at the top of a disk image, as a last resort (Jump Desktop Connect, #368)", () => {
  const mnt = tree({ ".jdc.sparkle_guided.pkg": "", ".DS_Store": "", ".background/bg.png": "", "Visible.pkg.txt": "" });
  mkdirSync(join(mnt, ".Old.pkg"));
  symlinkSync("/tmp/x.pkg", join(mnt, ".Linked.pkg"));
  assert.deepEqual(hiddenPkgs(mnt), [".Old.pkg", ".jdc.sparkle_guided.pkg"]);
  assert.deepEqual(hiddenPkgs(join(mnt, "missing")), []);
});

test("an app the package ships packed, unpacked by its scripts on install (Acrobat Reader, #187)", () => {
  // Acrobat Reader's application.pkg: Reader.app with Contents/MacOS.7z instead of Contents/MacOS, and a PackageInfo that
  // names the installed bundle "Adobe Acrobat Reader.app".
  const pkg = tree({
    "application.pkg/Payload/Reader.app/Contents/Info.plist": "",
    "application.pkg/Payload/Reader.app/Contents/MacOS.7z": "",
    "application.pkg/PackageInfo": '<pkg-info install-location="/Applications" identifier="com.adobe.acrobat.DC.reader.app.pkg.MUI"><bundle path="./Adobe Acrobat Reader.app" id="com.adobe.Reader" CFBundleShortVersionString="25.001.20937"/><bundle path="./Adobe Acrobat Reader.app/Contents/Helpers/Updater.app" id="com.adobe.Updater"/></pkg-info>',
    "Distribution": "",
    "Whole.app/Contents/Info.plist": "",
    "Whole.app/Contents/MacOS/Whole": "",
  });
  const exe = (name: string | null) => () => name;
  assert.equal(packedApp(join(pkg, "application.pkg/Payload/Reader.app"), exe("AdobeReader")), "AdobeReader");
  assert.equal(packedApp(join(pkg, "Whole.app"), exe("Whole")), null);
  assert.equal(packedApp(join(pkg, "Whole.app"), exe(null)), null);
  assert.equal(packedApp(join(pkg, "Whole.app"), exe("../MacOS.7z")), null);
  assert.equal(packageInfoAppName(pkg, "com.adobe.Reader"), "Adobe Acrobat Reader.app");
  assert.equal(packageInfoAppName(pkg, "com.adobe.Updater"), "Updater.app");
  assert.equal(packageInfoAppName(pkg, "com.example.none"), null);
  assert.equal(packageInfoAppName(join(pkg, "missing"), "com.adobe.Reader"), null);
});

test("install paths from a package's install-location: /Applications, at most two folders down", () => {
  assert.equal(packageInstallLocation(pkgInfo("/Applications/OpenVPN Connect/OpenVPN Connect.app")), "/Applications/OpenVPN Connect/OpenVPN Connect.app");
  // OpenVPN Connect 3.9: the scripts move the app out of tmp/ afterwards.
  assert.equal(packageInstallLocation(pkgInfo("/Applications/OpenVPN Connect/tmp/OpenVPN Connect.app")), "/Applications/OpenVPN Connect/tmp/OpenVPN Connect.app");
  assert.equal(packageInstallLocation(pkgInfo("/Applications/A &amp; B.app")), "/Applications/A & B.app");
  assert.equal(packageInstallLocation("<pkg-info install-location='/Applications/X.app'/>"), "/Applications/X.app");
  for (const loc of ["/", "/Applications", "/Applications/", "/Library/X.app", "/Applications/a/b/c/X.app", "/Applications/../X.app", "/Applications/a/../X.app", "/Applications/a/./X.app",
    "/Applications/a.app/b/X.app", "/Applications/a/b.app/X.app", "/Applications/.hidden/X.app", "/Applications/a/.tmp/X.app", "/Applications/a//X.app", "/Applications/a/b/..", "/Applications/./X.app", "/Applications/X", "/Applications/X.app/",
    "/Applications/*.app", "/Applications/X&#10;.app", "/Applications//X.app", "/Applications/.app", "Applications/X.app", "/Applications/ X.app"]) {
    assert.equal(packageInstallLocation(pkgInfo(loc)), null, loc);
  }
  assert.equal(packageInstallLocation("<pkg-info identifier='x'/>"), null);
});

test("rule P: a payload that is the bundle itself, in a distribution or a flat component package", () => {
  const dist = tree({
    "Distribution": "",
    "openvpn.pkg/PackageInfo": pkgInfo("/Applications/OpenVPN Connect/OpenVPN Connect.app"),
    "openvpn.pkg/Payload/Contents/Info.plist": "",
    "openvpn.pkg/Payload/Contents/Frameworks/Helper (GPU).app/Contents/Info.plist": "",
    "other.pkg/PackageInfo": pkgInfo("/Library/X"),
    "other.pkg/Payload/Library/LaunchDaemons/x.plist": "",
  });
  assert.deepEqual(payloadBundles(dist).map((b) => b.location), ["/Applications/OpenVPN Connect/OpenVPN Connect.app"]);
  const flat = tree({ PackageInfo: pkgInfo("/Applications/X.app"), "Payload/Contents/Info.plist": "" });
  assert.deepEqual(payloadBundles(flat).map((b) => b.location), ["/Applications/X.app"]);
  // A payload, Contents or Info.plist that is a symbolic link is not used.
  const linked = tree({ "a.pkg/PackageInfo": pkgInfo("/Applications/X.app"), "real/Contents/Info.plist": "" });
  symlinkSync(join(linked, "real"), join(linked, "a.pkg/Payload"));
  assert.deepEqual(payloadBundles(linked), []);
  const linkedPlist = tree({ "a.pkg/PackageInfo": pkgInfo("/Applications/X.app"), "a.pkg/Payload/Contents/x": "", "elsewhere.plist": "" });
  symlinkSync(join(linkedPlist, "elsewhere.plist"), join(linkedPlist, "a.pkg/Payload/Contents/Info.plist"));
  assert.deepEqual(payloadBundles(linkedPlist), []);
  // Two folders down (OpenVPN Connect 3.9) is recognised; three is not.
  const deep = tree({ "org.openvpn.client.pkg/PackageInfo": pkgInfo("/Applications/OpenVPN Connect/tmp/OpenVPN Connect.app"), "org.openvpn.client.pkg/Payload/Contents/Info.plist": "" });
  assert.deepEqual(payloadBundles(deep).map((b) => b.location), ["/Applications/OpenVPN Connect/tmp/OpenVPN Connect.app"]);
  assert.deepEqual(payloadBundles(tree({ "a.pkg/PackageInfo": pkgInfo("/Applications/a/b/c/X.app"), "a.pkg/Payload/Contents/Info.plist": "" })), []);
  // A symbolic link for Contents is not used either.
  const linkedContents = tree({ "a.pkg/PackageInfo": pkgInfo("/Applications/X.app"), "a.pkg/Payload/x": "", "real/Info.plist": "" });
  symlinkSync(join(linkedContents, "real"), join(linkedContents, "a.pkg/Payload/Contents"));
  assert.deepEqual(payloadBundles(linkedContents), []);
  // A payload bundle with an install-location outside /Applications is not used.
  assert.deepEqual(payloadBundles(tree({ "a.pkg/PackageInfo": pkgInfo("/Library/Filesystems/x.fs"), "a.pkg/Payload/Contents/Info.plist": "" })), []);
});

test("rule P in the check: a fallback only, and only with the recipe's bundle ID", () => {
  const ids: Record<string, string> = {};
  const bundleIdOf = (app: string) => ids[app.slice(app.lastIndexOf(".pkg/") + 5)] ?? null;
  const make = () =>
    tree({
      "openvpn.pkg/PackageInfo": pkgInfo("/Applications/OpenVPN Connect/OpenVPN Connect.app"),
      "openvpn.pkg/Payload/Contents/Info.plist": "",
      "openvpn.pkg/Payload/Contents/Frameworks/Helper.app/Contents/Info.plist": "",
    });
  ids["Payload"] = "org.openvpn.client.app";
  ids["Payload/Contents/Frameworks/Helper.app"] = "org.openvpn.client.helper";
  // The helper is a *.app but has another bundle ID; the payload itself is the app, renamed to its installed name.
  const a = make();
  const found = packageApp(a, "org.openvpn.client.app", bundleIdOf);
  assert.deepEqual(found, { app: join(a, "openvpn.pkg/OpenVPN Connect.app"), location: "/Applications/OpenVPN Connect/OpenVPN Connect.app" });
  assert.ok(existsSync(join(a, "openvpn.pkg/OpenVPN Connect.app/Contents/Info.plist")) && !existsSync(join(a, "openvpn.pkg/Payload")));
  // A payload bundle with the wrong bundle ID is never taken.
  const b = make();
  assert.equal(packageApp(b, "org.openvpn.other", bundleIdOf), null);
  assert.ok(existsSync(join(b, "openvpn.pkg/Payload")), "nothing renamed");
  // OpenVPN Connect 3.9: install-location in a tmp folder. The payload is taken by bundle ID and named after the
  // install-location; the install test still looks at installTarget(r), from uninstall.remove.
  const d = tree({ "org.openvpn.client.pkg/PackageInfo": pkgInfo("/Applications/OpenVPN Connect/tmp/OpenVPN Connect.app"), "org.openvpn.client.pkg/Payload/Contents/Info.plist": "" });
  assert.deepEqual(packageApp(d, "org.openvpn.client.app", bundleIdOf), { app: join(d, "org.openvpn.client.pkg/OpenVPN Connect.app"), location: "/Applications/OpenVPN Connect/tmp/OpenVPN Connect.app" });
  const e = tree({ "org.openvpn.client.pkg/PackageInfo": pkgInfo("/Applications/OpenVPN Connect/tmp/OpenVPN Connect.app"), "org.openvpn.client.pkg/Payload/Contents/Info.plist": "" });
  assert.equal(packageApp(e, "org.openvpn.other", bundleIdOf), null);
  const recipe = { name: "OpenVPN Connect", install: { format: "pkg" }, uninstall: { remove: ["/Applications/OpenVPN Connect/OpenVPN Connect.app", "/Applications/OpenVPN Connect/Uninstall OpenVPN Connect.app"] } } as unknown as Recipe;
  assert.equal(installTarget(recipe), "/Applications/OpenVPN Connect/OpenVPN Connect.app");
  // A *.app with the recipe's bundle ID wins: the payload is not looked at.
  const c = make();
  assert.deepEqual(packageApp(c, "org.openvpn.client.helper", bundleIdOf), { app: join(c, "openvpn.pkg/Payload/Contents/Frameworks/Helper.app"), location: null });
});

test("rule P in the draft: a payload bundle wins over its own helpers, not over a separate app", () => {
  const a = tree({
    "openvpn.pkg/PackageInfo": pkgInfo("/Applications/OpenVPN Connect/OpenVPN Connect.app"),
    "openvpn.pkg/Payload/Contents/Info.plist": "",
    "openvpn.pkg/Payload/Contents/Frameworks/Helper (GPU).app/Contents/Info.plist": "",
  });
  assert.deepEqual(pickPackageApp(a), { app: join(a, "openvpn.pkg/OpenVPN Connect.app"), installed: "OpenVPN Connect/OpenVPN Connect.app" });
  const b = tree({
    "app.pkg/PackageInfo": pkgInfo("/"),
    "app.pkg/Payload/Applications/Real.app/Contents/Info.plist": "",
    "tool.pkg/PackageInfo": pkgInfo("/Applications/Tool.app"),
    "tool.pkg/Payload/Contents/Info.plist": "",
  });
  const pb = pickPackageApp(b);
  assert.deepEqual([pb.app, pb.installed], [join(b, "app.pkg/Payload/Applications/Real.app"), "Real.app"]);
  assert.match(pb.review?.[0] ?? "", /more than one app.*not Tool\.app/);
  const deep = tree({ "org.openvpn.client.pkg/PackageInfo": pkgInfo("/Applications/OpenVPN Connect/tmp/OpenVPN Connect.app"), "org.openvpn.client.pkg/Payload/Contents/Info.plist": "" });
  const picked = pickPackageApp(deep);
  assert.equal(picked.installed, "OpenVPN Connect/OpenVPN Connect.app");
  assert.match(picked.review?.[0] ?? "", /two folders down/);
  assert.throws(() => pickPackageApp(tree({ "x.pkg/PackageInfo": pkgInfo("/usr/local/bin"), "x.pkg/Payload/bin/tool": "" })), /no app found/);
});

test("a package with more than one app: the one named like the request, then the one nearest the top (#440, #190, #187)", () => {
  const w = tree({
    "wifiman.pkg/PackageInfo": pkgInfo("/"),
    "wifiman.pkg/Payload/Library/WiFiman/WiFiman Companion.app/Contents/Info.plist": "",
    "wifiman.pkg/Payload/Applications/WiFiman Desktop.app/Contents/Info.plist": "",
  });
  const picked = pickPackageApp(w, "WiFiman Desktop");
  assert.equal(picked.app, join(w, "wifiman.pkg/Payload/Applications/WiFiman Desktop.app"));
  assert.equal(picked.installed, "WiFiman Desktop.app");
  assert.match(picked.review?.[0] ?? "", /more than one app.*WiFiman Companion\.app/);
  // Without a name the app nearest the top of its payload wins.
  assert.equal(pickPackageApp(w).app, join(w, "wifiman.pkg/Payload/Applications/WiFiman Desktop.app"));
  // WiFiman as it is (run 50075930911): the app is a payload that is itself the bundle, the companion a real .app.
  const real = tree({
    "WiFimanNetworkHelper.pkg/PackageInfo": pkgInfo("/"),
    "WiFimanNetworkHelper.pkg/Payload/WiFiman Companion.app/Contents/Info.plist": "",
    "ui.wifiman.com.pkg/PackageInfo": pkgInfo("/Applications/WiFiman Desktop.app"),
    "ui.wifiman.com.pkg/Payload/Contents/Info.plist": "",
  });
  const p2 = pickPackageApp(real, "WiFiman Desktop");
  assert.deepEqual([p2.app, p2.installed], [join(real, "ui.wifiman.com.pkg/WiFiman Desktop.app"), "WiFiman Desktop.app"]);
  assert.match(p2.review?.[0] ?? "", /took WiFiman Desktop\.app, not WiFiman Companion\.app/);
  const x = "/x";
  const apps = [`${x}/a.pkg/Payload/Applications/Microsoft Remote Help.app`, `${x}/b.pkg/Payload/Applications/Windows App.app`, `${x}/c.pkg/Payload/Applications/Adobe Acrobat Reader.app`];
  assert.equal(rankPackageApps(apps, x, "Windows App")[0], apps[1]);
  assert.equal(rankPackageApps(apps, x, "acrobat-reader")[0], apps[2]);
  assert.deepEqual(rankPackageApps(apps, x, "Something else"), apps);
  assert.deepEqual(rankPackageApps(apps, x), apps);
});

test("rule F: install.app with one folder installs into that folder; everything else as before", () => {
  const r = (app: string | undefined, remove?: string[]) => ({ name: "X", install: { format: "dmg", ...(app ? { app } : {}) }, ...(remove ? { uninstall: { remove } } : {}) }) as unknown as Recipe;
  assert.equal(installTarget(r("KiCad/KiCad.app")), "/Applications/KiCad/KiCad.app");
  assert.equal(installTarget(r("KiCad/KiCad.app", ["/Applications/KiCad.app"])), "/Applications/KiCad/KiCad.app");
  assert.equal(installTarget(r("X.app")), "/Applications/X.app");
  assert.equal(installTarget(r("X.app", ["/Applications/Utilities/X.app"])), "/Applications/Utilities/X.app");
  assert.equal(installTarget(r(undefined, ["/Applications/OpenVPN Connect/OpenVPN Connect.app"])), "/Applications/OpenVPN Connect/OpenVPN Connect.app");
  assert.equal(installTarget(r(undefined)), "/Applications/X.app");
  assert.equal(installTarget(r("a/b/X.app")), "/Applications/X.app");
  assert.equal(installTarget(r(".hidden/X.app")), "/Applications/X.app");
  assert.equal(installTarget(r("Outer.app/X.app")), "/Applications/X.app");
  // The uninstall path counts only for the same app and at most one good folder down, as on the Mac.
  assert.equal(installTarget(r("X.app", ["/Applications/Other/Y.app"])), "/Applications/X.app");
  assert.equal(installTarget(r("X.app", ["/Applications/a/b/X.app"])), "/Applications/X.app");
  assert.equal(installTarget(r("X.app", ["/Applications/.hidden/X.app"])), "/Applications/X.app");
  assert.equal(installTarget(r(undefined, ["/Applications/Outer.app/X.app"])), "/Applications/X.app");
  assert.equal(installTarget(r(undefined, ["/Applications/Utilities/XQuartz.app"])), "/Applications/Utilities/XQuartz.app");
  // An installer kind with a fixed place puts the app there, three folders down; other recipes stay at one folder.
  const cc = { name: "Adobe Creative Cloud", install: { format: "dmg", installer: { app: "Install.app", kind: "adobe-creative-cloud" } }, uninstall: { remove: ["/Applications/Utilities/Adobe Creative Cloud/ACC/Creative Cloud.app"] } } as unknown as Recipe;
  assert.equal(installTarget(cc), "/Applications/Utilities/Adobe Creative Cloud/ACC/Creative Cloud.app");
  assert.equal(installTarget(r(undefined, ["/Applications/Utilities/Adobe Creative Cloud/ACC/Creative Cloud.app"])), "/Applications/X.app");
});

test("a draft takes the receipts, launchd jobs and app place the install test saw into its uninstall data", () => {
  const uninstall: Record<string, unknown> = { quit: ["com.x.app"], remove: ["/Applications/X.app"], remove_user_data: ["~/Library/Preferences/com.x.app.plist"] };
  const result = {
    flags: [
      "new recipe, drafted from an app request",
      "uninstall.remove path does not exist after install: /Applications/X.app",
      "the install added package receipt com.x.pkg, which is not in uninstall.pkgutil",
      "the install added launchd job com.x.updater, which is not in uninstall.launchd",
    ],
    notes: [] as string[],
  };
  const review = adoptFound(uninstall, { pkgutil: ["com.x.pkg"], launchd: ["com.x.updater"], apps: ["/Applications/X Suite/X.app"] }, result);
  assert.deepEqual(uninstall, {
    quit: ["com.x.app"],
    remove: ["/Applications/X Suite/X.app"],
    launchd: ["com.x.updater"],
    pkgutil: ["com.x.pkg"],
    remove_user_data: ["~/Library/Preferences/com.x.app.plist"],
  });
  assert.deepEqual(Object.keys(uninstall), ["quit", "remove", "launchd", "pkgutil", "remove_user_data"]);
  assert.deepEqual(result.flags, ["new recipe, drafted from an app request"]);
  assert.equal(review.length, 3);
});

test("what the recipe already has stays, and nothing changes without findings", () => {
  const uninstall: Record<string, unknown> = { quit: ["com.x.app"], remove: ["/Applications/X.app"], pkgutil: ["com.x.pkg"] };
  const result = { flags: ["a flag"], notes: [] as string[] };
  assert.deepEqual(adoptFound(uninstall, { pkgutil: ["com.x.pkg"], launchd: [], apps: [] }, result), []);
  assert.deepEqual(uninstall, { quit: ["com.x.app"], remove: ["/Applications/X.app"], pkgutil: ["com.x.pkg"] });
  assert.deepEqual(result.flags, ["a flag"]);
});

test("a remove path that does exist is kept, even when the install test found the app", () => {
  const uninstall: Record<string, unknown> = { remove: ["/Applications/X.app"] };
  const result = { flags: [] as string[], notes: [] as string[] };
  adoptFound(uninstall, { pkgutil: [], launchd: [], apps: ["/Applications/X.app"] }, result);
  assert.deepEqual(uninstall.remove, ["/Applications/X.app"]);
});

test("user data a draft proposes is only what macOS names after the bundle ID", () => {
  assert.deepEqual(systemUserData("com.x.app", false), [
    "~/Library/Caches/com.x.app",
    "~/Library/HTTPStorages/com.x.app",
    "~/Library/Preferences/com.x.app.plist",
    "~/Library/Saved Application State/com.x.app.savedState",
  ]);
  assert.equal(systemUserData("com.x.app", true)[0], "~/Library/Containers/com.x.app");
});

test("a work folder that cannot be removed is a note, never the draft's error (#367, #368)", () => {
  const d = { review: [] as string[] };
  cleanUp("/tmp/draft-x", d, () => {
    throw Object.assign(new Error("ENOTEMPTY: directory not empty, rmdir '/tmp/draft-x/mnt'"), { code: "ENOTEMPTY" });
  });
  assert.equal(d.review.length, 1);
  assert.match(d.review[0]!, /could not be removed .*ENOTEMPTY.*does not affect the draft/);
  const ok = { review: [] as string[] };
  let removed = "";
  cleanUp("/tmp/draft-y", ok, (p) => void (removed = p));
  assert.equal(removed, "/tmp/draft-y");
  assert.deepEqual(ok.review, []);
});

test("the format is read from the first four bytes only, so a download over 2 GiB is fine (#432, #286)", () => {
  const dir = mkdtempSync(join(tmpdir(), "fmt-"));
  const f = (name: string, head: string) => {
    const p = join(dir, name);
    writeFileSync(p, Buffer.concat([Buffer.from(head, "latin1"), Buffer.alloc(16)]));
    return p;
  };
  assert.equal(formatOf(f("a", "PK\u0003\u0004")), "zip");
  assert.equal(formatOf(f("b", "xar!")), "pkg");
  assert.equal(formatOf(f("c", "koly")), "dmg");
  assert.equal(formatOf(f("d", "")), "dmg");
  for (const head of ["\x1f\x8b\x08", "BZh91AY", "\xfd7zXZ\x00"]) {
    assert.equal(formatOf(f("e", head)), "tar");
    // A dmg can start with a bzip2 or xz block: the "koly" block at its end says what it is.
    const dmg = join(dir, "f");
    writeFileSync(dmg, Buffer.concat([Buffer.from(head, "latin1"), Buffer.alloc(1000), Buffer.from("koly"), Buffer.alloc(508)]));
    assert.equal(formatOf(dmg), "dmg");
  }
});

test("a package without an app whose payload is the bundle itself (Oracle and Azul JDKs)", () => {
  const jdk = "/Library/Java/JavaVirtualMachines/jdk-27.jdk";
  const ids: Record<string, string> = {};
  const bundleIdOf = (b: string) => ids[b.slice(b.lastIndexOf(".pkg/") + 5)] ?? null;
  const make = (location = jdk) => tree({ "jdk.pkg/PackageInfo": pkgInfo(location), "jdk.pkg/Payload/Contents/Info.plist": "", "jdk.pkg/Payload/Contents/Home/bin/java": "" });
  ids["Payload"] = "com.oracle.java.jdk";
  // Taken only when the install-location is install.bundle and the bundle ID matches, renamed to its installed name.
  const a = make();
  assert.deepEqual(packageBundle(a, jdk, "com.oracle.java.jdk", bundleIdOf), { bundles: [join(a, "jdk.pkg/jdk-27.jdk")], location: jdk });
  const b = make();
  assert.deepEqual(packageBundle(b, jdk, "com.oracle.other", bundleIdOf), { bundles: [], location: null });
  assert.ok(existsSync(join(b, "jdk.pkg/Payload")), "nothing renamed");
  const c = make("/Library/Java/JavaVirtualMachines/jdk-26.jdk");
  assert.deepEqual(packageBundle(c, jdk, "com.oracle.java.jdk", bundleIdOf), { bundles: [], location: null });
  // A folder named like install.bundle wins: the payload is not looked at.
  const d = tree({ "x.pkg/PackageInfo": pkgInfo("/"), "x.pkg/Payload/Library/Java/JavaVirtualMachines/jdk-27.jdk/Contents/Info.plist": "" });
  ids["Payload/Library/Java/JavaVirtualMachines/jdk-27.jdk"] = "com.oracle.java.jdk";
  assert.deepEqual(packageBundle(d, jdk, "com.oracle.java.jdk", bundleIdOf), { bundles: [join(d, "x.pkg/Payload/Library/Java/JavaVirtualMachines/jdk-27.jdk")], location: null });
});

test("a tool in an expanded package: its receipt, where it installs, and its program in the payload", () => {
  assert.ok(receiptMatches("com.x.op", "com.x.op") && !receiptMatches("com.x.op2", "com.x.op"));
  assert.ok(receiptMatches("org.x.core.1.2.9", "org.x.core.*") && !receiptMatches("org.x.core.", "org.x.core.*") && !receiptMatches("org.y.core.1", "org.x.core.*"));
  assert.equal(distributionLocation(`<choice id="a" customLocation="/usr/local/bin" title="x"/>`), "/usr/local/bin");
  assert.equal(distributionLocation(`<choice id="a"/>`), null);
  const op = { install: { format: "pkg", receipt: "com.x.op", binary: "/usr/local/bin/op" } } as unknown as Recipe;
  // 1Password CLI: no install-location, the Distribution's customLocation says where.
  const a = tree({ Distribution: `<installer-gui-script><choice customLocation="/usr/local/bin"/></installer-gui-script>`, "op.pkg/PackageInfo": `<pkg-info identifier="com.x.op" version="2.44.0" auth="root"/>`, "op.pkg/Payload/op": "" });
  assert.deepEqual(packageReceipts(a).map((p) => [p.id, p.version, p.location]), [["com.x.op", "2.44.0", "/usr/local/bin"]]);
  assert.deepEqual(packageTool(a, op), { receipt: packageReceipts(a)[0], binary: join(a, "op.pkg/Payload/op") });
  // AWS CLI: customLocation /usr/local, the program in the tool's own folder.
  const aws = { install: { format: "pkg", receipt: "com.x.cli2", binary: "/usr/local/x-cli/x" } } as unknown as Recipe;
  const b = tree({ Distribution: `<x customLocation="/usr/local"/>`, "x.pkg/PackageInfo": `<pkg-info identifier="com.x.cli2" version="2.44.6"/>`, "x.pkg/Payload/x-cli/x": "" });
  assert.ok(!("error" in packageTool(b, aws)));
  // A flat component installed at /, with the path in the payload (GitHub CLI's layout).
  const c = tree({ PackageInfo: pkgInfo("/").replace('identifier="org.x.pkg"', 'identifier="com.x.op"'), "Payload/usr/local/bin/op": "" });
  assert.ok(!("error" in packageTool(c, op)));
  // No receipt, two receipts, the program elsewhere, or the program a symbolic link: refused.
  assert.match((packageTool(a, { install: { ...op.install, receipt: "com.x.other" } } as unknown as Recipe) as { error: string }).error, /0 package receipts fit/);
  const two = tree({ "a.pkg/PackageInfo": `<pkg-info identifier="org.x.core.1" version="1"/>`, "b.pkg/PackageInfo": `<pkg-info identifier="org.x.core.2" version="2"/>` });
  assert.match((packageTool(two, { install: { ...op.install, receipt: "org.x.core.*" } } as unknown as Recipe) as { error: string }).error, /2 package receipts fit/);
  assert.match((packageTool(a, { install: { ...op.install, binary: "/usr/local/x/op" } } as unknown as Recipe) as { error: string }).error, /not below the package's install location/);
  const linked = tree({ Distribution: `<x customLocation="/usr/local/bin"/>`, "op.pkg/PackageInfo": `<pkg-info identifier="com.x.op" version="1"/>`, "real/op": "" });
  mkdirSync(join(linked, "op.pkg/Payload"));
  symlinkSync(join(linked, "real/op"), join(linked, "op.pkg/Payload/op"));
  assert.match((packageTool(linked, op) as { error: string }).error, /not a file/);
  // The requirement, with and without a signing identifier; the install target is the program.
  assert.equal(toolRequirement({ team_id: "ABCDE12345", install: { binary_identifier: "com.x.op" } } as unknown as Recipe), 'anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "ABCDE12345" and identifier "com.x.op"');
  assert.ok(!toolRequirement({ team_id: "ABCDE12345", install: {} } as unknown as Recipe).includes("identifier \""));
  assert.equal(installTarget({ name: "X", install: { format: "pkg", receipt: "com.x.op", binary: "/usr/local/bin/op" } } as unknown as Recipe), "/usr/local/bin/op");
});

test("option A: which files of a tool's receipt a reader removes", () => {
  const files = ["/usr/local/x-cli/x", "/usr/local/x-cli/lib/a.so", "/usr/local/bin/x", "/usr/local/bin/sub/y", "/usr/local/share/man/man1/x.1", "/usr/local/share/zsh/site-functions/_x", "/usr/local/lib/libshared.dylib", "/Library/X/y", "/usr/local/x-cli2/z", "/usr/local/x-cli/shared.txt"];
  const plan = toolRemovalPlan(files, "/usr/local/x-cli", (f) => (f.endsWith("shared.txt") ? ["com.other"] : []));
  assert.deepEqual(plan.remove, ["/usr/local/x-cli/x", "/usr/local/x-cli/lib/a.so", "/usr/local/bin/x", "/usr/local/share/man/man1/x.1", "/usr/local/share/zsh/site-functions/_x"]);
  assert.deepEqual(plan.keep.map((k) => k.file), ["/usr/local/bin/sub/y", "/usr/local/lib/libshared.dylib", "/Library/X/y", "/usr/local/x-cli2/z", "/usr/local/x-cli/shared.txt"]);
  assert.match(plan.keep.at(-1)!.why, /also in receipt com.other/);
  // A tool in /usr/local/bin has no own folder: only its file there and the shared places.
  assert.deepEqual(toolRemovalPlan(["/usr/local/bin/op", "/usr/local/op/x"], "", () => []).remove, ["/usr/local/bin/op"]);
});

test("a draft follows a moved GitHub repository and proposes a tag prefix only for fixed text before the app's version", () => {
  // Renamed repositories from app requests on 28 December 2026: GitHub redirects the old name to the new one.
  assert.equal(movedRepo("https://github.com/MacPacker/MacPacker/releases/tag/v1.4.0", "sarensw/MacPacker"), "MacPacker/MacPacker");
  assert.equal(movedRepo("https://github.com/portfolio-performance/portfolio/releases/tag/0.91.0", "buchen/portfolio"), "portfolio-performance/portfolio");
  assert.equal(movedRepo("https://github.com/o/r/releases/tag/v1", "O/R"), null);
  assert.equal(movedRepo(null, "o/r"), null);
  assert.equal(movedRepo("https://github.com/x/y/releases", "o/r"), null);
  assert.equal(movedRepo("https://evil.example/x/y/releases/tag/v1", "o/r"), null);
  // A renamed repository: GitHub sends the same path under the new name.
  assert.equal(movedRepo("https://github.com/MacPacker/MacPacker/releases/latest", "sarensw/MacPacker"), "MacPacker/MacPacker");
  assert.equal(movedRepo("https://github.com/o/r/releases/latest", "o/r"), null);
  assert.equal(proposedTagPrefix("Version-3.14.1", "3.14.1"), "Version-");
  assert.equal(proposedTagPrefix("desktop-v0.9.29", "0.9.29"), "desktop-");
  assert.equal(proposedTagPrefix("prod-app-v5.5.13", "5.5.13"), "prod-app-");
  assert.equal(proposedTagPrefix("nod-v0.11.3", "0.11.3"), "nod-");
  assert.equal(proposedTagPrefix("core@13.5.0", "13.5.0"), "core@");
  // A build number in the text changes with every release: no prefix.
  assert.equal(proposedTagPrefix("processing-1436-4.5.8", "4.5.8"), null);
  // A newer release than the requested download: the version at the end of the tag, with as many parts as the app's.
  assert.equal(proposedTagPrefix("desktop-v0.10.1", "0.9.29"), "desktop-");
  assert.equal(proposedTagPrefix("desktop-v0.10", "0.9.29"), null);
  assert.equal(proposedTagPrefix("processing-1436-4.5.9", "4.5.8"), null);
  // No separator, or nothing before it.
  assert.equal(proposedTagPrefix("release3.1", "3.1"), null);
  assert.equal(proposedTagPrefix("v3.1", "3.1"), null);
  assert.equal(proposedTagPrefix("3.1", "3.1"), null);
  assert.equal(proposedTagPrefix("a/b-1.0", "1.0"), null);
  assert.equal(proposedTagPrefix("x-1.0", null), null);
});

test("a draft proposes version_number: leading only for a version with a number at its start that a reader cannot compare", () => {
  const draft = () => ({ id: "x", name: "X", description: "REVIEW", category: "REVIEW", install: {} }) as Record<string, unknown>;
  // Versions from app requests on 28 December 2026 (Unclutter, Hubstaff, Qobuz, Hue Sync, Adobe DNG Converter, macOS InstantView).
  for (const [said, lead] of [["2.3.0d", "2.3.0"], ["1.9.10-984740bc", "1.9.10"], ["8.4.0-b027", "8.4.0"], ["1.13.1fc83", "1.13.1"], ["19.1 (2837)", "19.1"], ["4.8 R0004", "4.8"]]) {
    const r = draft();
    assert.match(proposeLeading(r, said)!, new RegExp(`so ${lead.replaceAll(".", "\\.")} counts`), said);
    assert.deepEqual(Object.keys(r), ["id", "name", "description", "category", "version_number", "install"], said);
  }
  const keyed = { id: "x", category: "REVIEW", version_key: "CFBundleVersion", install: {} } as Record<string, unknown>;
  proposeLeading(keyed, "7.0.0-51543-release");
  assert.deepEqual(Object.keys(keyed), ["id", "category", "version_key", "version_number", "install"]);
  // Comparable already, no number at the start, two numbers with a space between (no leading rule fits), or already settled.
  for (const said of ["2.3.0", "beta", "19.1 2837", null]) {
    const r = draft();
    assert.equal(proposeLeading(r, said), null, String(said));
    assert.equal(r.version_number, undefined);
  }
  assert.equal(proposeLeading({ ...draft(), version_build: "suffix" }, "2.3.0d"), null);
});
