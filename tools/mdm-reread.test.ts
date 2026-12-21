// Reading the privacy of an app's code again on Linux (tools/mdm-reread.ts). The unpacking tests need 7-Zip and are
// skipped without it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DETECTOR, FULL_DETECTOR, type MdmEntry } from "./mdm.ts";
import { extract, innerKind, locate, payloadRootsIn, reread, sevenZipVersion, skipReason, unpack } from "./mdm-reread.ts";
import type { Recipe } from "./recipe.ts";

const SZ = ["7zz", "7z"].find((p) => spawnSync(p, ["i"], { stdio: "ignore" }).status === 0);
const MACHO = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 7, 0, 0, 1]);
const SHA = "ab".repeat(32);

function facts(analysed: Partial<NonNullable<MdmEntry["analysed"]>> = {}): MdmEntry {
  return {
    id: "foo",
    status: "analysed",
    analysed: { version: "1.0", at: "2026-12-01T10:00:00Z", source_sha256: SHA, method: "install", detector: FULL_DETECTOR, platform: "macos", ...analysed },
    declared_privacy: ["Bluetooth"],
    detected_privacy: [{ service: "ScreenCapture", level: "used", evidence: ["Contents/MacOS/Foo: SCStream"] }],
    notifications: false,
    advice: [],
  } as MdmEntry;
}

/** A small app bundle: an XML Info.plist and a Mach-O main executable that names the given APIs. */
function app(dir: string, names: string[]): string {
  const a = join(dir, "Foo.app");
  mkdirSync(join(a, "Contents/MacOS"), { recursive: true });
  writeFileSync(join(a, "Contents/Info.plist"), `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key>\n<string>com.example.foo</string></dict></plist>`);
  writeFileSync(join(a, "Contents/MacOS/Foo"), Buffer.concat([MACHO, Buffer.from(`\0${names.join("\0")}\0`, "latin1")]));
  return a;
}

test("what a file inside an unpacked download still is", () => {
  assert.equal(innerKind("Foo.pkg", Buffer.from("xar!\0\x1c")), "xar");
  assert.equal(innerKind("Payload", Buffer.from([0x1f, 0x8b, 8, 0])), "payload");
  for (const n of ["4.apfs", "0.Whole_Disk", "2.hfs", "3.Apple_HFS", "1.disk image"]) assert.equal(innerKind(n, Buffer.from("\0\0\0\0")), "partition", n);
  assert.equal(innerKind("Payload~", Buffer.from("070707")), "archive");
  assert.equal(innerKind("Payload~", Buffer.from([0x1f, 0x8b])), "archive");
  assert.equal(innerKind("Info.plist", Buffer.from("<?xml")), null);
  assert.equal(innerKind("0.MBR", Buffer.from("\0\0\0\0")), null);
});

test("the 7-Zip version comes from its banner", () => {
  assert.equal(sevenZipVersion("\n7-Zip [64] 23.01 : Copyright (c) 1999-2023 Igor Pavlov"), 23);
  assert.equal(sevenZipVersion("7-Zip (z) 25.01 (x64) : Copyright (c) 1999-2025 Igor Pavlov"), 25);
  assert.equal(sevenZipVersion("7-Zip 26.00 (x64) : Copyright"), 26);
  assert.equal(sevenZipVersion("p7zip Version 16.02"), null);
});

test("only facts whose other parts are current and whose file is known are read again", () => {
  assert.equal(skipReason(facts()), DETECTOR > FULL_DETECTOR ? null : "already read with the current detection");
  assert.match(skipReason(facts({ detector: 3 }))!, /before 4: only macOS/);
  assert.match(skipReason(facts({ source_sha256: null }))!, /do not name the file/);
  assert.match(skipReason(facts({ privacy_reread: { at: "2026-12-21T10:00:00Z", detector: DETECTOR, platform: "linux" } }))!, /already read/);
  assert.match(skipReason({ id: "foo", status: "pending" } as MdmEntry)!, /no analysed facts/);
  assert.match(skipReason(null)!, /no analysed facts/);
});

