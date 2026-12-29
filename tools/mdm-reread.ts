// Reads the privacy of an app again, on Linux, after the detection got better (mdm.ts DETECTOR) in a way that only
// changed that part: the names of guarded APIs in the app's files (scanCode, detected_privacy), and from DETECTOR 6 the
// usage descriptions in its localized Info.plist files (declared_privacy). Neither needs a Mac. What does need one, the
// signature and notarisation check and the install test, was already done on macOS for the very file the facts were
// read from: a download is only read when its SHA-256 is analysed.source_sha256 of the facts it updates. Any other file
// (the vendor has a newer version since), an image 7-Zip cannot open, or an app whose code exists only after its
// package's scripts ran is left out: it keeps its facts, and the macOS check reads it with the current detection, at its
// next version or in a backfill.
//
// What it writes per app is the facts on the default branch with detected_privacy replaced, declared_privacy added to,
// and analysed.privacy_reread set to when, with which detection and on which platform; everything else stays as macOS
// read it. The workflow (mdm.yml, input linux_privacy) hands these files to the same open-pr step as the macOS analysis, which checks each with
// checkMdmEntry and only writes an app whose facts changed.
//
// Vendor files are untrusted: the job that runs this has a read-only token and no secrets, and the files are only
// unpacked with 7-Zip (never mounted, run or installed) and read as bytes. 7-Zip makes no symbolic links unless asked
// to, and refuses paths outside the folder it extracts to.
//
// Usage: node tools/mdm-reread.ts <out dir> <recipe id>...
import { execFileSync, spawnSync } from "node:child_process";
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { parse } from "yaml";
import { checkMdmEntry, DETECTOR, effectiveDetector, FULL_DETECTOR, foldSignals, installLocation, localizedPrivacy, nestedBundles, readEntry, rereadable, scanCode, type MdmEntry } from "./mdm.ts";
import { checkRecipe, installsPackage, type Recipe } from "./recipe.ts";
import { bundlesIn, download, findPkg, packageApp, resolveDownload } from "./verify.ts";

const ROOT = resolve(import.meta.dirname, "..");
/** A file 7-Zip unpacks once more: a partition of a disk image, a flat package, a package's Payload. */
const MAX_ROUNDS = 6;
const MAX_FILES = 200_000;
const UNPACK_TIMEOUT_MS = 15 * 60_000;

/** The oldest 7-Zip that opens every disk image of the catalog's test set: 23 cannot read LZFSE- or LZMA-compressed ones. */
export const MIN_7ZIP = 25;

/** The major version in the first lines of `7z i`: "7-Zip (z) 25.01 (x64) : ..." or "7-Zip [64] 26.00 : ...". */
export function sevenZipVersion(info: string): number | null {
  const m = /^7-Zip(?: \([a-z]\)| \[\d+\])? (\d+)\.\d+/m.exec(info);
  return m ? Number(m[1]) : null;
}

/** The 7-Zip program: 7zz (the upstream build) or 7z (what Debian and Ubuntu's package "7zip" install), MIN_7ZIP or later. */
export function sevenZip(): string {
  for (const p of ["7zz", "7z"]) {
    const r = spawnSync(p, ["i"], { encoding: "utf8", timeout: 30_000, maxBuffer: 16 << 20 });
    if (r.status !== 0) continue;
    const v = sevenZipVersion(r.stdout);
    if (v === null || v < MIN_7ZIP) throw new Error(`${p} is 7-Zip ${v ?? "of an unknown version"}; ${MIN_7ZIP} or later is needed for compressed disk images`);
    return p;
  }
  throw new Error("7-Zip (7zz or 7z) is not installed");
}

function head(file: string, n: number): Buffer {
  const b = Buffer.alloc(n);
  const fd = openSync(file, "r");
  try {
    return b.subarray(0, readSync(fd, b, 0, n, 0));
  } finally {
    closeSync(fd);
  }
}

