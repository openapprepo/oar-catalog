import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { tarVersion } from "./measure.ts";
import { checkRecipe, type Recipe } from "./recipe.ts";
import { checkTarList, MAX_TAR_BYTES, MAX_TAR_ENTRIES, readTarFile, realFolder, TAR_NAME_RE, tarCompression, unpackTar } from "./tar.ts";

type Entry = { name: string; type?: string; link?: string; mode?: number; data?: string; size?: number };
/** A ustar archive, written here so that a test can put anything in it. */
function tar(entries: Entry[]): Buffer {
  const out: Buffer[] = [];
  for (const e of entries) {
    const data = Buffer.from(e.data ?? "");
    const h = Buffer.alloc(512);
    h.write(e.name, 0, 100);
    h.write((e.mode ?? 0o755).toString(8).padStart(7, "0"), 100);
    h.write("0000765\0" + "0000024\0", 108);
    h.write((e.size ?? data.length).toString(8).padStart(11, "0"), 124);
    h.write("00000000000", 136);
    h.write("        ", 148);
    h.write(e.type ?? "0", 156);
    h.write(e.link ?? "", 157, 100);
    h.write("ustar\0" + "00", 257);
    h.write(h.reduce((a, b) => a + b, 0).toString(8).padStart(6, "0") + "\0 ", 148);
    out.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  return Buffer.concat([...out, Buffer.alloc(1024)]);
}
const plist = (v: string) => `<?xml version="1.0"?><plist><dict><key>CFBundleShortVersionString</key><string>${v}</string></dict></plist>`;
const good = (prefix = ""): Entry[] => [
  { name: `${prefix}X.app/`, type: "5" },
  { name: `${prefix}X.app/Contents/Info.plist`, data: plist("1.2.3"), mode: 0o644 },
  { name: `${prefix}X.app/Contents/Cur`, type: "2", link: "Info.plist" },
];
const dir = () => mkdtempSync(join(tmpdir(), "tar-"));
const write = (b: Buffer, name = "x") => {
  const p = join(dir(), name);
  writeFileSync(p, b);
  return p;
};
/** The bsdtar of this machine: macOS's own tar, or libarchive's on Linux when it is installed. */
const bsdtar = ["/usr/bin/tar", "bsdtar"].find((p) => /^bsdtar/.test(spawnSync(p, ["--version"], { encoding: "utf8" }).stdout ?? ""));
const END = "Archive Format: POSIX ustar format,  Compression: gzip\n";
const file = (size: number | string = 1, name = "X.app/a") => `-rw-r--r--  0 501    20       ${size} Dec 24 11:07 ${name}\n`;

test("a tar archive is known by its first bytes and its link by its name", () => {
  assert.equal(tarCompression(gzipSync("x")), "gzip");
  assert.equal(tarCompression(Buffer.from("BZh91AY")), "bzip2");
  assert.equal(tarCompression(Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0, 0])), "xz");
  for (const b of [Buffer.alloc(0), Buffer.from("PK\u0003\u0004"), Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), tar(good()), Buffer.from("xar!")]) assert.equal(tarCompression(b), null);
  for (const n of ["A.tar.gz", "A.tgz", "A.tar.bz2", "A.tbz", "A.tbz2", "A.tar.xz", "A.txz"]) assert.ok(TAR_NAME_RE.test(n), n);
  for (const n of ["A.tar", "A.gz", "A.tar.zst", "A.zip", "tgz"]) assert.ok(!TAR_NAME_RE.test(n), n);
});

