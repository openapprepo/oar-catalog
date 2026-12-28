// A measuring run for reading the versions of extract recipes on Linux instead of macOS. It changes nothing that is
// published: it reads, measures and writes a report, so the next step can be decided on numbers.
//
// Per extract recipe (or the IDs given):
//   - one HEAD of the link the recipe downloads from now: size, Last-Modified, ETag, and whether the server says it
//     serves byte ranges;
//   - pkg and zip: only the parts that hold the version, with range requests. A zip's central directory, then the one
//     Info.plist of the app; a pkg's table of contents, then its PackageInfo. How many bytes that took. A package in a
//     zip (install.pkg) is read where it lies when it is stored; a compressed one needs the whole file, as below;
//   - dmg and tar, and a pkg or zip whose server does not serve ranges: only with --full, and then the whole file; a dmg is
//     opened with 7-Zip (7zz or 7z) to read the app's Info.plist. At most --budget bytes of whole downloads in all (default
//     5 GB), smallest first; the rest is reported as skipped;
//   - the version read, next to the version of the published versions.json, and how old the file is by its
//     Last-Modified and by first_seen.
//
// With --head-only only the HEAD and the range probe run: cheap enough to repeat every hour, so that a series of reports
// shows how often each file changes.
//
// Nothing here checks a signature: this run only answers whether the version can be read without macOS and at what
// cost. Vendor files are untrusted; the run has no secrets and writes only the report.
//
// Usage: node tools/measure.ts --previous <versions.json> --out <report.json> [--head-only | --full [--budget <bytes>]] [<id>...]
import { execFileSync, spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readSync, readdirSync, readFileSync, rmSync, writeFileSync, createWriteStream } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createInflateRaw, inflateRawSync, inflateSync } from "node:zlib";
import { parse } from "yaml";
import { checkRecipe, fitsPkgPattern, installsPackage, readerVersion, topPackageName, type Recipe } from "./recipe.ts";
import { countBytes } from "./stats.ts";
import { readTarFile } from "./tar.ts";

const ROOT = resolve(import.meta.dirname, "..");
const USER_AGENT = "oar-catalog-measure";
const TIMEOUT = 60_000;

export interface Measured {
  id: string;
  format: string;
  link?: string;
  size?: number;
  last_modified?: string;
  etag?: string;
  ranges?: boolean;
  method?: "range" | "full" | "skipped";
  bytes_read?: number;
  version?: string;
  published_version?: string;
  same_as_published?: boolean;
  first_seen?: string;
  ms: number;
  error?: string;
}

/** GET of one byte range, following redirects itself so every hop is https. Returns null when the server ignores the range. */
export async function rangeGet(url: string, start: number, end: number, fetchFn: typeof fetch = fetch): Promise<Buffer | null> {
  let cur = url;
  for (let hop = 0; hop < 10; hop++) {
    if (!cur.startsWith("https://")) throw new Error("range request to a non-https URL");
    const res = await fetchFn(cur, { redirect: "manual", headers: { "User-Agent": USER_AGENT, "Accept-Encoding": "identity", Range: `bytes=${start}-${end}` }, signal: AbortSignal.timeout(TIMEOUT) });
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      const to = res.headers.get("location");
      if (!to) throw new Error(`HTTP ${res.status} without a Location`);
      cur = new URL(to, cur).href;
      continue;
    }
    if (res.status === 206) {
      const buf = Buffer.from(await res.arrayBuffer());
      countBytes(buf.length);
      if (buf.length > end - start + 1) throw new Error("range answer longer than asked");
      return buf;
    }
    await res.body?.cancel().catch(() => {});
    if (res.ok) return null;
    throw new Error(`range request: HTTP ${res.status}`);
  }
  throw new Error("more than 10 redirects");
}

type Reader = (start: number, end: number) => Promise<Buffer>;

/** The value of one key in an Info.plist, XML or binary. Only strings. */
export function plistString(buf: Buffer, key: string): string | undefined {
  if (buf.subarray(0, 8).toString("latin1") === "bplist00") return bplistString(buf, key);
  const xml = buf.toString("utf8");
  const m = new RegExp(`<key>${key}</key>\\s*<string>([^<]{1,100})</string>`).exec(xml);
  return m?.[1]?.trim();
}

/** A string value of a top-level key in a binary property list (bplist00). */
function bplistString(buf: Buffer, key: string): string | undefined {
  const t = buf.length - 32;
  if (t < 8) return undefined;
  const offSize = buf[t + 6]!;
  const refSize = buf[t + 7]!;
  const numObjects = Number(buf.readBigUInt64BE(t + 8));
  const top = Number(buf.readBigUInt64BE(t + 16));
  const tableAt = Number(buf.readBigUInt64BE(t + 24));
  if (numObjects > 100_000 || tableAt + numObjects * offSize > t) return undefined;
  const uint = (at: number, n: number) => {
    let v = 0;
    for (let i = 0; i < n; i++) v = v * 256 + buf[at + i]!;
    return v;
  };
  const offset = (ref: number) => uint(tableAt + ref * offSize, offSize);
  const lenAt = (at: number): [number, number] => {
    const low = buf[at]! & 0x0f;
    if (low !== 0x0f) return [low, at + 1];
    const n = 1 << (buf[at + 1]! & 0x0f);
    return [uint(at + 2, n), at + 2 + n];
  };
  const str = (ref: number): string | undefined => {
    const at = offset(ref);
    const kind = buf[at]! >> 4;
    const [len, from] = lenAt(at);
    if (kind === 0x5) return buf.subarray(from, from + len).toString("latin1");
    if (kind === 0x6) return buf.subarray(from, from + len * 2).swap16().toString("utf16le");
    return undefined;
  };
  const dictAt = offset(top);
  if (buf[dictAt]! >> 4 !== 0xd) return undefined;
  const [count, from] = lenAt(dictAt);
  for (let i = 0; i < count; i++) {
    if (str(uint(from + i * refSize, refSize)) === key) return str(uint(from + (count + i) * refSize, refSize));
  }
  return undefined;
}