/** What a file inside an unpacked image or package still is: something 7-Zip opens once more, or nothing to do. */
export function innerKind(name: string, start: Buffer): "partition" | "xar" | "payload" | "archive" | null {
  if (start.subarray(0, 4).toString("latin1") === "xar!") return "xar";
  if (name === "Payload") return "payload";
  // A disk image unpacks into its partitions (0.MBR, 4.apfs, 0.Whole_Disk ...); the file system is in the large one.
  if (/(^|\.)(apfs|hfs|hfsx|Whole_Disk)$/i.test(name) || /^\d+\.(Apple_HFS|Apple_HFSX|Apple_APFS|disk image)/i.test(name)) return "partition";
  // What a Payload unpacks to: a cpio archive, or one more compression around it.
  if (start.subarray(0, 6).toString("latin1") === "070707" || start.subarray(0, 6).toString("latin1") === "070701" || (start[0] === 0x1f && start[1] === 0x8b)) return "archive";
  return null;
}

/**
 * Unpacks one file with 7-Zip. A flat package is opened as xar by name: 7-Zip would otherwise see the gzip of a
 * component package's Payload in it and unpack only that. A link 7-Zip refuses to make (a disk image's shortcut to
 * /Applications, a framework's Versions/Current) is the only error it may report: the files such a link points to are
 * unpacked where they are. Any other error means some files are missing, and a scan of what is there could show less
 * privacy than the app has.
 */
export function extract(sz: string, file: string, to: string): boolean {
  mkdirSync(to, { recursive: true });
  const type = head(file, 4).toString("latin1") === "xar!" ? ["-txar"] : [];
  const r = spawnSync(sz, ["x", "-y", "-bd", "-bso0", "-bsp0", ...type, `-o${to}`, file], { stdio: ["ignore", "ignore", "pipe"], timeout: UNPACK_TIMEOUT_MS, maxBuffer: 16 << 20 });
  if (r.status === 0 || r.status === 1) return true;
  if (r.status !== 2) return false;
  const errors = String(r.stderr).split("\n").filter((l) => /error/i.test(l));
  return errors.length > 0 && errors.every((l) => /^ERROR: Dangerous link (path|via another link) was ignored : /.test(l));
}

function files(dir: string): string[] {
  const out: string[] = [];
  const stack = [dir];
  while (stack.length && out.length < MAX_FILES) {
    const d = stack.pop()!;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile()) out.push(p);
    }
  }
  return out;
}

/**
 * Unpacks a download into `to` the way a Mac would see it: a disk image's file system, a zip's files, and every
 * package expanded as pkgutil --expand-full does (<component>.pkg/PackageInfo next to a Payload folder). A partition
 * or file 7-Zip cannot open is left as it is; finding the app then fails, and the app is left to macOS.
 */
export function unpack(file: string, to: string, sz = sevenZip(), format?: string): void {
  if (!extract(sz, file, to)) throw new Error("7-Zip could not open the download");
  // A tar archive: 7-Zip takes off the compression first, which leaves one file, the tar itself.
  if (format === "tar") {
    const [only, ...more] = files(to);
    const tmp = `${to}.tar`;
    if (!only || more.length || !extract(sz, only, tmp)) throw new Error("7-Zip could not open the tar archive");
    rmSync(to, { recursive: true, force: true });
    renameSync(tmp, to);
  }
  for (let round = 0; round < MAX_ROUNDS; round++) {
    let changed = false;
    for (const f of files(to)) {
      let kind;
      try {
        kind = innerKind(basename(f), head(f, 8));
      } catch {
        continue;
      }
      if (!kind || kind === "archive") continue;
      const tmp = `${f}.unpack`;
      if (!extract(sz, f, tmp)) {
        rmSync(tmp, { recursive: true, force: true });
        continue;
      }
      rmSync(f);
      if (kind === "payload") {
        // gzip around cpio: unpack until the files are there, into the folder named Payload.
        for (let i = 0; i < 3; i++) {
          const inner = readdirSync(tmp);
          const only = inner.length === 1 ? join(tmp, inner[0]!) : null;
          if (!only || !lstatSync(only).isFile() || innerKind(basename(only), head(only, 8)) !== "archive") break;
          const next = `${tmp}.${i}`;
          if (!extract(sz, only, next)) break;
          rmSync(tmp, { recursive: true, force: true });
          renameSync(next, tmp);
        }
      }
      renameSync(tmp, f);
      changed = true;
    }
    if (!changed) return;
  }
}