test("the list of a tar archive: only files, folders and symbolic links, within the limits", () => {
  const ok = `drwxr-xr-x  0 501    20          0 Dec 24 11:06 X.app/\n${file(1884)}lrwxr-xr-x  0 501    20          0 Dec 24 11:07 X.app/l -> a\n`;
  assert.deepEqual(checkTarList(ok + END, "gzip"), { entries: 3, bytes: 1884 });
  assert.deepEqual(checkTarList(`${file()}Archive Format: POSIX pax interchange format,  Compression: xz\n`, "xz"), { entries: 1, bytes: 1 });
  assert.deepEqual(checkTarList(`${file()}Archive Format: GNU tar format,  Compression: bzip2\n`, "bzip2"), { entries: 1, bytes: 1 });
  assert.equal(checkTarList(`${file(0, "hard link to a")}${file(0, "new\\nArchive Format: zip")}${END}`, "gzip").entries, 2); // only names
  const refused: [string, RegExp][] = [
    [`${file()}Archive Format: tar,  Compression: gzip\n`, /no tar archive/],
    [`${file()}Archive Format: Empty file,  Compression: gzip\n`, /no tar archive/],
    [`hrw-r--r--  0 0      0           0 Jan  1  1970 hard link to a\n${END}`, /hard link/],
    [`prw-r--r--  0 0      0           0 Jan  1  1970 fifo\n${END}`, /not a file/],
    [`crw-r--r--  0 0      0         1,3 Jan  1  1970 dev\n${END}`, /not a file/],
    [`brw-r--r--  0 0      0         1,3 Jan  1  1970 dev\n${END}`, /not a file/],
    [`-rwsr-xr-x  0 0      0           0 Jan  1  1970 suid\n${END}`, /setuid/],
    [`-rwxr-Sr-x  0 0      0           0 Jan  1  1970 sgid\n${END}`, /setuid or setgid/],
    [`${file(MAX_TAR_BYTES)}${file(1)}${END}`, /more than 8 GB/],
    [file().repeat(MAX_TAR_ENTRIES + 1) + END, /more than 200000 entries/],
    [`${file()}Archive Format: ZIP 2.0 (uncompressed),  Compression: gzip\n`, /no tar archive but ZIP/],
    [`${file()}Archive Format: mtree,  Compression: gzip\n`, /no tar archive/],
    [file(), /does not end with/],
    [`${END}${file()}`, /goes on after/],
    [END, /empty/],
    [`${file()}Archive Format: POSIX ustar format,  Compression: none\n`, /its compression is none/],
    [`${file()}\n${END}`, /cannot be read/],
    [file() + END.slice(0, -1), /stops halfway/],
    [`something else\n${END}`, /cannot be read/],
  ];
  for (const [list, why] of refused) assert.throws(() => checkTarList(list, "gzip"), why);
  assert.equal(checkTarList(file().repeat(MAX_TAR_ENTRIES) + END, "gzip").entries, MAX_TAR_ENTRIES);
});

test("unpacking: an ordinary archive comes out, and what the rules refuse is never unpacked", { skip: bsdtar ? false : "no bsdtar on this machine" }, () => {
  const to = join(dir(), "out");
  unpackTar(write(gzipSync(tar([...good("./"), { name: "X.app/Contents/Größe.txt", data: "x" }]))), to, bsdtar);
  assert.ok(existsSync(join(to, "X.app/Contents/Größe.txt")));
  assert.equal(readFileSync(join(to, "X.app/Contents/Info.plist"), "utf8"), plist("1.2.3"));
  assert.ok(lstatSync(join(to, "X.app/Contents/Cur")).isSymbolicLink());
  // A pax archive writes such a name as UTF-8 in a record of its own.
  const pax = join(dir(), "out");
  unpackTar(write(gzipSync(tar([...good(), { name: "PaxHeader", type: "x", data: "26 path=X.app/Größe.txt\n" }, { name: "x", data: "x" }]))), pax, bsdtar);
  assert.ok(existsSync(join(pax, "X.app/Größe.txt")));
  const refused: [Entry[], RegExp][] = [
    [[...good(), { name: "h", type: "1", link: "X.app/Contents/Info.plist" }], /hard link/],
    [[...good(), { name: "h", type: "1", link: "/etc/hosts" }], /hard link/],
    [[...good(), { name: "p", type: "6" }], /not a file/],
    [[...good(), { name: "c", type: "3" }], /not a file/],
    [[...good(), { name: "s", mode: 0o4755 }], /setuid/],
    [[...good(), { name: "g", mode: 0o2755 }], /setuid or setgid/],
  ];
  for (const [entries, why] of refused) {
    const out = join(dir(), "out");
    assert.throws(() => unpackTar(write(gzipSync(tar(entries))), out, bsdtar), why);
    assert.ok(!existsSync(out), String(why));
  }
  assert.throws(() => unpackTar(write(tar(good())), join(dir(), "out"), bsdtar), /not a gzip, bzip2 or xz/);
  assert.throws(() => unpackTar(write(tar([{ name: "BZh91AY&SY", data: "x" }, ...good()])), join(dir(), "out"), bsdtar), /its compression is none/);
  assert.throws(() => unpackTar(write(gzipSync(tar(good())).subarray(0, 100)), join(dir(), "out"), bsdtar), /tar:/);
});