const versionKey = (r: Recipe) => r.version_key ?? "CFBundleShortVersionString";

interface ZipEntry {
  name: string;
  /** 0 stored, 8 deflated. */
  method: number;
  csize: number;
  /** Where its local header is. */
  local: number;
  link: boolean;
}

/** The entries of a zip, read with range requests: end of central directory, then the directory. */
async function zipEntries(size: number, read: Reader): Promise<ZipEntry[]> {
  const tail = await read(Math.max(0, size - 65_557), size - 1);
  const eocd = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) throw new Error("zip: no end of central directory");
  let dirSize = tail.readUInt32LE(eocd + 12);
  let dirAt = tail.readUInt32LE(eocd + 16);
  if (dirAt === 0xffffffff || dirSize === 0xffffffff) {
    const loc = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x06, 0x07]));
    if (loc < 0) throw new Error("zip64 without a locator");
    const z = await read(Number(tail.readBigUInt64LE(loc + 8)), Number(tail.readBigUInt64LE(loc + 8)) + 55);
    dirSize = Number(z.readBigUInt64LE(40));
    dirAt = Number(z.readBigUInt64LE(48));
  }
  if (dirSize > 64 * 1024 * 1024) throw new Error("zip: central directory larger than 64 MB");
  const dir = await read(dirAt, dirAt + dirSize - 1);
  const out: ZipEntry[] = [];
  for (let p = 0; p + 46 <= dir.length && dir.readUInt32LE(p) === 0x02014b50; ) {
    let csize = dir.readUInt32LE(p + 20);
    const nameLen = dir.readUInt16LE(p + 28);
    const extraLen = dir.readUInt16LE(p + 30);
    const commentLen = dir.readUInt16LE(p + 32);
    let local = dir.readUInt32LE(p + 42);
    if (csize === 0xffffffff || local === 0xffffffff) {
      const extra = dir.subarray(p + 46 + nameLen, p + 46 + nameLen + extraLen);
      for (let e = 0; e + 4 <= extra.length; e += 4 + extra.readUInt16LE(e + 2)) {
        if (extra.readUInt16LE(e) !== 1) continue;
        let q = e + 4;
        if (dir.readUInt32LE(p + 24) === 0xffffffff) q += 8;
        if (csize === 0xffffffff) (csize = Number(extra.readBigUInt64LE(q))), (q += 8);
        if (local === 0xffffffff) local = Number(extra.readBigUInt64LE(q));
      }
    }
    const name = dir.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    // The high half of the external attributes is the Unix mode: a symbolic link is an entry too.
    out.push({ name, method: dir.readUInt16LE(p + 10), csize, local, link: (dir.readUInt16LE(p + 40) & 0xf000) === 0xa000 });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

/** Where an entry's data starts: after its local header, whose name and extra field have their own lengths. */
async function zipDataAt(e: ZipEntry, read: Reader): Promise<number> {
  const lh = await read(e.local, e.local + 29);
  return e.local + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
}

/** The version of the recipe's app in a zip: from its Info.plist, or from the package in the zip that the recipe installs. */
export async function zipVersion(r: Recipe, size: number, read: Reader, dir?: string): Promise<string> {
  const entries = await zipEntries(size, read);
  if (installsPackage(r.install)) return zipPkgVersion(r, entries, read, dir);
  const inner = r.install.installer?.app ?? r.install.app; // An installer recipe: the installer, when it is the app itself.
  const want = inner ? `${inner}/Contents/Info.plist` : undefined;
  const e = entries.find(({ name }) => (want ? name === want : /^[^/]+\.app\/Contents\/Info\.plist$/.test(name)));
  if (!e) throw new Error(`zip: ${want ?? "an app's Info.plist"} not found`);
  if (e.csize > 4 * 1024 * 1024) throw new Error("zip: Info.plist larger than 4 MB");
  const at = await zipDataAt(e, read);
  const data = await read(at, at + e.csize - 1);
  const plist = e.method === 0 ? data : e.method === 8 ? inflateRawSync(data) : null;
  if (!plist) throw new Error(`zip: compression method ${e.method}`);
  // An installer app's own version is the app's only when it is the app (has the recipe's bundle ID).
  if (r.install.installer && plistString(plist, "CFBundleIdentifier") !== r.bundle_id) throw new Error(`zip: ${e.name} is the installer, not ${r.bundle_id}; its version is not the app's`);
  const v = plistString(plist, versionKey(r));
  if (!v) throw new Error(`zip: no ${versionKey(r)} in ${e.name}`);
  return v;
}

/** The version is in the file, but ranges cannot reach it: it has to be downloaded whole. */
export class WholeFileNeeded extends Error {}

/** The most a package in a zip may unpack to, as for a package on a disk image. */
const MAX_PKG_BYTES = 4 * 1024 * 1024 * 1024;

/**
 * The version in the package install.pkg names in a zip, or without one in the only package at its top (topPkgs in
 * tools/verify.ts). Exactly one path must fit, a folder included, and it must be a
 * flat package: a file, never a folder or a symbolic link, as findPkg and flatPkg in tools/verify.ts say on a Mac. A stored package is read where it
 * lies, by range. A deflated one has no place to start halfway: it is unpacked into `dir`, and without a `dir`
 * (a zip that is not here yet) WholeFileNeeded says so.
 */
async function zipPkgVersion(r: Recipe, entries: ZipEntry[], read: Reader, dir?: string): Promise<string> {
  const pattern = r.install.pkg ?? "at the top";
  const depth = r.install.pkg?.split("/").length ?? 1;
  const fit = (path: string) => (r.install.pkg === undefined ? topPackageName(path) : fitsPkgPattern(r.install.pkg, path));
  const files = entries.filter((e) => !e.link && fit(e.name));
  // A folder may have no entry of its own, only the files in it.
  const folders = new Set(entries.map((e) => e.name.split("/")).filter((s) => s.length > depth).map((s) => s.slice(0, depth).join("/")).filter(fit));
  const fits = [...files.map((e) => e.name), ...folders];
  if (fits.length > 1) throw new Error(`zip: ${fits.length} packages fit ${pattern} (${fits.slice(0, 3).join(", ")})`);
  const e = files[0];
  if (!e) throw new Error(`zip: no package file ${pattern} found`);
  const at = await zipDataAt(e, read);
  if (e.method === 0) return pkgVersion(r, (s, end) => read(at + s, at + Math.min(end, e.csize - 1)));
  if (e.method !== 8) throw new Error(`zip: compression method ${e.method}`);
  if (dir === undefined) throw new WholeFileNeeded(`zip: ${e.name} is compressed, so the whole file is needed`);
  const file = join(dir, "inner.pkg");
  async function* packed() {
    for (let s = 0; s < e!.csize; s += 8 * 1024 * 1024) yield await read(at + s, at + Math.min(s + 8 * 1024 * 1024, e!.csize) - 1);
  }
  let bytes = 0;
  await pipeline(
    packed,
    createInflateRaw(),
    async function* (chunks: AsyncIterable<Buffer>) {
      for await (const c of chunks) {
        if ((bytes += c.length) > MAX_PKG_BYTES) throw new Error(`zip: ${e!.name} unpacks to more than 4 GB`);
        yield c;
      }
    },
    createWriteStream(file),
  );
  return withFile(file, bytes, (local) => pkgVersion(r, local));
}

/** Runs `use` with a reader of the `size` bytes in `file`. */
async function withFile<T>(file: string, size: number, use: (read: Reader) => Promise<T>): Promise<T> {
  const fd = openSync(file, "r");
  try {
    return await use(async (s, e) => {
      const b = Buffer.alloc(Math.max(0, Math.min(e, size - 1) - s + 1));
      readSync(fd, b, 0, b.length, s);
      return b;
    });
  } finally {
    closeSync(fd);
  }
}

/**
 * A file from a xar heap, decoded by its <encoding>: zlib ("application/x-gzip" in xar is zlib), bzip2 or stored.
 * pkgbuild and productbuild write PackageInfo with bzip2 (UVI Portal, Microsoft Edge), so that is read with the
 * bzip2 program, which macOS and Ubuntu runners both have; node has no bzip2 of its own.
 */
export function xarDecode(raw: Buffer, encoding: string, name: string): Buffer {
  if (encoding === "application/x-gzip") return inflateSync(raw);
  if (encoding === "application/octet-stream") return raw;
  if (encoding === "application/x-bzip2") {
    try {
      return execFileSync("bzip2", ["-dc"], { input: raw, maxBuffer: 16 * 1024 * 1024, timeout: 30_000 });
    } catch (e) {
      throw new Error(`pkg: ${name} is bzip2 and could not be decoded (${(e as Error).message.split("\n")[0]})`);
    }
  }
  throw new Error(`pkg: ${name} has encoding ${encoding}, which is not supported`);
}

/** The version of the recipe's bundle in a pkg (xar), read with range requests: header, table of contents, PackageInfo. */
/** Whether a receipt ID fits a tool's install.receipt: the same ID, or a prefix with * and at least one more character (as receiptMatches in verify.ts). */
const receiptFits = (id: string, receipt: string) => (receipt.endsWith("*") ? id.length > receipt.length - 1 && id.startsWith(receipt.slice(0, -1)) : id === receipt);

export async function pkgVersion(r: Recipe, read: Reader): Promise<string> {
  const h = await read(0, 27);
  if (h.subarray(0, 4).toString("latin1") !== "xar!") throw new Error("pkg: not a xar archive");
  const headerSize = h.readUInt16BE(4);
  const tocLen = Number(h.readBigUInt64BE(8));
  if (tocLen > 16 * 1024 * 1024) throw new Error("pkg: table of contents larger than 16 MB");
  // Extended attributes (<ea>) have a <name> and data of their own: left out, so only a file's own name and data count.
  const toc = inflateSync(await read(headerSize, headerSize + tocLen - 1)).toString("utf8").replace(/<ea\b[\s\S]*?<\/ea>/g, "");
  const heap = headerSize + tocLen;
  // Every <file> with a <data> block, with its path. In a xar table of contents <name> may come after <data> and
  // after nested files, so the tree is built first and the paths are made at the end.
  type Node = { name: string; parent?: Node; data?: string };
  const nodes: Node[] = [];
  const stack: Node[] = [];
  const re = /<file\b[^>]*>|<\/file>|<name>([^<]*)<\/name>|<data>([\s\S]*?)<\/data>/g;
  for (let m; (m = re.exec(toc)); ) {
    if (m[0].startsWith("<file")) {
      const n: Node = { name: "", parent: stack[stack.length - 1] };
      nodes.push(n);
      stack.push(n);
    } else if (m[0] === "</file>") stack.pop();
    else if (m[1] !== undefined && stack.length && !stack[stack.length - 1]!.name) stack[stack.length - 1]!.name = m[1];
    else if (m[2] !== undefined && stack.length) stack[stack.length - 1]!.data = m[2];
  }
  const pathOf = (n: Node): string => (n.parent ? `${pathOf(n.parent)}/${n.name}` : n.name);
  const num = (data: string, tag: string) => Number(new RegExp(`<${tag}>(\\d+)</${tag}>`).exec(data)?.[1] ?? NaN);
  const files = nodes.filter((n) => n.data !== undefined).map((n) => ({ name: pathOf(n), offset: num(n.data!, "offset"), length: num(n.data!, "length"), encoding: /<encoding\b[^>]*style="([^"]*)"/.exec(n.data!)?.[1] ?? "application/octet-stream" }));
  const infos = files.filter((f) => /(^|\/)PackageInfo$/.test(f.name));
  if (!infos.length) throw new Error("pkg: no PackageInfo (a flat package without components is not supported)");
  for (const f of infos) {
    if (!(f.length > 0 && f.length < 4 * 1024 * 1024)) continue;
    const raw = await read(heap + f.offset, heap + f.offset + f.length - 1);
    const xml = xarDecode(raw, f.encoding, f.name).toString("utf8");
    if (r.install.receipt !== undefined) {
      // A tool: its version is the one its receipt gets, the version of the component whose identifier fits install.receipt.
      const tag = /<pkg-info\b[^>]*>/.exec(xml)?.[0] ?? "";
      const id = /\sidentifier="([^"]*)"/.exec(tag)?.[1];
      const v = /\sversion="([^"]{1,100})"/.exec(tag)?.[1];
      if (id !== undefined && v && receiptFits(id, r.install.receipt)) return v;
      continue;
    }
    for (const b of xml.match(/<bundle\b[^>]*>/g) ?? []) {
      if (!b.includes(`id="${r.bundle_id}"`)) continue;
      const v = new RegExp(`${versionKey(r)}="([^"]{1,100})"`).exec(b)?.[1];
      if (v) return v;
    }
  }
  if (r.install.receipt !== undefined) throw new Error(`pkg: no component with receipt ${r.install.receipt} and a version in its PackageInfo`);
  // PackageInfo lists the bundles inside a component's payload, but not one at the root of what it installs: a
  // component installed at "/Applications/Garmin Express.app" (Garmin Express, Jabra Direct) or one whose PackageInfo
  // lists no bundles at all (RealVNC Connect Viewer) names the app nowhere. Then the app's own Info.plist is read from
  // the component's Payload, as Installer would put it in place.
  for (const f of infos) {
    const dir = f.name.slice(0, -"PackageInfo".length);
    const payload = files.find((p) => p.name === `${dir}Payload`);
    if (!payload || !(payload.length > 0)) continue;
    const raw = await read(heap + f.offset, heap + f.offset + f.length - 1);
    const info = /<pkg-info\b[^>]*>/.exec(xarDecode(raw, f.encoding, f.name).toString("utf8"))?.[0] ?? "";
    const location = /\binstall-location="([^"]*)"/.exec(info)?.[1] ?? "/";
    const v = await payloadVersion(r, location, (s, e) => read(heap + payload.offset + s, heap + payload.offset + Math.min(e, payload.length - 1)), payload.length, payload.encoding);
    if (v) return v;
  }
  // Not the version of the <pkg-info>: a vendor may set it to anything (one sets it to 0), so it is not the app's.
  throw new Error(`pkg: no bundle ${r.bundle_id} with ${versionKey(r)} in PackageInfo or the app's Info.plist in its Payload`);
}