/** The bundle ID in an Info.plist: from XML, or for a binary one only whether it holds `want` (its strings are raw bytes). */
export function bundleIdOf(bundle: string, want: string): string | null {
  let b: Buffer;
  try {
    b = readFileSync(join(bundle, "Contents/Info.plist"));
  } catch {
    return null;
  }
  if (b.subarray(0, 6).toString("latin1") === "bplist") return b.includes(Buffer.from(want, "latin1")) ? want : null;
  return /<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/.exec(b.toString("utf8"))?.[1]?.trim() ?? null;
}

/** Folders below `root` whose path ends in `rel` (install.app, maybe in a folder), shallowest first. */
function byPath(root: string, rel: string, depth = 8): string[] {
  const out: string[] = [];
  const want = rel.replace(/^\/+|\/+$/g, "");
  const walk = (d: string, left: number) => {
    if (left < 0) return;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const p = join(d, e.name);
      if (p.endsWith(`/${want}`)) out.push(p);
      else if (!e.name.endsWith(".app")) walk(p, left - 1);
    }
  };
  walk(root, depth);
  return out.sort((a, b) => a.split("/").length - b.split("/").length);
}

/** Each Payload folder with where its component installs it, anywhere in the unpacked download. */
export function payloadRootsIn(root: string): { root: string; location: string }[] {
  const out: { root: string; location: string }[] = [];
  const walk = (d: string, left: number) => {
    if (left < 0) return;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const p = join(d, e.name);
      if (e.name === "Payload") out.push({ root: p, location: installLocation(join(d, "PackageInfo")) });
      else if (!e.name.endsWith(".app")) walk(p, left - 1);
    }
  };
  walk(root, 10);
  return out.sort((a, b) => (a.root < b.root ? -1 : 1));
}

/** Whether a bundle has code: a Mach-O file in Contents/MacOS. Not so for an app its package's scripts unpack. */
function hasCode(app: string): boolean {
  const dir = join(app, "Contents/MacOS");
  if (!existsSync(dir)) return false;
  const MACHO = new Set([0xfeedfacf, 0xfeedface, 0xcffaedfe, 0xcefaedfe, 0xcafebabe, 0xbebafeca]);
  return readdirSync(dir, { withFileTypes: true }).some((e) => {
    try {
      return e.isFile() && MACHO.has(head(join(dir, e.name), 4).readUInt32BE(0));
    } catch {
      return false;
    }
  });
}

/** The app of a recipe in an unpacked download, and the package payloads, as tools/verify.ts finds them on the Mac. */
export function locate(r: Recipe, root: string): { app: string; roots: { root: string; location: string }[] } {
  const idOf = (a: string) => bundleIdOf(a, r.bundle_id!);
  const pkgMode = installsPackage(r.install);
  if (!pkgMode) {
    const apps = byPath(root, r.install.app!).filter((a) => idOf(a) === r.bundle_id);
    if (!apps.length) throw new Error(`no ${r.install.app} with bundle ID ${r.bundle_id} in the unpacked download`);
    return { app: apps[0]!, roots: [] };
  }
  // A package inside a disk image or zip (install.pkg) is unpacked with the rest; its payloads are where the app is.
  if (r.install.pkg && !findPkg(root, r.install.pkg).length && !payloadRootsIn(root).length) throw new Error(`no package ${r.install.pkg} in the unpacked download`);
  const roots = payloadRootsIn(root);
  if (!roots.length) throw new Error("no package payload in the unpacked download");
  const expanded = expandedOf(roots[0]!.root);
  const name = r.install.bundle === undefined ? null : basename(r.install.bundle);
  const found = name !== null ? bundlesIn(expanded, name, r.bundle_id!, idOf) : [];
  const app = name !== null ? (found.length === 1 ? found[0]! : null) : (packageApp(expanded, r.bundle_id!, idOf)?.app ?? null);
  if (!app) throw new Error(`no app with bundle ID ${r.bundle_id} in the package`);
  return { app, roots: payloadRootsIn(root) };
}

/** The expanded package a payload belongs to: the folder with Distribution above its component, or the component itself. */
function expandedOf(payload: string): string {
  const component = dirname(payload);
  return existsSync(join(dirname(component), "Distribution")) ? dirname(component) : component;
}

/**
 * The facts with the privacy read again: detected_privacy from the app and every file its package installs, the same
 * way inspect() reads it; declared_privacy with what the localized Info.plist files of the app and of the login items
 * inside it add (DETECTOR 6 only adds to what macOS read from the Info.plist); and analysed.privacy_reread set.
 * Nothing else changes.
 */