const recipe = (install: Record<string, unknown>, more: Record<string, unknown> = {}) => ({
  id: "x", name: "X", vendor: "X", bundle_id: "com.x.app", team_id: "ABCDE12345", homepage: "https://x.example/", description: "An app for testing recipes.", category: "utilities",
  install: { format: "tar", download: "https://x.example/x.tgz", version_from: { type: "extract" }, ...install }, sources: {}, ...more,
});

test("the version in a tar archive is read on Linux from the one Info.plist at install.app", () => {
  const r = recipe({ app: "X.app" }) as unknown as Recipe;
  for (const prefix of ["", "./"]) assert.equal(tarVersion(r, write(gzipSync(tar(good(prefix))))), "1.2.3");
  const other = (name: string): Entry => ({ name, data: plist("9.9") });
  assert.equal(tarVersion(r, write(gzipSync(tar([other("X.app/Contents/Frameworks/H.app/Contents/Info.plist"), ...good()])))), "1.2.3");
  assert.throws(() => tarVersion(r, write(gzipSync(tar([other("Y.app/Contents/Info.plist")])))), /not found/);
  assert.throws(() => tarVersion(r, write(gzipSync(tar([...good(), other("./X.app/Contents/Info.plist")])))), /2 entries/);
  assert.throws(() => tarVersion(r, write(Buffer.from("PK\u0003\u0004"))), /not a gzip/);
  const big = write(gzipSync(tar([{ name: "a", data: "x".repeat(5000) }])));
  assert.throws(() => readTarFile(big, "a", 1000), /larger than/);
  for (const [program, flag] of [["bzip2", "-c"], ["xz", "-c"]] as const) {
    if (spawnSync(program, ["--help"]).error) continue;
    assert.equal(tarVersion(r, write(execFileSync(program, [flag], { input: tar(good()) }))), "1.2.3", program);
  }
});

test("the app in an unpacked tar archive is a real folder, reached without a link", () => {
  const d = dir();
  mkdirSync(join(d, "F/X.app"), { recursive: true });
  symlinkSync("F", join(d, "L"));
  symlinkSync("F/X.app", join(d, "Y.app"));
  writeFileSync(join(d, "Z.app"), "");
  assert.ok(realFolder(d, "F/X.app"));
  for (const p of ["L/X.app", "Y.app", "Z.app", "N.app"]) assert.ok(!realFolder(d, p), p);
});

test("a recipe with format tar installs an app and nothing else", () => {
  assert.equal(checkRecipe("x.yaml", recipe({ app: "X.app" })).install.format, "tar");
  for (const bad of [{}, { pkg: "X.pkg" }, { app: "X.app", pkg: "X.pkg" }, { installer: { app: "X.app", kind: "installbuilder" } }, { app: "../X.app" }, { app: "X.app", bundle: "/Library/Filesystems/x.fs" },
    { app: "X.app", download: undefined, version_from: { type: "electron", feed: "https://x.example/latest-mac.yml" } }]) assert.throws(() => checkRecipe("x.yaml", recipe(bad)), /install/, JSON.stringify(bad));
  assert.throws(() => checkRecipe("x.yaml", recipe({ app: "X.app", receipt: "com.x.pkg", binary: "/usr/local/bin/x" }, { kind: "tool", uninstall: { pkgutil: ["com.x.pkg"] } })), /install/);
});