test("a re-read replaces the privacy from the code and keeps what the Info.plist declares, and records when, with which detection and where", () => {
  const dir = mkdtempSync(join(tmpdir(), "reread-"));
  const a = app(dir, ["_OBJC_CLASS_$_CNContactStore", "_CGRequestScreenCaptureAccess"]);
  const before = facts();
  const after = reread(before, a, [], new Date("2026-12-21T10:00:00.123Z"));
  assert.deepEqual(after.detected_privacy!.map((d) => `${d.service} ${d.level} ${d.evidence[0]}`).sort(), [
    "AddressBook used Contents/MacOS/Foo: CNContactStore",
    "ScreenCapture requested Contents/MacOS/Foo: CGRequestScreenCaptureAccess",
  ]);
  assert.deepEqual(after.analysed, { ...before.analysed, privacy_reread: { at: "2026-12-21T10:00:00Z", detector: DETECTOR, platform: "linux" } });
  assert.deepEqual(after.declared_privacy, ["Bluetooth"]);
  assert.deepEqual({ ...after, detected_privacy: undefined, analysed: undefined }, { ...before, detected_privacy: undefined, analysed: undefined });
});

test("a re-read adds the usage descriptions of localized Info.plist files, of the app and of its login items", () => {
  const dir = mkdtempSync(join(tmpdir(), "reread-"));
  const a = app(dir, []);
  mkdirSync(join(a, "Contents/Resources/en.lproj"), { recursive: true });
  writeFileSync(join(a, "Contents/Resources/en.lproj/InfoPlist.strings"), 'NSCameraUsageDescription = "c";\n"NSBluetoothAlwaysUsageDescription" = "b";\n');
  const login = join(a, "Contents/Library/LoginItems/Foo Helper.app");
  mkdirSync(join(login, "Contents/Resources/Base.lproj"), { recursive: true });
  writeFileSync(join(login, "Contents/Resources/Base.lproj/InfoPlist.strings"), '"NSLocalNetworkUsageDescription" = "l";');
  const after = reread(facts(), a, [], new Date("2026-12-21T10:00:00Z"));
  assert.deepEqual(after.declared_privacy, ["Bluetooth", "Camera", "LocalNetwork"]);
});

test("a zip is unpacked and its app found by path and bundle ID; a link 7-Zip will not make is no failure", { skip: !SZ && "7-Zip is not installed" }, () => {
  const src = mkdtempSync(join(tmpdir(), "reread-src-"));
  app(src, ["_OBJC_CLASS_$_AVCaptureVideoDataOutput"]);
  symlinkSync("/Applications", join(src, "Applications"));
  const zip = join(mkdtempSync(join(tmpdir(), "reread-zip-")), "foo.zip");
  assert.equal(spawnSync(SZ!, ["a", "-tzip", "-snl", "-bd", "-bso0", "-bsp0", zip, "Foo.app", "Applications"], { cwd: src }).status, 0);
  const to = join(mkdtempSync(join(tmpdir(), "reread-x-")), "x");
  unpack(zip, to, SZ!);
  assert.ok(existsSync(join(to, "Foo.app/Contents/MacOS/Foo")));
  const r = { id: "foo", bundle_id: "com.example.foo", install: { format: "zip", app: "Foo.app" } } as Recipe;
  const found = locate(r, to);
  assert.deepEqual([found.app, found.roots], [join(to, "Foo.app"), []]);
  assert.throws(() => locate({ ...r, bundle_id: "com.example.other" } as Recipe, to), /no Foo\.app with bundle ID com\.example\.other/);
  // A file that is no archive fails.
  const junk = join(src, "junk.bin");
  writeFileSync(junk, "not an archive");
  assert.equal(extract(SZ!, junk, join(src, "junk")), false);
});

test("package payloads are found with where their component installs them", () => {
  const root = mkdtempSync(join(tmpdir(), "reread-pkg-"));
  mkdirSync(join(root, "Foo.pkg/Payload/Applications"), { recursive: true });
  writeFileSync(join(root, "Foo.pkg/PackageInfo"), `<pkg-info identifier="com.example.foo" install-location="/" version="1"></pkg-info>`);
  mkdirSync(join(root, "Helper.pkg/Payload"), { recursive: true });
  writeFileSync(join(root, "Helper.pkg/PackageInfo"), `<pkg-info identifier="com.example.helper" install-location="/Library/Foo" version="1"></pkg-info>`);
  assert.deepEqual(payloadRootsIn(root), [
    { root: join(root, "Foo.pkg/Payload"), location: "/" },
    { root: join(root, "Helper.pkg/Payload"), location: "/Library/Foo" },
  ]);
});