export function reread(entry: MdmEntry, app: string, roots: { root: string; location: string }[], now: Date): MdmEntry {
  const scanned = new Set<string>();
  const installedPath = (file: string): string => {
    const x = roots.find((r) => file.startsWith(r.root + "/"));
    return x ? join(x.location, relative(x.root, file)) : file;
  };
  const hits = scanCode(app, (f) => relative(app, f), scanned);
  for (const x of roots) hits.push(...scanCode(x.root, installedPath, scanned));
  return {
    ...entry,
    analysed: { ...entry.analysed!, privacy_reread: { at: now.toISOString().replace(/\.\d{3}Z$/, "Z"), detector: DETECTOR, platform: "linux" } },
    declared_privacy: [...new Set([...(entry.declared_privacy ?? []), ...localizedDeclared(app)])].sort(),
    detected_privacy: foldSignals(hits),
  };
}

/** What inspect() reads from localized Info.plist files: of the app, and of the login items of it and its helper apps. */
function localizedDeclared(app: string): string[] {
  const out = new Set(localizedPrivacy(app));
  for (const b of [app, ...nestedBundles(app)]) {
    const dir = join(b, "Contents/Library/LoginItems");
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir).filter((f) => f.endsWith(".app")).sort()) for (const p of localizedPrivacy(join(dir, f))) out.add(p);
  }
  return [...out];
}

/** Why an app is not read again here, or null when it is. */
export function skipReason(e: MdmEntry | null): string | null {
  if (!e || e.status !== "analysed") return "no analysed facts";
  if (rereadable(e.analysed)) return null;
  if (effectiveDetector(e.analysed) >= DETECTOR) return "already read with the current detection";
  if (!e.analysed?.source_sha256) return "the facts do not name the file they were read from";
  return `its facts were read with a detection before ${FULL_DETECTOR}: only macOS reads those again`;
}

async function main(): Promise<void> {
  const [out, ...ids] = process.argv.slice(2);
  if (!out || !ids.length) throw new Error("usage: node tools/mdm-reread.ts <out dir> <recipe id>...");
  mkdirSync(out, { recursive: true });
  const sz = sevenZip();
  const lines: string[] = [];
  let read = 0;
  for (const id of ids) {
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(id)) throw new Error(`bad recipe id: ${id}`);
    const t0 = Date.now();
    const work = mkdtempSync(join(tmpdir(), `reread-${id}-`));
    let note: string;
    try {
      const r = checkRecipe(`${id}.yaml`, parse(readFileSync(join(ROOT, "recipes", `${id}.yaml`), "utf8")));
      const raw = readEntry(join(ROOT, "mdm"), id);
      const entry = raw === null ? null : checkMdmEntry(raw, r);
      const skip = skipReason(entry);
      if (skip) throw new Error(skip);
      const { url } = await resolveDownload(r);
      const file = join(work, "download");
      const got = await download(url, file);
      if (got.sha256 !== entry!.analysed!.source_sha256) throw new Error("the vendor serves another file than the one macOS checked; the macOS check reads it");
      const dir = join(work, "x");
      unpack(file, dir, sz, r.install.format);
      rmSync(file);
      const { app, roots } = locate(r, dir);
      if (!hasCode(app)) throw new Error("the app has no code before its package's scripts run; the macOS install test reads it");
      const next = checkMdmEntry(reread(entry!, app, roots, new Date()), r);
      writeFileSync(join(out, `${id}.json`), JSON.stringify(next, null, 2) + "\n");
      read++;
      const was = (entry!.detected_privacy ?? []).map((d) => `${d.service} ${d.level}`).sort().join(", ");
      const now = (next.detected_privacy ?? []).map((d) => `${d.service} ${d.level}`).sort().join(", ");
      note = was === now ? "read again, the same" : `read again: ${now || "nothing"} (was ${was || "nothing"})`;
    } catch (e) {
      note = `left out: ${(e as Error).message}`;
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
    const line = `${id}: ${note} (${Math.round((Date.now() - t0) / 1000)} s)`;
    console.log(line);
    lines.push(`- ${line}`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, `## Privacy read again on Linux (detection ${DETECTOR})\n\n${read} of ${ids.length} read again.\n\n${lines.join("\n")}\n`, { flag: "a" });
}

if (import.meta.main) await main();