/** The most of a Payload that is read to find the app's Info.plist: a big app's Info.plist can come after its frameworks. */
const MAX_PAYLOAD_BYTES = 2 * 1024 * 1024 * 1024;

/**
 * The version in the Info.plist of the recipe's app in a component's Payload: a gzip'd cpio archive in the "odc"
 * format, as pkgbuild writes it, read from the start in pieces until that file. Only an Info.plist of an app that is
 * not inside another app (one ".app" in the path where Installer puts it) and that has the recipe's bundle ID counts;
 * for a package without an app, only the Info.plist of install.bundle.
 * undefined when the Payload holds no such app.
 */
export async function payloadVersion(r: Recipe, location: string, read: Reader, length: number, encoding: string): Promise<string | undefined> {
  if (encoding !== "application/octet-stream") throw new Error(`pkg: a Payload with encoding ${encoding} is not supported`);
  if (length > MAX_PAYLOAD_BYTES) throw new Error("pkg: Payload larger than 2 GB");
  const magic = await read(0, 3);
  if (magic.subarray(0, 4).toString("latin1") === "pbzx") throw new Error("pkg: the Payload is pbzx (xz), which is not read on Linux");
  if (magic[0] !== 0x1f || magic[1] !== 0x8b) throw new Error("pkg: the Payload is not gzip");
  let pending = Buffer.alloc(0);
  let skip = 0; // bytes of a file's data that are not wanted, still to come
  let want: { name: string; size: number } | undefined; // the file whose data is being collected
  let found: string | undefined;
  let done = false;
  const isAppPlist = (name: string) => {
    const full = `${location.replace(/\/+$/, "")}/${name.replace(/^\.\//, "")}`;
    // A package without an app: only its one bundle counts, at install.bundle (the payload may be that bundle itself).
    if (r.install.bundle !== undefined) return full === `${r.install.bundle}/Contents/Info.plist`;
    return /^(\/[^/]+)*\/[^/]+\.app\/Contents\/Info\.plist$/.test(full) && (full.match(/\.app\//g) ?? []).length === 1;
  };
  const take = (chunk: Buffer) => {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    for (;;) {
      if (skip > 0) {
        const n = Math.min(skip, pending.length);
        (skip -= n), (pending = pending.subarray(n));
        if (skip > 0) return;
      }
      if (want) {
        if (pending.length < want.size) return;
        const data = pending.subarray(0, want.size);
        pending = pending.subarray(want.size);
        if (plistString(data, "CFBundleIdentifier") === r.bundle_id) {
          found = plistString(data, versionKey(r));
          if (!found) throw new Error(`pkg: no ${versionKey(r)} in ${want.name} of the Payload`);
          done = true;
          return;
        }
        want = undefined;
      }
      if (pending.length < 76) return;
      if (pending.subarray(0, 6).toString("latin1") !== "070707") throw new Error("pkg: the Payload is not a cpio archive in the odc format");
      const field = (at: number, n: number) => parseInt(pending.subarray(at, at + n).toString("latin1"), 8);
      const nameSize = field(59, 6);
      const fileSize = field(65, 11);
      if (!(nameSize > 0) || !(fileSize >= 0)) throw new Error("pkg: a cpio header in the Payload does not parse");
      if (pending.length < 76 + nameSize) return;
      const name = pending.subarray(76, 76 + nameSize - 1).toString("utf8");
      pending = pending.subarray(76 + nameSize);
      if (name === "TRAILER!!!") {
        done = true;
        return;
      }
      if (fileSize > 0 && fileSize < 4 * 1024 * 1024 && isAppPlist(name)) want = { name, size: fileSize };
      else skip = fileSize;
    }
  };
  const STEP = 8 * 1024 * 1024;
  async function* pieces() {
    for (let at = 0; at < length; at += STEP) yield await read(at, Math.min(at + STEP, length) - 1);
  }
  const source = Readable.from(pieces());
  const gunzip = createGunzip();
  source.on("error", (e) => gunzip.destroy(e));
  source.pipe(gunzip);
  try {
    for await (const c of gunzip) {
      take(c as Buffer);
      if (done) break;
    }
  } finally {
    source.destroy();
    gunzip.destroy();
  }
  return found;
}

/** The 7-Zip program: 7zz (the upstream build) or 7z (what Debian and Ubuntu's package "7zip" install). */
function sevenZip(): string {
  for (const p of ["7zz", "7z"]) {
    try {
      execFileSync(p, ["i"], { stdio: "ignore", timeout: 30_000 });
      return p;
    } catch {
      // not this one
    }
  }
  throw new Error("dmg: 7-Zip (7zz or 7z) is not installed");
}

/**
 * Whether 7-Zip's exit code 2 only says the file system claims more room than its image holds. A vendor that shrinks the
 * partition of a dmg without shrinking its HFS+ volume (WhatsApp since 2.27.1.19, issue #152) makes 7-Zip report
 * "Unexpected end of archive" and exit with 2, while every file on the volume is listed and extracted in full. Any other
 * error, such as an image 7-Zip cannot open at all, is still an error.
 */
export function onlyUnexpectedEnd(status: number | null, stdout: Buffer | string, stderr: string): boolean {
  if (status !== 2 || !stdout.length) return false;
  // When the error is in an archive 7-Zip opened inside another, such as the partition "4.hfs" of a dmg, it names that
  // archive on the line before "ERRORS:" (issue #154). Such a name is the only other line allowed.
  const lines = stderr.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.every((l, i) => l === "ERRORS:" || l === "Unexpected end of archive" || (lines[i + 1] === "ERRORS:" && !/error|warning/i.test(l)));
}

/** Runs 7-Zip and returns what it wrote to standard output; see onlyUnexpectedEnd for the one exit code 2 it accepts. */
export function run7z(args: string[], maxBuffer: number): Buffer {
  const r = spawnSync(sevenZip(), args, { maxBuffer, timeout: 10 * 60_000, stdio: ["ignore", "pipe", "pipe"] });
  if (r.error) throw r.error;
  const stderr = r.stderr.toString("utf8");
  if (r.status === 0 || onlyUnexpectedEnd(r.status, r.stdout, stderr)) return r.stdout;
  const why = stderr.replace(/\s+/g, " ").trim();
  throw new Error(`Command failed: 7z ${args.join(" ")} (exit ${r.status ?? r.signal})${why ? `: ${why}` : ""}`);
}

/** The paths in an archive or disk image, as 7-Zip lists them, each with the size 7-Zip gives for it (when it gives one). */
export function listEntries(file: string): { path: string; size?: number }[] {
  const out = run7z(["l", "-ba", "-slt", file], 256 * 1024 * 1024).toString("utf8");
  const entries: { path: string; size?: number }[] = [];
  for (const l of out.split("\n")) {
    if (l.startsWith("Path = ")) entries.push({ path: l.slice(7) });
    else if (l.startsWith("Size = ") && entries.length && entries[entries.length - 1]!.size === undefined && /^\d+$/.test(l.slice(7).trim())) entries[entries.length - 1]!.size = Number(l.slice(7).trim());
  }
  return entries;
}

/** The paths in an archive or disk image, as 7-Zip lists them. */
export function listPaths(file: string): string[] {
  return listEntries(file).map((e) => e.path);
}

/**
 * One file of an archive or disk image, cut to the size 7-Zip lists for it. 7-Zip (23.01 as Ubuntu packages it, and 25.01)
 * writes some files of an APFS or HFS+ volume with bytes after their end: BBEdit's binary Info.plist came out 11 bytes
 * too long, so the trailer at its end was not found and the version not read. The listed size is the file's own.
 */
export function extractFile(file: string, path: string, size: number | undefined, maxBuffer: number): Buffer {
  const out = run7z(["e", "-so", file, path], maxBuffer);
  return size !== undefined && out.length > size ? out.subarray(0, size) : out;
}

/** The app's Info.plist on a disk image. A dmg often holds one partition image (APFS, HFS+) that 7-Zip opens in a second step. */
export function pickInfoPlist(paths: string[], app: string | undefined): string | undefined {
  const plists = paths.filter((p) => /(^|\/)[^/]+\.app\/Contents\/Info\.plist$/.test(p) && (p.match(/\.app\//g) ?? []).length === 1);
  const own = app ? plists.filter((p) => p === `${app}/Contents/Info.plist` || p.endsWith(`/${app}/Contents/Info.plist`)) : plists;
  return own.sort((a, b) => a.split("/").length - b.split("/").length)[0];
}

/**
 * The path of the recipe's install.pkg among the paths 7-Zip lists in a disk image, which may start with the volume's
 * own folder. The pkg fits when its last segments fit install.pkg, with a `*` where the vendor puts the version (Adobe
 * Acrobat Reader: `AcroRdrDC_*_MUI.pkg`), as findPkg in tools/verify.ts does on a Mac. With a `*`, more than one fitting
 * package is an error, as on a Mac; a literal name takes the one nearest the top. undefined when none fits.
 */
export function pkgInImage(paths: string[], pattern: string): string | undefined {
  const depth = pattern.split("/").length;
  const fits = paths.filter((p) => {
    const segs = p.split("/");
    return segs.length >= depth && fitsPkgPattern(pattern, segs.slice(-depth).join("/"));
  }).sort((a, b) => a.length - b.length);
  if (pattern.includes("*") && fits.length > 1) throw new Error(`dmg: ${fits.length} packages fit ${pattern} (${fits.slice(0, 3).join(", ")})`);
  return fits[0];
}

/** At most this many zip archives in a disk image are opened to look for the app an installer carries. */
const MAX_ZIPS = 300;

/**
 * The Info.plist of the app with the recipe's bundle ID inside a zip archive on a disk image, for an installer that
 * carries the app packed (Adobe Creative Cloud: packages/ACC/ACCC/ACCC.pima is a zip holding Creative Cloud.app).
 * A file counts as a zip by its first bytes, not its name. Only an app not inside another app counts, and only one:
 * two different apps with that bundle ID give no version rather than a guess. undefined when there is none.
 */
export function appInZips(r: Recipe, file: string, entries: { path: string; size?: number }[], dir: string): Buffer | undefined {
  const out = join(dir, "image");
  run7z(["x", "-y", `-o${out}`, file], 64 * 1024 * 1024);
  const found = new Map<string, Buffer>();
  let opened = 0;
  for (const e of entries) {
    if (opened >= MAX_ZIPS) break;
    if (!e.size || e.size < 22 || e.size > 2 * 1024 * 1024 * 1024) continue;
    const local = join(out, e.path);
    let head: Buffer;
    try {
      const fd = openSync(local, "r");
      try {
        head = Buffer.alloc(4);
        readSync(fd, head, 0, 4, 0);
      } finally {
        closeSync(fd);
      }
    } catch {
      continue;
    }
    if (head.readUInt32LE(0) !== 0x04034b50) continue;
    opened++;
    let inner: { path: string; size?: number }[];
    try {
      inner = listEntries(local);
    } catch {
      continue;
    }
    for (const i of inner) {
      if (!/(^|\/)[^/]+\.app\/Contents\/Info\.plist$/.test(i.path) || (i.path.match(/\.app\//g) ?? []).length !== 1) continue;
      const info = extractFile(local, i.path, i.size, 8 * 1024 * 1024);
      if (plistString(info, "CFBundleIdentifier") === r.bundle_id) found.set(plistString(info, versionKey(r)) ?? "", info);
    }
  }
  if (found.size > 1) throw new Error(`dmg: ${found.size} apps with bundle ID ${r.bundle_id} in the image's zip archives (${[...found.keys()].join(", ")})`);
  return found.values().next().value;
}

/** The app's Info.plist on a disk image, or for a recipe that installs a pkg from the image the version in that pkg. */
async function dmgVersionIn(r: Recipe, file: string, dir: string, depth = 0): Promise<Buffer | string> {
  const entries = listEntries(file);
  const paths = entries.map((e) => e.path);
  const sizeOf = (p: string) => entries.find((e) => e.path === p)?.size;
  const pkg = r.install.pkg && pkgInImage(paths, r.install.pkg);
  if (pkg) {
    const bytes = extractFile(file, pkg, sizeOf(pkg), 4 * 1024 * 1024 * 1024);
    return pkgVersion(r, async (a, b) => bytes.subarray(a, b + 1));
  }
  const plist = pickInfoPlist(paths, r.install.installer?.app ?? r.install.app);
  if (plist) {
    const info = extractFile(file, plist, sizeOf(plist), 8 * 1024 * 1024);
    // The version published is always that of the app with the recipe's bundle ID. An installer app that is another
    // bundle (Adobe Creative Cloud's Install.app, 2.14, installs Creative Cloud.app, 6.11) says nothing about the app:
    // then the app is looked for in the zip archives the installer carries.
    if (!r.install.installer || plistString(info, "CFBundleIdentifier") === r.bundle_id) return info;
    const inside = appInZips(r, file, entries, dir);
    if (inside) return inside;
    throw new Error(`dmg: ${r.install.installer.app} is the installer, not ${r.bundle_id}, and no zip archive in the image holds an app with that bundle ID`);
  }
  // No app at this level: open the largest partition image inside, once.
  const part = paths.filter((p) => /\.(apfs|hfs|hfsx|img)$/i.test(p) && !p.includes("/"))[0];
  if (depth > 0 || !part) throw new Error(`dmg: no Info.plist of ${r.install.app ?? "an app"} found (${paths.length} paths${paths.length ? `, such as ${paths.slice(0, 3).join(", ")}` : ""})`);
  const sub = join(dir, `p${depth}`);
  run7z(["x", "-y", `-o${sub}`, file, part], 64 * 1024 * 1024);
  const inner = join(sub, part);
  return dmgVersionIn(r, inner, dir, depth + 1);
}

/** The version of the recipe's app in a tar archive, from its Info.plist: exactly the one at install.app. */
export function tarVersion(r: Recipe, file: string): string {
  const path = `${r.install.app}/Contents/Info.plist`;
  const v = plistString(readTarFile(file, path, 4 * 1024 * 1024), versionKey(r));
  if (!v) throw new Error(`tar: no ${versionKey(r)} in ${path}`);
  return v;
}

/** Whether a format can only be read whole: a dmg, and a tar archive, which has no list of its files to jump by. */
const readWhole = (format: string) => format === "dmg" || format === "tar";

/** Downloads the whole file to a temporary folder and reads the version there: a dmg with 7-Zip, a tar with tar, a pkg or zip as above. */
async function fullVersion(r: Recipe, link: string, max: number): Promise<{ version: string; bytes: number }> {
  const dir = mkdtempSync(join(tmpdir(), "measure-"));
  try {
    let cur = link;
    let res: Response | undefined;
    for (let hop = 0; hop < 10; hop++) {
      if (!cur.startsWith("https://")) throw new Error("download redirected to a non-https URL");
      res = await fetch(cur, { redirect: "manual", headers: { "User-Agent": USER_AGENT, "Accept-Encoding": "identity" }, signal: AbortSignal.timeout(20 * 60_000) });
      if (res.status < 300 || res.status >= 400) break;
      await res.body?.cancel().catch(() => {});
      cur = new URL(res.headers.get("location") ?? "", cur).href;
    }
    if (!res?.ok || !res.body) throw new Error(`download: HTTP ${res?.status}`);
    const file = join(dir, `app.${r.install.format}`);
    let bytes = 0;
    const counted = Readable.fromWeb(res.body as never).on("data", (c: Buffer) => {
      bytes += c.length;
      countBytes(c.length);
      if (bytes > max) counted.destroy(new Error("download larger than the budget left"));
    });
    await pipeline(counted, createWriteStream(file));
    if (r.install.format === "tar") return { version: tarVersion(r, file), bytes };
    if (r.install.format !== "dmg") {
      return { version: await withFile(file, bytes, (local) => (r.install.format === "zip" ? zipVersion(r, bytes, local, dir) : pkgVersion(r, local))), bytes };
    }
    const found = await dmgVersionIn(r, file, dir);
    const v = typeof found === "string" ? found : plistString(found, versionKey(r));
    if (!v) throw new Error(`dmg: no ${versionKey(r)}`);
    return { version: v, bytes };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * What one process may download whole to read versions, in all: the rest waits for a later run. 5 GB, or
 * OAR_READ_BUDGET_GB when the workflow splits the hour's budget over several jobs.
 */
const READ_WHOLE_BYTES = Math.max(0.1, Number(process.env.OAR_READ_BUDGET_GB) || 5) * 1024 ** 3;
const readBudget = { left: READ_WHOLE_BYTES };

/**
 * The version in the file behind `link`, read on Linux without installing: by range for a zip or pkg whose server
 * serves ranges, else the whole file (a dmg and a tar always, and a zip whose package is compressed), within what this
 * process may still download.
 */
export async function readVersion(r: Recipe, link: string, size: number | undefined): Promise<{ version: string; bytes?: number }> {
  // What a reader compares: with version_number: leading only the number at the start of what the app says.
  const got = await readRawVersion(r, link, size);
  return { ...got, version: readerVersion(r, got.version) };
}

async function readRawVersion(r: Recipe, link: string, size: number | undefined): Promise<{ version: string; bytes?: number }> {
  if (!readWhole(r.install.format) && size !== undefined && (await rangeGet(link, 0, 0).catch(() => null)) !== null) {
    const read: Reader = async (s, e) => {
      const b = await rangeGet(link, s, e);
      if (!b) throw new Error("the server ignores range requests");
      return b;
    };
    try {
      return { version: r.install.format === "zip" ? await zipVersion(r, size, read) : await pkgVersion(r, read) };
    } catch (e) {
      // A server that answers the first range but not the next ones, or a compressed package in a zip: read the whole
      // file instead.
      if (!(e instanceof WholeFileNeeded) && !/range|HTTP 4\d\d/.test((e as Error).message)) throw e;
    }
  }
  if ((size ?? 0) > readBudget.left) throw new Error("no download budget left in this run to read it whole");
  const res = await fullVersion(r, link, readBudget.left);
  readBudget.left -= res.bytes;
  return { version: res.version, bytes: res.bytes };
}

async function measure(r: Recipe, published: Map<string, { version: string; first_seen?: string }>, o: { full: boolean; headOnly: boolean; budget: { left: number } }): Promise<Measured> {
  const t0 = Date.now();
  const out: Measured = { id: r.id, format: r.install.format, ms: 0 };
  const pub = published.get(r.id);
  if (pub) (out.published_version = pub.version), pub.first_seen && (out.first_seen = pub.first_seen);
  try {
    // Only here, not at the top: tools/versions.ts imports this file while its own top level still runs, and a static
    // import back would wait for that top level for ever.
    const { head, sourceLink } = await import("./versions.ts");
    const link = await sourceLink(r);
    out.link = link;
    const h = await head(link, { userAgent: USER_AGENT });
    Object.assign(out, h.size !== undefined && { size: h.size }, h.lastModified && { last_modified: h.lastModified }, h.etag && { etag: h.etag });
    let read = 0;
    const reader: Reader = async (s, e) => {
      const b = await rangeGet(h.finalUrl, s, e);
      if (!b) throw new Error("the server ignores range requests");
      read += b.length;
      return b;
    };
    out.ranges = h.size !== undefined && (await rangeGet(h.finalUrl, 0, 0).catch(() => null)) !== null;
    if (o.headOnly) return done();
    let whole = readWhole(r.install.format) || !out.ranges;
    if (!whole) {
      out.method = "range";
      try {
        out.version = r.install.format === "zip" ? await zipVersion(r, h.size!, reader) : await pkgVersion(r, reader);
        out.bytes_read = read;
      } catch (e) {
        if (!(e instanceof WholeFileNeeded)) throw e;
        whole = true;
      }
    }
    if (whole) {
      // Without a size the download itself stops at the budget that is left.
      if (!o.full || (h.size ?? 0) > o.budget.left) {
        out.method = "skipped";
      } else {
        const res = await fullVersion(r, link, o.budget.left);
        o.budget.left -= res.bytes;
        Object.assign(out, { method: "full", bytes_read: res.bytes, version: res.version });
      }
    }
  } catch (e) {
    out.error = (e as Error).message.slice(0, 300);
  }
  return done();
  function done(): Measured {
  if (out.version && out.published_version) out.same_as_published = out.version === out.published_version;
  out.ms = Date.now() - t0;
  return out;
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const opt = (k: string) => (args.includes(k) ? args.splice(args.indexOf(k), 2)[1] : undefined);
  const previous = opt("--previous");
  const outFile = opt("--out");
  const budget = Number(opt("--budget") ?? 5e9);
  const headOnly = args.includes("--head-only") ? (args.splice(args.indexOf("--head-only"), 1), true) : false;
  const full = args.includes("--full") ? (args.splice(args.indexOf("--full"), 1), true) : false;
  if (!outFile) throw new Error("usage: node tools/measure.ts --previous <versions.json> --out <report.json> [--head-only | --full [--budget <bytes>]] [<id>...]");
  const recipes = readdirSync(join(ROOT, "recipes")).filter((f) => f.endsWith(".yaml")).sort().map((f) => checkRecipe(f, parse(readFileSync(join(ROOT, "recipes", f), "utf8"))));
  const todo = recipes.filter((r) => r.install.version_from.type === "extract" && (!args.length || args.includes(r.id)));
  const published = new Map<string, { version: string; first_seen?: string }>();
  if (previous) for (const e of (JSON.parse(readFileSync(previous, "utf8")).versions ?? []) as { id: string; version: string; first_seen?: string }[]) published.set(e.id, e);
  const left = { left: budget };
  const results: Measured[] = [];
  // pkg and zip first, a few at a time; then what may be read whole one by one: the dmgs, and zips with a package in them.
  const large = (r: Recipe) => readWhole(r.install.format) || (r.install.format === "zip" && installsPackage(r.install));
  const small = todo.filter((r) => !large(r));
  for (let i = 0; i < small.length; i += 4) results.push(...(await Promise.all(small.slice(i, i + 4).map((r) => measure(r, published, { full, headOnly, budget: left })))));
  for (const r of todo.filter(large)) results.push(await measure(r, published, { full, headOnly, budget: left }));
  writeFileSync(outFile, JSON.stringify({ measured_at: new Date().toISOString(), budget, results }, null, 2) + "\n");
  const by = (f: (m: Measured) => boolean) => results.filter(f).length;
  console.log(`${results.length} extract recipes: ${by((m) => !!m.version)} read (${by((m) => m.method === "range" && !!m.version)} by range, ${by((m) => m.method === "full" && !!m.version)} in full), ${by((m) => m.same_as_published === false)} differ from published, ${by((m) => m.method === "skipped")} skipped, ${by((m) => !!m.error)} errors`);
  console.log(`bytes read: range ${results.filter((m) => m.method === "range").reduce((a, m) => a + (m.bytes_read ?? 0), 0)}, full ${results.filter((m) => m.method === "full").reduce((a, m) => a + (m.bytes_read ?? 0), 0)}`);
  for (const m of results) if (m.error || m.same_as_published === false) console.log(`${m.id} (${m.format}): ${m.error ?? `read ${m.version}, published ${m.published_version}`}`);
}

if (import.meta.main) await main();
