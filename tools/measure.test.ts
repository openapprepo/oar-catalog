import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { randomBytes } from "node:crypto";
import { brotliDecompressSync, deflateRawSync, deflateSync, gzipSync } from "node:zlib";
import type { Recipe } from "./recipe.ts";
import { pkgInImage, pkgVersion, plistString, WholeFileNeeded, zipVersion } from "./measure.ts";

const recipe = (install: Partial<Recipe["install"]>): Recipe => ({ id: "x", bundle_id: "com.x.app", install: { format: "zip", version_from: { type: "extract" }, ...install } }) as Recipe;
const reader = (b: Buffer) => async (s: number, e: number) => b.subarray(s, e + 1);
const plist = (v: string) => Buffer.from(`<?xml version="1.0"?><plist><dict><key>CFBundleShortVersionString</key><string>${v}</string><key>CFBundleVersion</key><string>999</string></dict></plist>`);

/** A zip with the given files, each deflated or all stored, with a central directory; `links` are symbolic links. */
function zip(files: Record<string, Buffer>, o: { stored?: boolean; links?: string[] } = {}): Buffer {
  const method = o.stored ? 0 : 8;
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, data] of Object.entries(files)) {
    const n = Buffer.from(name);
    const c = o.stored ? data : deflateRawSync(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(c.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(n.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(c.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(n.length, 28);
    ch.writeUInt16LE(o.links?.includes(name) ? 0xa1ff : 0x81a4, 40);
    ch.writeUInt32LE(offset, 42);
    locals.push(lh, n, c);
    central.push(ch, n);
    offset += 30 + n.length + c.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}

/** A xar archive with a table of contents in the order a real one has: data and extended attributes before the name. */
type XarFile = { path: string[]; data: Buffer; encoding?: "gzip" | "bzip2" | "none" };
function xar(files: XarFile[]): Buffer {
  let heap = Buffer.alloc(0);
  const entry = (f: XarFile, depth: number): string => {
    if (depth < f.path.length - 1) return `<file>${entry(f, depth + 1)}<name>${f.path[depth]}</name></file>`;
    const enc = f.encoding ?? "gzip";
    const c = enc === "gzip" ? deflateSync(f.data) : enc === "bzip2" ? execFileSync("bzip2", ["-c"], { input: f.data }) : f.data;
    const style = { gzip: "application/x-gzip", bzip2: "application/x-bzip2", none: "application/octet-stream" }[enc];
    const at = heap.length;
    heap = Buffer.concat([heap, c]);
    return `<file><ea><name>com.apple.TextEncoding</name><offset>0</offset><length>1</length></ea><data><encoding style="${style}"/><offset>${at}</offset><length>${c.length}</length></data><name>${f.path[depth]}</name></file>`;
  };
  const toc = deflateSync(Buffer.from(`<xar><toc>${files.map((f) => entry(f, 0)).join("")}</toc></xar>`));
  const h = Buffer.alloc(28);
  h.write("xar!", 0, "latin1");
  h.writeUInt16BE(28, 4);
  h.writeBigUInt64BE(BigInt(toc.length), 8);
  return Buffer.concat([h, toc, heap]);
}

test("plistString reads XML and binary property lists", () => {
  assert.equal(plistString(plist("1.2.3"), "CFBundleShortVersionString"), "1.2.3");
  // bplist00: {CFBundleShortVersionString: "4.5"}
  const objects = [Buffer.from([0xd1, 0x01, 0x02]), Buffer.concat([Buffer.from([0x5f, 0x10, 26]), Buffer.from("CFBundleShortVersionString")]), Buffer.concat([Buffer.from([0x53]), Buffer.from("4.5")])];
  const offsets: number[] = [];
  let at = 8;
  for (const o of objects) offsets.push(at), (at += o.length);
  const trailer = Buffer.alloc(32);
  trailer[6] = 1;
  trailer[7] = 1;
  trailer.writeBigUInt64BE(3n, 8);
  trailer.writeBigUInt64BE(0n, 16);
  trailer.writeBigUInt64BE(BigInt(at), 24);
  const b = Buffer.concat([Buffer.from("bplist00"), ...objects, Buffer.from(offsets), trailer]);
  assert.equal(plistString(b, "CFBundleShortVersionString"), "4.5");
});

test("zipVersion finds the recipe's app among others", async () => {
  const z = zip({ "Other.app/Contents/Info.plist": plist("9"), "X.app/Contents/Info.plist": plist("2.0.1"), "X.app/Contents/Frameworks/Y.framework/Info.plist": plist("7") });
  assert.equal(await zipVersion(recipe({ app: "X.app" }), z.length, reader(z)), "2.0.1");
  await assert.rejects(zipVersion(recipe({ app: "Z.app" }), z.length, reader(z)), /not found/);
});

test("zipVersion reads the package install.pkg names in a zip: stored by range, compressed from the whole file", async () => {
  const pkg = xar([{ path: ["App.pkg", "PackageInfo"], data: Buffer.from('<pkg-info><bundle id="com.x.app" CFBundleShortVersionString="6.7" CFBundleVersion="1"/></pkg-info>') }]);
  const files = { "Read me.txt": Buffer.from("hi"), "App 6.7/Install App 6.7.pkg": pkg, "__MACOSX/App 6.7/._Install App 6.7.pkg": Buffer.from("x") };
  const r = recipe({ pkg: "App 6.7/Install App *.pkg" });
  const stored = zip(files, { stored: true });
  assert.equal(await zipVersion(r, stored.length, reader(stored)), "6.7");
  const packed = zip(files);
  await assert.rejects(zipVersion(r, packed.length, reader(packed)), WholeFileNeeded);
  const dir = mkdtempSync(join(tmpdir(), "measure-test-"));
  try {
    assert.equal(await zipVersion(r, packed.length, reader(packed), dir), "6.7");
  } finally {
    rmSync(dir, { recursive: true });
  }
  // None, more than one, a folder and a link: no version.
  await assert.rejects(zipVersion(recipe({ pkg: "Other.pkg" }), stored.length, reader(stored)), /no package file Other\.pkg/);
  const two = zip({ "App 1.0.pkg": pkg, "App 2.0.pkg": pkg }, { stored: true });
  await assert.rejects(zipVersion(recipe({ pkg: "App *.pkg" }), two.length, reader(two)), /2 packages fit/);
  const folder = zip({ "App.pkg/": Buffer.alloc(0), "App.pkg/Contents/Info.plist": plist("1") }, { stored: true });
  await assert.rejects(zipVersion(recipe({ pkg: "App.pkg" }), folder.length, reader(folder)), /no package file/);
  const both = zip({ "App 1.0.pkg": pkg, "App 2.0.pkg/Contents/Info.plist": plist("1") }, { stored: true });
  await assert.rejects(zipVersion(recipe({ pkg: "App *.pkg" }), both.length, reader(both)), /2 packages fit/);
  // Without install.pkg: the only package at the top, whatever its name.
  const only = zip({ "Some Studio(6.7).pkg": pkg, "._Some Studio(6.7).pkg": plist("1"), "__MACOSX/._Some Studio(6.7).pkg": plist("1"), "More/Other.pkg": pkg }, { stored: true });
  assert.equal(await zipVersion(recipe({ format: "zip" }), only.length, reader(only)), "6.7");
  await assert.rejects(zipVersion(recipe({ format: "zip" }), both.length, reader(both)), /2 packages fit at the top/);
  await assert.rejects(zipVersion(recipe({ format: "zip" }), folder.length, reader(folder)), /no package file at the top/);
  const link = zip({ "App.pkg": pkg }, { stored: true, links: ["App.pkg"] });
  await assert.rejects(zipVersion(recipe({ pkg: "App.pkg" }), link.length, reader(link)), /no package file/);
});

test("pkgVersion reads the bundle of the recipe from a component PackageInfo, ignoring extended attributes", async () => {
  const info = (id: string, v: string) => Buffer.from(`<pkg-info><bundle id="${id}" CFBundleShortVersionString="${v}" CFBundleVersion="1"/></pkg-info>`);
  const p = xar([
    { path: ["Plugin.pkg", "PackageInfo"], data: info("com.x.plugin", "1.0") },
    { path: ["App.pkg", "PackageInfo"], data: info("com.x.app", "3.4.5") },
  ]);
  assert.equal(await pkgVersion(recipe({ format: "pkg" }), reader(p)), "3.4.5");
  await assert.rejects(pkgVersion({ ...recipe({ format: "pkg" }), bundle_id: "com.other" } as Recipe, reader(p)), /no bundle com.other/);
});

test("pkgVersion reads a bzip2 PackageInfo, as pkgbuild writes it, and picks the app among other bundles", async () => {
  // The shape of Microsoft Edge Beta's PackageInfo: helpers and an updater with other versions before the app.
  const info = Buffer.from(
    `<pkg-info identifier="com.x.app" version="9.9"><bundle path="./X.app/Contents/Helpers/U.app" id="com.x.updater" CFBundleShortVersionString="3.4.0" CFBundleVersion="1"/>` +
      `<bundle path="./X.app" id="com.x.app" CFBundleShortVersionString="3.4.5" CFBundleVersion="345"/></pkg-info>`,
  );
  const p = xar([
    { path: ["Distribution"], data: Buffer.from("<installer-gui-script/>"), encoding: "bzip2" },
    { path: ["App.pkg", "PackageInfo"], data: info, encoding: "bzip2" },
  ]);
  assert.equal(await pkgVersion(recipe({ format: "pkg" }), reader(p)), "3.4.5");
  const stored = xar([{ path: ["App.pkg", "PackageInfo"], data: info, encoding: "none" }]);
  assert.equal(await pkgVersion(recipe({ format: "pkg" }), reader(stored)), "3.4.5");
});

/** A gzip'd cpio archive in the odc format, as pkgbuild writes a component's Payload. */
function payload(files: Record<string, Buffer>): Buffer {
  const oct = (n: number, w: number) => n.toString(8).padStart(w, "0");
  const entry = (name: string, data: Buffer) => {
    const n = Buffer.from(`${name}\0`);
    const h = `070707${oct(0, 6)}${oct(0, 6)}${oct(0o100644, 6)}${oct(0, 6)}${oct(0, 6)}${oct(1, 6)}${oct(0, 6)}${oct(0, 11)}${oct(n.length, 6)}${oct(data.length, 11)}`;
    return Buffer.concat([Buffer.from(h, "latin1"), n, data]);
  };
  return gzipSync(Buffer.concat([...Object.entries(files).map(([k, v]) => entry(k, v)), entry("TRAILER!!!", Buffer.alloc(0))]));
}
const appPlist = (id: string, v: string) => Buffer.from(`<?xml version="1.0"?><plist><dict><key>CFBundleIdentifier</key><string>${id}</string><key>CFBundleShortVersionString</key><string>${v}</string></dict></plist>`);

test("pkgVersion reads the app's Info.plist from the Payload when PackageInfo does not list the app", async () => {
  // Garmin Express: the component is installed at the app's own path, so PackageInfo lists only bundles inside it.
  const garmin = xar([
    { path: ["temp.pkg", "Payload"], data: payload({ "./Contents/Frameworks/Y.framework/Resources/Info.plist": appPlist("com.y", "0.1"), "./Contents/Library/LoginItems/S.app/Contents/Info.plist": appPlist("com.x.app", "7.7"), "./Contents/Info.plist": appPlist("com.x.app", "8.0.1.0") }), encoding: "none" },
    { path: ["temp.pkg", "PackageInfo"], data: Buffer.from(`<pkg-info identifier="com.x.app" version="0" install-location="/Applications/X.app"><bundle path="./Contents/Library/LoginItems/S.app" id="com.x.service" CFBundleShortVersionString="8.0.1.0"/></pkg-info>`) },
  ]);
  assert.equal(await pkgVersion(recipe({ format: "pkg" }), reader(garmin)), "8.0.1.0");
  // RealVNC: no bundles in PackageInfo at all, installed at "/", and another component whose app is someone else's.
  const realvnc = xar([
    { path: ["other.pkg", "Payload"], data: payload({ "./Other.app/Contents/Info.plist": appPlist("com.other", "1.0") }), encoding: "none" },
    { path: ["other.pkg", "PackageInfo"], data: Buffer.from(`<pkg-info identifier="com.other" install-location="/Applications"></pkg-info>`) },
    { path: ["viewer.pkg", "Payload"], data: payload({ "Applications/X.app/Contents/Info.plist": appPlist("com.x.app", "8.7.0") }), encoding: "none" },
    { path: ["viewer.pkg", "PackageInfo"], data: Buffer.from(`<pkg-info identifier="com.x.viewer" version="8.7.0.16"></pkg-info>`) },
  ]);
  assert.equal(await pkgVersion(recipe({ format: "pkg" }), reader(realvnc)), "8.7.0");
  await assert.rejects(pkgVersion({ ...recipe({ format: "pkg" }), bundle_id: "com.none" } as Recipe, reader(realvnc)), /no bundle com.none with CFBundleShortVersionString in PackageInfo or the app's Info.plist in its Payload/);
});

test("pkgVersion reads a JDK's Info.plist when the payload is the bundle itself (Oracle JDK)", async () => {
  const jdk = { ...recipe({ format: "pkg", bundle: "/Library/Java/JavaVirtualMachines/jdk-27.jdk" }), bundle_id: "com.oracle.java.jdk" } as Recipe;
  const oracle = xar([
    { path: ["jdk.pkg", "Payload"], data: payload({ "./Contents/Home/lib/x.plist": appPlist("com.oracle.java.jdk", "0.1"), "./Contents/Info.plist": appPlist("com.oracle.java.jdk", "27.0.1") }), encoding: "none" },
    { path: ["jdk.pkg", "PackageInfo"], data: Buffer.from(`<pkg-info identifier="com.oracle.jdk-27" version="27.0.1" install-location="/Library/Java/JavaVirtualMachines/jdk-27.jdk"></pkg-info>`) },
  ]);
  assert.equal(await pkgVersion(jdk, reader(oracle)), "27.0.1");
  // An install-location elsewhere is not install.bundle: no version.
  const elsewhere = xar([
    { path: ["jdk.pkg", "Payload"], data: payload({ "./Contents/Info.plist": appPlist("com.oracle.java.jdk", "26.0.2") }), encoding: "none" },
    { path: ["jdk.pkg", "PackageInfo"], data: Buffer.from(`<pkg-info identifier="com.oracle.jdk-26" install-location="/Library/Java/JavaVirtualMachines/jdk-26.jdk"></pkg-info>`) },
  ]);
  await assert.rejects(pkgVersion(jdk, reader(elsewhere)), /no bundle com.oracle.java.jdk/);
});

test("pkgVersion reads a tool's version from the PackageInfo of its receipt (1Password CLI, AWS CLI)", async () => {
  const tool = (receipt: string) => ({ ...recipe({ format: "pkg", receipt, binary: "/usr/local/bin/op" }), kind: "tool" }) as Recipe;
  const op = xar([
    { path: ["Distribution"], data: Buffer.from(`<installer-gui-script><choice id="op" customLocation="/usr/local/bin"/></installer-gui-script>`) },
    { path: ["op.pkg", "PackageInfo"], data: Buffer.from(`<pkg-info format-version="2" identifier="com.1password.op" version="2.44.0" auth="root"></pkg-info>`), encoding: "bzip2" },
  ]);
  assert.equal(await pkgVersion(tool("com.1password.op"), reader(op)), "2.44.0");
  const versioned = xar([
    { path: ["a.pkg", "PackageInfo"], data: Buffer.from(`<pkg-info identifier="org.other" version="9.9"></pkg-info>`) },
    { path: ["b.pkg", "PackageInfo"], data: Buffer.from(`<pkg-info identifier="org.x.core.1.2.9" version="1.2.9"></pkg-info>`) },
  ]);
  assert.equal(await pkgVersion(tool("org.x.core.*"), reader(versioned)), "1.2.9");
  await assert.rejects(pkgVersion(tool("com.x.none"), reader(versioned)), /no component with receipt com.x.none/);
});

test("payloadVersion reads past large files in pieces and refuses what it cannot read", async () => {
  const { payloadVersion } = await import("./measure.ts");
  const big = randomBytes(20 * 1024 * 1024); // more than one piece of 8 MB, and not compressible
  const p = payload({ "./X.app/Contents/Frameworks/big.bin": big, "./X.app/Contents/Info.plist": appPlist("com.x.app", "2.0") });
  assert.equal(await payloadVersion(recipe({ format: "pkg" }), "/Applications", reader(p), p.length, "application/octet-stream"), "2.0");
  // A nested app with the recipe's bundle ID does not count.
  const nested = payload({ "./X.app/Contents/Helpers/H.app/Contents/Info.plist": appPlist("com.x.app", "1.0") });
  assert.equal(await payloadVersion(recipe({ format: "pkg" }), "/Applications", reader(nested), nested.length, "application/octet-stream"), undefined);
  const pbzx = Buffer.from("pbzx0000");
  await assert.rejects(payloadVersion(recipe({ format: "pkg" }), "/", reader(pbzx), pbzx.length, "application/octet-stream"), /pbzx/);
});

test("listEntries gives the size 7-Zip lists, and extractFile cuts a file to it", async (t) => {
  const { listEntries, extractFile } = await import("./measure.ts");
  try {
    execFileSync("7z", ["i"], { stdio: "ignore" });
  } catch {
    t.skip("7-Zip is not installed");
    return;
  }
  const { mkdirSync, mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "entries-"));
  mkdirSync(join(dir, "X.app", "Contents"), { recursive: true });
  writeFileSync(join(dir, "X.app", "Contents", "Info.plist"), plist("1.0"));
  const file = join(dir, "a.7z");
  execFileSync("7z", ["a", "-bd", file, "X.app/Contents/Info.plist"], { cwd: dir, stdio: "ignore" });
  assert.deepEqual(listEntries(file), [{ path: "X.app/Contents/Info.plist", size: plist("1.0").length }]);
  assert.equal(extractFile(file, "X.app/Contents/Info.plist", 10, 1024 * 1024).length, 10);
  assert.deepEqual(extractFile(file, "X.app/Contents/Info.plist", undefined, 1024 * 1024), plist("1.0"));
});

test("pickInfoPlist takes the recipe's app on the image, not a nested one", async () => {
  const { pickInfoPlist } = await import("./measure.ts");
  const paths = ["Vol/X.app/Contents/Frameworks/Y.app/Contents/Info.plist", "Vol/X.app/Contents/Info.plist", "Vol/Other.app/Contents/Info.plist", "Vol/.background/bg.png"];
  assert.equal(pickInfoPlist(paths, "X.app"), "Vol/X.app/Contents/Info.plist");
  assert.equal(pickInfoPlist(paths, "Z.app"), undefined);
  assert.equal(pickInfoPlist(["4.apfs"], undefined), undefined);
});

test("plan can load the version reader while tools/versions.ts runs as a command", async () => {
  const { spawnSync } = await import("node:child_process");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "plan-"));
  writeFileSync(join(dir, "previous.json"), "{}");
  // No previous signature and no network needed to get past loading: a cycle would stop with "unsettled top-level await".
  const r = spawnSync(process.execPath, ["tools/versions.ts", "plan", "--previous", join(dir, "previous.json"), "--out", join(dir, "plan.json")], { encoding: "utf8", timeout: 20_000, env: { ...process.env, OAR_PLAN_LOAD_ONLY: "1" } });
  assert.doesNotMatch(r.stderr, /unsettled top-level await/);
});

test("onlyUnexpectedEnd accepts exit 2 for a volume larger than its partition, and nothing else", async () => {
  const { onlyUnexpectedEnd } = await import("./measure.ts");
  assert.equal(onlyUnexpectedEnd(2, "Path = a", ""), true);
  assert.equal(onlyUnexpectedEnd(2, Buffer.from("<plist/>"), "\nERRORS:\nUnexpected end of archive\n\n"), true);
  assert.equal(onlyUnexpectedEnd(0, "Path = a", ""), false);
  assert.equal(onlyUnexpectedEnd(2, "", ""), false);
  assert.equal(onlyUnexpectedEnd(2, "Path = a", "ERROR: x : x\nOpen ERROR: Cannot open the file as [HFS] archive"), false);
  assert.equal(onlyUnexpectedEnd(2, "Path = a", "ERRORS:\nHeaders Error"), false);
  assert.equal(onlyUnexpectedEnd(7, "Path = a", ""), false);
  // The partition of a dmg named before its errors (issue #154), as in the publish run of 2026-12-16 17:31 UTC.
  assert.equal(onlyUnexpectedEnd(2, Buffer.from("<plist/>"), "\n4.hfs\nERRORS:\nUnexpected end of archive\n\n"), true);
  assert.equal(onlyUnexpectedEnd(2, "Path = a", "\n4.hfs\nERRORS:\nHeaders Error\n"), false);
  assert.equal(onlyUnexpectedEnd(2, "Path = a", "4.hfs\nUnexpected end of archive"), false);
  assert.equal(onlyUnexpectedEnd(2, "Path = a", "ERROR: Data Error\nERRORS:\nUnexpected end of archive"), false);
});

test("listPaths lists an HFS+ volume whose header claims more blocks than its image holds (issue #152)", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const sevenZip = ["7zz", "7z"].find((p) => spawnSync(p, ["i"], { stdio: "ignore" }).status === 0);
  if (!sevenZip) return t.skip("7-Zip is not installed");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { listPaths } = await import("./measure.ts");
  const img = shortHfs();
  const file = join(mkdtempSync(join(tmpdir(), "hfs-")), "v.hfs");
  writeFileSync(file, img);
  assert.equal(spawnSync(sevenZip, ["l", "-ba", "-slt", file], { stdio: "ignore" }).status, 2, "7-Zip should still report the volume as cut short");
  assert.deepEqual(listPaths(file), ["WhatsApp Installer"]);
  writeFileSync(file, img.subarray(0, 100));
  assert.throws(() => listPaths(file), /Command failed: 7z l -ba -slt .*exit 2/);
});

/**
 * An empty 1 MiB HFS+ volume "WhatsApp Installer" (mkfs.hfsplus), with totalBlocks in its volume header raised by 256, the
 * way the partition of WhatsApp's dmg ends 128 MiB before its volume does.
 */
function shortHfs(): Buffer {
  const img = brotliDecompressSync(Buffer.from("W///D+B5YLtGS6W46iB9jA6Gd/HwdLj3rzmwzWOJFU/xgA44ziDMAooDzdKTeShClqoUH2yCmaGZ8BqFJQvQ+v/d5FvMW+TeiR/wGTcdxiJIMJPENsUfwwDDWAMOrG2bIBiFLyKG9HDJM7fVa7+QYhZ22/UWvnvW15MIQBcBH9wAAboACLD4dEz8COiCKDhh+aOoIqF6JtdB1Hs9ggQA6uja0N/sCUIPAAKuoOC33qWOKiqQgSTgGgBkhs7PvIPPAKRM0AOAxUy89Q4AAlDmyD0AEJLPAEx7ADp0zwCsDQoIBFLdsysVUUUZMm+YcQHXAOCJyAwABv6HhDlC31Wid9wY5qCdR6WEBQApOaz8HaMyEgrc6Gg3APAiPgN4uWcAcsgON4xN9x/AHw==", "base64"));
  img.writeUInt32BE(img.readUInt32BE(1024 + 0x2c) + 256, 1024 + 0x2c);
  return img;
}

/** A UDIF dmg (koly trailer, blkx plist) with the given image as its one raw partition, named the way hdiutil names it. */
function udif(part: Buffer, id = 4): Buffer {
  const sectors = BigInt(part.length / 512);
  const mish = Buffer.alloc(204 + 2 * 40);
  mish.write("mish", 0);
  mish.writeUInt32BE(1, 4);
  mish.writeBigUInt64BE(sectors, 16);
  mish.writeUInt32BE(2, 200);
  mish.writeUInt32BE(1, 204); // raw chunk
  mish.writeBigUInt64BE(sectors, 204 + 16);
  mish.writeBigUInt64BE(BigInt(part.length), 204 + 32);
  mish.writeUInt32BE(0xffffffff, 244); // end
  mish.writeBigUInt64BE(sectors, 244 + 8);
  const name = `disk image (Apple_HFS : ${id})`;
  const xml = Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>resource-fork</key><dict><key>blkx</key><array><dict><key>Attributes</key><string>0x0050</string><key>CFName</key><string>${name}</string><key>Data</key><data>${mish.toString("base64")}</data><key>ID</key><string>${id}</string><key>Name</key><string>${name}</string></dict></array></dict></dict></plist>\n`);
  const koly = Buffer.alloc(512);
  koly.write("koly", 0);
  koly.writeUInt32BE(4, 4);
  koly.writeUInt32BE(512, 8);
  koly.writeUInt32BE(1, 12);
  koly.writeBigUInt64BE(BigInt(part.length), 32);
  koly.writeUInt32BE(1, 56);
  koly.writeUInt32BE(1, 60);
  koly.writeBigUInt64BE(BigInt(part.length), 216);
  koly.writeBigUInt64BE(BigInt(xml.length), 224);
  koly.writeUInt32BE(1, 488);
  koly.writeBigUInt64BE(sectors, 492);
  return Buffer.concat([part, xml, koly]);
}

test("run7z extracts from a dmg whose HFS+ partition is shorter than its volume, though 7-Zip names the partition in its errors (issue #154)", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const sevenZip = ["7zz", "7z"].find((p) => spawnSync(p, ["i"], { stdio: "ignore" }).status === 0);
  if (!sevenZip) return t.skip("7-Zip is not installed");
  const { existsSync, mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { listPaths, run7z } = await import("./measure.ts");
  const dir = mkdtempSync(join(tmpdir(), "dmg-"));
  const file = join(dir, "app.dmg");
  writeFileSync(file, udif(shortHfs()));
  const raw = spawnSync(sevenZip, ["x", "-y", `-o${join(dir, "raw")}`, file], { encoding: "utf8" });
  assert.equal(raw.status, 2, "7-Zip should still report the partition as cut short");
  assert.match(raw.stderr, /\S+\.hfs\s+ERRORS:\s+Unexpected end of archive/);
  assert.deepEqual(listPaths(file), ["WhatsApp Installer"]);
  run7z(["x", "-y", `-o${join(dir, "out")}`, file], 64 * 1024 * 1024);
  assert.ok(existsSync(join(dir, "out", "WhatsApp Installer")));
});

test("pkgInImage finds install.pkg in a disk image's listing, also with a * where the version is", () => {
  // As 7-Zip lists Adobe Acrobat Reader's dmg: the volume's own folder first.
  const reader = ["AcroRdrDC_2600322210_MUI", "AcroRdrDC_2600322210_MUI/.HFS+ Private Directory Data\r", "AcroRdrDC_2600322210_MUI/AcroRdrDC_2600322210_MUI.pkg"];
  assert.equal(pkgInImage(reader, "AcroRdrDC_*_MUI.pkg"), "AcroRdrDC_2600322210_MUI/AcroRdrDC_2600322210_MUI.pkg");
  assert.equal(pkgInImage(reader, "AcroRdrDC_2600322210_MUI.pkg"), "AcroRdrDC_2600322210_MUI/AcroRdrDC_2600322210_MUI.pkg");
  assert.equal(pkgInImage(reader, "Other_*_MUI.pkg"), undefined);
  // The * stays inside one segment.
  assert.equal(pkgInImage(["Vol/AcroRdrDC_26/x_MUI.pkg"], "AcroRdrDC_*_MUI.pkg"), undefined);
  // A literal name takes the one nearest the top; a pattern that fits two packages is an error, as on a Mac.
  assert.equal(pkgInImage(["Vol/Extras/Install.pkg", "Vol/Install.pkg"], "Install.pkg"), "Vol/Install.pkg");
  assert.throws(() => pkgInImage(["Vol/App_1.0_x.pkg", "Vol/App_2.0_x.pkg"], "App_*_x.pkg"), /2 packages fit/);
});

test("an installer's own version is never published as the app's: the app is found by its bundle ID", async (t) => {
  const { appInZips, listEntries } = await import("./measure.ts");
  // A zip download whose installer is another bundle gives no version.
  const installer = recipe({ format: "zip", installer: { app: "Install.app", kind: "expressvpn" } } as Partial<Recipe["install"]>);
  const z = zip({ "Install.app/Contents/Info.plist": appPlist("com.x.installer", "2.14.0.82") });
  await assert.rejects(zipVersion(installer, z.length, reader(z)), /is the installer, not com\.x\.app/);
  // An installer that is the app itself still says the version.
  const own = zip({ "Install.app/Contents/Info.plist": appPlist("com.x.app", "3.0") });
  assert.equal(await zipVersion(installer, own.length, reader(own)), "3.0");
  try {
    execFileSync("7z", ["i"], { stdio: "ignore" });
  } catch {
    t.skip("7-Zip is not installed");
    return;
  }
  const { mkdirSync, mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { dirname, join } = await import("node:path");
  /** A real zip (with CRCs, as 7-Zip checks them) of the given files, written by 7-Zip. */
  const zip7 = (out: string, files: Record<string, Buffer>) => {
    const src = mkdtempSync(join(tmpdir(), "inzip-src-"));
    for (const [name, data] of Object.entries(files)) {
      mkdirSync(dirname(join(src, name)), { recursive: true });
      writeFileSync(join(src, name), data);
    }
    execFileSync("7z", ["a", "-tzip", "-bd", out, ...Object.keys(files)], { cwd: src, stdio: "ignore" });
    return out;
  };
  const read = async (f: string) => (await import("node:fs")).readFileSync(f);
  const dir = mkdtempSync(join(tmpdir(), "inzip-"));
  const work = () => mkdtempSync(join(tmpdir(), "inzip-work-"));
  // As Adobe Creative Cloud's disk image: Install.app (2.14) and the app itself in a zip with another name (ACCC.pima).
  const packed = await read(zip7(join(dir, "packed.zip"), { "X.app/Contents/Info.plist": appPlist("com.x.app", "6.11.0.479"), "X.app/Contents/Frameworks/H.app/Contents/Info.plist": appPlist("com.x.app", "1.0") }));
  const other = await read(zip7(join(dir, "other.zip"), { "Y.app/Contents/Info.plist": appPlist("com.y", "9.9") }));
  const image = zip7(join(dir, "image.zip"), { "Vol/Install.app/Contents/Info.plist": appPlist("com.x.installer", "2.14.0.82"), "Vol/packages/ACC/ACCC/ACCC.pima": packed, "Vol/packages/other.pima": other });
  const cc = recipe({ format: "dmg", installer: { app: "Install.app", kind: "adobe-creative-cloud" } } as Partial<Recipe["install"]>);
  assert.match(appInZips(cc, image, listEntries(image), work())!.toString("utf8"), /6\.11\.0\.479/);
  // Two different apps with the bundle ID give no guess.
  const seven = await read(zip7(join(dir, "seven.zip"), { "X.app/Contents/Info.plist": appPlist("com.x.app", "7.0") }));
  const two = zip7(join(dir, "two.zip"), { "a.pima": packed, "b.zip": seven });
  assert.throws(() => appInZips(cc, two, listEntries(two), work()), /2 apps with bundle ID com\.x\.app/);
  // None at all: undefined.
  const none = zip7(join(dir, "none.zip"), { "Vol/Install.app/Contents/Info.plist": appPlist("com.x.installer", "2.14.0.82") });
  assert.equal(appInZips(cc, none, listEntries(none), work()), undefined);
});
