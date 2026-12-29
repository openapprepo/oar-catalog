// macOS runner for an app request: drafts a recipe from the real download, then checks it like the recipe check does.
//
//   1. download the URL from the request and open it (dmg, zip, tar or pkg);
//   2. read the app itself: bundle ID, version, Developer ID Team ID and vendor, and the icon;
//   3. add what the Installomator label and the Homebrew cask know (the same draft logic as tools/import-local.ts);
//   4. run tools/verify.ts on the draft, with the install and uninstall test.
// Writes <out>/recipes/<id>.yaml, <out>/icons/<id>-512.avif and -128.avif, <out>/draft.json and <out>/report.md, and
// <out>/mdm/<id>.json with the MDM facts when the check could read them (tools/mdm.ts).
// Whatever the sources do not settle stays REVIEW, so the pull request cannot be merged before a person finishes it.
//
// Usage: node tools/draft.ts --labels <Installomator>/fragments/labels --body-file body.md --out <dir> [--install] [--self-test]
import { execFileSync } from "node:child_process";
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { stringify } from "yaml";
import { draftRecipe, findCask, readLabels, recipeId, type LabelInfo } from "./import-local.ts";
import { stopFlag } from "./accepted.ts";
import { attachDmg } from "./dmg.ts";
import { stopMark, type CaskMark } from "./homebrew.ts";
import { parseRequest } from "./precheck.ts";
import { comparableVersion, githubAsset, leadingNumber, githubRelease, sameVersion, tagPrefix, versionInFileName, type Recipe } from "./recipe.ts";
import { TAR_NAME_RE, tarCompression, unpackTar } from "./tar.ts";
import { adoptPayload, download, packageInfoAppName, packedApp, parseAppcast, parseElectron, payloadBundles, pkgSignature, report, siteOf, verifyRecipe, type InstallFound, type Result } from "./verify.ts";

const ROOT = resolve(import.meta.dirname, "..");
const REVIEW = "REVIEW";
type Json = Record<string, unknown>;

const sh = (cmd: string, args: string[]) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], input: "Y\n", timeout: 10 * 60_000 });
const both = (cmd: string, args: string[]) => {
  try {
    return execFileSync("/bin/sh", ["-c", '"$0" "$@" 2>&1', cmd, ...args], { encoding: "utf8" });
  } catch (e) {
    return String((e as { stdout?: string }).stdout ?? "");
  }
};
const plist = (app: string, key: string): string | null => {
  try {
    return execFileSync("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", join(app, "Contents/Info.plist")], { encoding: "utf8" }).trim();
  } catch {
    return null;
  }
};
/** The items of one kind at the top of an opened download, by name: hidden names and uninstallers are skipped. */
export const entries = (dir: string, ext: string) => (existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith(ext) && !n.startsWith(".") && !isUninstaller(n)) : []);

/**
 * An uninstaller that a disk image or archive carries next to the real installer ("Uninstall.app" beside "Install.pkg"
 * in GPG Suite, #544; "Foo Uninstaller.app"). It is never the app a request asks for, so a draft looks past it.
 */
export function isUninstaller(name: string): boolean {
  return /uninstall/i.test(basename(name));
}

/**
 * The format from the file's first bytes; a dmg has no magic at the start, the attach decides. A dmg can start with its
 * first compressed block, so with the bytes of a bzip2 or xz file: the "koly" block 512 bytes before its end tells it
 * from a tar archive. Only those bytes are read: a download over 2 GiB cannot be read whole into a Buffer (Ableton Live, Rider; #432, #286).
 */
export function formatOf(file: string): Format {
  const buf = Buffer.alloc(6);
  const end = Buffer.alloc(4);
  const fd = openSync(file, "r");
  try {
    readSync(fd, buf, 0, 6, 0);
    const size = fstatSync(fd).size;
    if (size >= 512) readSync(fd, end, 0, 4, size - 512);
  } finally {
    closeSync(fd);
  }
  const head = buf.toString("latin1", 0, 4);
  if (head === "PK\u0003\u0004") return "zip";
  if (head === "xar!") return "pkg";
  return tarCompression(buf) && end.toString("latin1") !== "koly" ? "tar" : "dmg";
}

type Format = Recipe["install"]["format"];

interface Found {
  format: Format;
  /** Path of the app to read (inside the opened download). */
  app: string;
  /** install.app or install.pkg, relative to the root of the dmg, zip or tar. */
  inner: { app?: string; pkg?: string };
  /** The app's file name once installed. */
  appFile: string;
  /** Where it is installed, below /Applications: "App.app", or "<folder>/App.app" (rule F, or a package's install-location). */
  installed: string;
  /** Points for the reviewer that only opening the download shows. */
  review?: string[];
}

/**
 * Real folders (never a symbolic link, such as the Applications link in almost every disk image) one level below `dir`
 * that hold a real <App>.app folder, as "<folder>/<App>.app", sorted. Hidden names and uninstallers are skipped.
 */
export function appsOneFolderDown(dir: string): string[] {
  const real = (d: string) => (existsSync(d) ? readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".")) : []);
  return real(dir)
    .filter((e) => !e.name.endsWith(".app"))
    .flatMap((e) => real(join(dir, e.name)).filter((a) => a.name.endsWith(".app") && !isUninstaller(a.name)).map((a) => `${e.name}/${a.name}`))
    .sort();
}

/**
 * The packages one folder down in a disk image or zip ("Adobe Acrobat/Acrobat Installer.pkg"): a flat package is a file, an
 * older bundle package a folder. Like appsOneFolderDown, only real folders and files are followed, never a symbolic link.
 */
export function pkgsOneFolderDown(dir: string): string[] {
  const list = (d: string) => (existsSync(d) ? readdirSync(d, { withFileTypes: true }).filter((e) => !e.name.startsWith(".")) : []);
  return list(dir)
    .filter((e) => e.isDirectory() && !e.name.endsWith(".app") && !e.name.endsWith(".pkg"))
    .flatMap((e) => list(join(dir, e.name)).filter((p) => p.name.endsWith(".pkg") && !isUninstaller(p.name) && (p.isFile() || p.isDirectory())).map((p) => `${e.name}/${p.name}`))
    .sort();
}

/**
 * Packages at the top of a disk image or zip whose names start with "." (Jump Desktop Connect's `.jdc.sparkle_guided.pkg`,
 * #368): Finder hides them, but they are the installer when nothing else is there. Only real files or folders.
 */
export function hiddenPkgs(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.name.startsWith(".") && e.name.endsWith(".pkg") && !isUninstaller(e.name) && (e.isFile() || e.isDirectory()))
    .map((e) => e.name)
    .sort();
}

/**
 * The app of an expanded package, for a draft, which does not know the bundle ID yet: the first *.app folder as before,
 * except that apps inside a payload folder that is itself a bundle are that bundle's helpers. Such a payload (rule P)
 * counts as the app when no other *.app is found; it is renamed to its installed name and `installed` comes from the
 * package's install-location. An install-location two folders down ("OpenVPN Connect/tmp/OpenVPN Connect.app") is
 * one the package's scripts move away from: the draft guesses the first folder and asks the reviewer to check.
 *
 * A package with more than one app (WiFiman Desktop next to WiFiman Companion, #440; Windows App, #190; Acrobat Reader,
 * #187): the app named like the request (`hint`) comes first, then the app nearest the top of its payload, then the
 * first found as before. More than one candidate is a point for the reviewer.
 */
export function pickPackageApp(expanded: string, hint?: string): { app: string; installed: string; review?: string[] } {
  const bundles = payloadBundles(expanded);
  const apps: string[] = [];
  const walk = (d: string, depth: number) => {
    if (depth < 0) return;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      if (e.name.endsWith(".app")) apps.push(join(d, e.name));
      else walk(join(d, e.name), depth - 1);
    }
  };
  walk(expanded, 4);
  const candidates = apps.filter((a) => existsSync(join(a, "Contents/Info.plist")) && !bundles.some((b) => a.startsWith(b.payload + "/")));
  const ranked = rankPackageApps(candidates, expanded, hint)[0];
  // A payload that is itself an app (rule P) named like the request beats an app named less like it: WiFiman's own app
  // is such a payload, next to "WiFiman Companion.app" in a helper's package (#440).
  const better = hint ? bundles.filter((b) => nameScore(basename(b.location), hint) < (ranked ? nameScore(basename(ranked), hint) : 3)).sort((x, y) => nameScore(basename(x.location), hint) - nameScore(basename(y.location), hint))[0] : undefined;
  const app = better ? undefined : ranked;
  const names = [...candidates.map((a) => basename(a)), ...bundles.map((b) => basename(b.location))];
  if (app) {
    const others = names.filter((n) => n !== basename(app));
    return {
      app,
      installed: basename(app),
      ...(others.length ? { review: [`install: the package holds more than one app; the draft took ${basename(app)}, not ${others.join(", ")}: check which one the request means`] } : {}),
    };
  }
  const bundle = better ?? bundles[0];
  if (!bundle) throw new Error("no app found in the package payload");
  const segs = bundle.location.slice("/Applications/".length).split("/");
  const others = names.filter((n) => n !== basename(bundle.location));
  const more = others.length ? [`install: the package holds more than one app; the draft took ${basename(bundle.location)}, not ${others.join(", ")}: check which one the request means`] : [];
  if (segs.length <= 2) return { app: adoptPayload(bundle), installed: segs.join("/"), ...(more.length ? { review: more } : {}) };
  const installed = `${segs[0]}/${segs.at(-1)}`;
  return {
    app: adoptPayload(bundle),
    installed,
    review: [`install: the package's install-location is ${bundle.location}, two folders down; its scripts likely move the app. The draft assumes /Applications/${installed}: check where it ends up and fix uninstall.remove`, ...more],
  };
}

/** Letters and digits only, lower case: "WiFiman Desktop.app" and "wifiman-desktop" compare equal. */
const nameKey = (s: string): string => s.replace(/\.app$/i, "").toLowerCase().replace(/[^a-z0-9]/g, "");
/** How well an app's name fits the request's: 0 the same, 1 one holds the other, 2 not. */
export function nameScore(app: string, hint: string): number {
  const k = nameKey(app);
  const want = nameKey(hint);
  if (!k || !want) return 2;
  if (k === want) return 0;
  return k.includes(want) || want.includes(k) ? 1 : 2;
}

/**
 * The apps of a package, best first: named like the request (the same name, else one name holding the other), then
 * fewest folders below the expanded package, then the order they were found in. Without a hint only the depth counts.
 */
export function rankPackageApps(apps: string[], expanded: string, hint?: string): string[] {
  const score = (a: string): number => (hint ? nameScore(basename(a), hint) : 0);
  const depth = (a: string): number => a.slice(expanded.length).split("/").filter(Boolean).length;
  return apps.map((a, i) => ({ a, i })).sort((x, y) => score(x.a) - score(y.a) || depth(x.a) - depth(y.a) || x.i - y.i).map((x) => x.a);
}

function open(file: string, work: string, hint?: string): { found: Found; detach: () => void } {
  const format = formatOf(file);
  let detach = () => {};
  const pkgApp = (pkg: string): { app: string; installed: string; review?: string[] } => {
    const out = join(work, "pkg");
    sh("/usr/sbin/pkgutil", ["--expand-full", pkg, out]);
    return pickPackageApp(out, hint);
  };
  if (format === "zip") {
    const dir = join(work, "zip");
    sh("/usr/bin/ditto", ["-x", "-k", file, dir]);
    const inner = entries(dir, ".app")[0] ?? appsOneFolderDown(dir)[0];
    if (!inner) {
      // No app: a package, at the top, else one folder down, else hidden at the top. Only a flat one: a reader installs
      // no bundle package (a folder) from a zip.
      const flat = (p: string) => lstatSync(join(dir, p)).isFile();
      const hidden = hiddenPkgs(dir).filter(flat)[0];
      const pkg = entries(dir, ".pkg").filter(flat)[0] ?? pkgsOneFolderDown(dir).filter(flat)[0] ?? hidden;
      if (!pkg) throw new Error("no .app or .pkg in the zip");
      const inside = pkgApp(join(dir, pkg));
      const review = [...(inside.review ?? []), ...(pkg === hidden ? [`install.pkg: the only package is hidden (${hidden}); check that the vendor means it to be installed`] : [])];
      return { found: { format, app: inside.app, inner: { pkg }, appFile: basename(inside.app), installed: inside.installed, review: review.length ? review : undefined }, detach };
    }
    // Rule F: an app one folder down installs into that folder of /Applications.
    return { found: { format, app: join(dir, inner), inner: { app: inner }, appFile: basename(inner), installed: inner }, detach };
  }
  if (format === "tar") {
    // Only an app: a recipe takes no package or installer from a tar archive.
    const dir = join(work, "tar");
    unpackTar(file, dir);
    const inner = entries(dir, ".app")[0] ?? appsOneFolderDown(dir)[0];
    if (!inner) throw new Error("no .app in the tar archive");
    return { found: { format, app: join(dir, inner), inner: { app: inner }, appFile: basename(inner), installed: inner }, detach };
  }
  if (format === "pkg") {
    const { app, installed, review } = pkgApp(file);
    return { found: { format, app, inner: {}, appFile: basename(app), installed, review }, detach };
  }
  const mnt = join(work, "mnt");
  detach = attachDmg(file, mnt, work).detach;
  const app = entries(mnt, ".app")[0];
  if (app) return { found: { format, app: join(mnt, app), inner: { app }, appFile: app, installed: app }, detach };
  const pkg = entries(mnt, ".pkg")[0];
  if (pkg) {
    const inside = pkgApp(join(mnt, pkg));
    return { found: { format, app: inside.app, inner: { pkg }, appFile: basename(inside.app), installed: inside.installed, review: inside.review }, detach };
  }
  // Nothing at the top: an app one folder down ("KiCad/KiCad.app"), installed into that folder (rule F).
  const nested = appsOneFolderDown(mnt)[0];
  if (!nested) {
    // Else a package one folder down ("Adobe Acrobat/Acrobat Installer.pkg"; #367, #368): install.pkg names its path.
    // Last, a package hidden at the top (".jdc.sparkle_guided.pkg"; #368): install.pkg may name it, and the report says so.
    const hidden = hiddenPkgs(mnt)[0];
    const nestedPkg = pkgsOneFolderDown(mnt)[0] ?? hidden;
    if (!nestedPkg) throw new Error("no .app or .pkg at the top of the disk image, nor one folder down, nor a hidden one at the top");
    const inside = pkgApp(join(mnt, nestedPkg));
    const review = [...(inside.review ?? []), ...(nestedPkg === hidden ? [`install.pkg: the only package is hidden (${hidden}); check that the vendor means it to be installed`] : [])];
    return { found: { format, app: inside.app, inner: { pkg: nestedPkg }, appFile: basename(inside.app), installed: inside.installed, review: review.length ? review : undefined }, detach };
  }
  return { found: { format, app: join(mnt, nested), inner: { app: nested }, appFile: basename(nested), installed: nested }, detach };
}

/** The kind of file an appcast item offers, from the extension of its enclosure URL's path. */
export function enclosureKind(url: string): Format | "other" {
  let path: string;
  try {
    path = new URL(url).pathname.toLowerCase();
  } catch {
    return "other";
  }
  if (path.endsWith(".dmg")) return "dmg";
  if (path.endsWith(".pkg") || path.endsWith(".mpkg")) return "pkg";
  if (path.endsWith(".zip")) return "zip";
  if (TAR_NAME_RE.test(path)) return "tar";
  return "other";
}

/**
 * What a draft does with an appcast whose first item offers `kind` while the requested download is `requested`:
 *   same      the appcast gives version and download as it is;
 *   zip       the appcast offers a zip: format zip, and the app is looked up in that zip;
 *   fixed     another type (a tar archive, which is often the update archive of an app that has a dmg too, a delta,
 *             unknown): keep the requested link as a fixed
 *             install.download and take only the version from the appcast, when the requested link is a "latest" link;
 *   review    the same, but the requested link names a version, so it is no "latest" link: a person decides.
 */
export function appcastPlan(kind: ReturnType<typeof enclosureKind>, requested: Format, requestedIsLatest: boolean): "same" | "zip" | "fixed" | "review" {
  if (kind === requested) return "same";
  if (kind === "zip") return "zip";
  return requestedIsLatest ? "fixed" : "review";
}

/**
 * What a draft should tell a reviewer about the redirect of https://github.com/<repo>/releases/latest: null when it
 * points at a tag of the same repository; a note when it points at another repository (it moved) or nowhere.
 */
export function githubRedirectNote(location: string | null, repo: string): string | null {
  if (!location) return `GitHub: https://github.com/${repo}/releases/latest does not redirect; the repository has no published release`;
  const m = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/releases\//i.exec(location);
  if (!m) return `GitHub: the latest release of ${repo} redirects outside its releases (${location.slice(0, 120)})`;
  if (m[1]!.toLowerCase() !== repo.toLowerCase()) return `GitHub: ${repo} redirects to another repository, ${m[1]}; the repository probably moved, use the new name in version_from.repo`;
  return null;
}

/**
 * The repository the latest release of `repo` now lives in, when https://github.com/<repo>/releases/latest redirects to a
 * tag of another repository (it was renamed or moved, as GitHub keeps the old name redirecting); null otherwise.
 */
export function movedRepo(location: string | null, repo: string): string | null {
  // GitHub answers the old name with the same path under the new one (".../releases/latest"), or with the tag itself.
  const m = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/releases\/(?:tag\/[^/]+|latest)$/i.exec(location ?? "");
  return m && m[1]!.toLowerCase() !== repo.toLowerCase() ? m[1]! : null;
}

/**
 * The tag prefix a draft can propose when a release tag is the app's own version behind fixed text ("Version-3.14.1",
 * "desktop-v0.9.29", "prod-app-v5.5.13"): the text before the version, without a "v" or "V" right before it, when that
 * text is a tag prefix the recipe format accepts, holds no digit (so it does not change with the version) and ends in
 * "-", "_", "@" or ".". Null when the tag is not prefix + version.
 */
export function proposedTagPrefix(tag: string, appVersion: string | null): string | null {
  if (!appVersion) return null;
  // The latest release can be newer than the app in the requested download: then the version at the end of the tag
  // counts when it has as many parts as the app's. The recipe check still compares it with the app it downloads.
  let version = appVersion;
  if (!tag.endsWith(appVersion)) {
    const m = /(\d+(?:\.\d+)*)$/.exec(tag);
    if (!m || m[1]!.split(".").length !== appVersion.split(".").length) return null;
    version = m[1]!;
  }
  const prefix = tag.slice(0, -version.length).replace(/[vV]$/, "");
  return prefix && !/\d/.test(prefix) && /[-_@.]$/.test(prefix) && tagPrefix(prefix) ? prefix : null;
}

/**
 * For an app whose version always carries a word, a letter or a build tag ("2.3.0d", "1.9.10-984740bc"), which a
 * reader cannot compare: add version_number: leading to the draft (after version_key, else after category) and return
 * the note a person sees, who confirms it. Null, and the draft unchanged, when the version is comparable as it is,
 * has no number at its start, or the draft already says how to read it.
 */
export function proposeLeading(recipe: Json, said: string | null): string | null {
  if (!said || comparableVersion(said) || recipe.version_number !== undefined || recipe.version_build !== undefined) return null;
  const lead = leadingNumber(said);
  if (!lead) return null;
  const entries = Object.entries(recipe);
  const key = entries.some(([k]) => k === "version_key") ? "version_key" : "category";
  entries.splice(entries.findIndex(([k]) => k === key) + 1, 0, ["version_number", "leading"]);
  for (const k of Object.keys(recipe)) delete recipe[k];
  Object.assign(recipe, Object.fromEntries(entries));
  return `version_number: the app says ${said}, which a reader cannot compare; the draft sets version_number: leading, so ${lead} counts. Check that the source says the same kind of version`;
}

/** -1, 0 or 1 for dotted versions such as 2.8.0 and 2.10; non-numeric parts are ignored. */
export function compareVersions(a: string, b: string): number {
  const x = a.split(/[^0-9]+/).filter(Boolean).map(Number);
  const y = b.split(/[^0-9]+/).filter(Boolean).map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

/**
 * The Sparkle feed the app names in its Info.plist (SUFeedURL), when it can serve as version_from: https, no user name or
 * password, and on the same site as the download or the homepage. A feed elsewhere is only mentioned for review.
 */
export function sparkleFeed(feed: string | null, download: string, homepage: string): { feed: string | null; note: string | null } {
  if (!feed) return { feed: null, note: null };
  let u: URL;
  try {
    u = new URL(feed);
  } catch {
    return { feed: null, note: `the app's Sparkle feed (SUFeedURL) is not a URL: ${feed.slice(0, 100)}` };
  }
  if (u.protocol !== "https:" || u.username || u.password) return { feed: null, note: `the app's Sparkle feed is not plain https: ${feed}` };
  const site = siteOf(u.hostname);
  if (site !== siteOf(new URL(download).hostname) && site !== siteOf(new URL(homepage).hostname)) {
    return { feed: null, note: `the app's Sparkle feed ${feed} is not on the site of the download or the homepage; check who runs it before using it` };
  }
  return { feed, note: null };
}

/**
 * A fixed "latest" link without a feed: a draft makes it extract, so CI publishes the version it reads from the file in
 * versions.json and a Mac knows the version without downloading.
 */
export function fixedLatest(vf: unknown): boolean {
  return typeof vf === "object" && vf !== null && (vf as Record<string, unknown>).type === "extract";
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * A source the Mac can read itself for a fixed "latest" link, tried before extract (README: feed, electron, redirect,
 * then extract). `appVersion` is the version of the app in the downloaded file: a source counts only when it says that
 * same version, so a Mac never sees an app as forever out of date.
 * - electron: a latest-mac.yml in the folder the link ends in, with a file of the recipe's format named after the file
 *   the link served (or the only such file), taken through `asset`. The recipe then holds no download.
 * - redirect: the file name the link ends at names the version.
 * Returns null when neither fits; only feeds and HEAD requests, never the app.
 */
export async function vendorSource(download: string, format: string, appVersion: string, fetchFn: FetchLike = fetch): Promise<{ vf: Record<string, string>; download: boolean; note: string } | null> {
  let end: string;
  try {
    const res = await fetchFn(download, { method: "HEAD", headers: { "User-Agent": "oar-catalog-draft", "Accept-Encoding": "identity" }, signal: AbortSignal.timeout(30_000) });
    // As a Mac asks: a HEAD only, answered with 200 over https. A server that refuses HEAD gets no source a Mac reads.
    if (res.status !== 200 || !res.url.startsWith("https://")) return null;
    end = res.url.replace(/[?#].*$/, "");
  } catch {
    return null;
  }
  const endName = decodeURIComponent(end.slice(end.lastIndexOf("/") + 1));
  const feed = end.slice(0, end.lastIndexOf("/") + 1) + "latest-mac.yml";
  // A feed in a folder named after the version is that version's only: it never moves on.
  if (!feed.includes(appVersion)) {
    try {
      const res = await fetchFn(feed, { headers: { "User-Agent": "oar-catalog-draft" }, signal: AbortSignal.timeout(30_000) });
      if (res.ok) {
        const text = await res.text();
        const files = [...text.matchAll(/^\s+-\s*url:\s*['"]?([^'"\r\n]+?)['"]?\s*$/gm)].map((m) => m[1]!);
        const fileVersion = text.match(/^version:\s*['"]?([^'"\s]+)/m)?.[1];
        const ofFormat = files.filter((f) => f.toLowerCase().endsWith(`.${format}`) && fileVersion && f.includes(fileVersion));
        const pick = ofFormat.find((f) => f === endName) ?? (ofFormat.length === 1 ? ofFormat[0] : undefined);
        if (fileVersion && pick && sameVersion(fileVersion, appVersion)) {
          const asset = pick.split(fileVersion).join("*");
          const vf = { type: "electron", feed, asset };
          parseElectron(text, feed, format, asset);
          // The recipe's own rule for an asset (no spaces, one "*"): a name it refuses leaves the draft to the redirect.
          if (githubAsset(asset)) return { vf, download: false, note: `version_from: electron, the update file ${feed} next to the download names ${fileVersion}, the version of the downloaded app; the dmg or zip comes from that file's list` };
        }
      }
    } catch {
      // No usable update file: try the redirect.
    }
  }
  const named = versionInFileName(end);
  if (end !== download && named && sameVersion(named, appVersion)) {
    return { vf: { type: "redirect" }, download: true, note: `version_from: redirect, ${download} redirects to ${endName}, which names ${named}, the version of the downloaded app` };
  }
  return null;
}

/** Where new versions will be found (through version_from), in words for the pull request. */
export function versionSource(vf: unknown, download: string | undefined, origin: string): string {
  if (vf && typeof vf === "object") {
    const v = vf as Record<string, string>;
    if (v.type === "github") return `the latest GitHub release of ${v.repo}, file \`${v.asset}\` (${origin})`;
    if (v.type === "json") return `the vendor's JSON feed ${v.url}, version at \`${v.version}\` (${origin})`;
    if (v.type === "redirect") return `the file name that the download URL ${download} redirects to (${origin})`;
    if (v.type === "extract") return `versions.json, where this repository's CI publishes the version it reads from the download ${download} (${origin})`;
    if (v.type === "sparkle") return `the vendor's Sparkle appcast ${v.feed} (${origin})`;
  }
  return "not settled: no source knows a feed, and the requested link serves one fixed version";
}

export interface Draft {
  id: string;
  name: string;
  ok: boolean;
  error: string | null;
  review: string[];
  label: string | null;
  cask: string | null;
  result: Result | null;
  /** Where new versions come from, for the pull request text. */
  versionSource: string | null;
  /** The version of the app behind the requested link. */
  requestedVersion: string | null;
}

/**
 * Takes what the install test saw into the draft's uninstall data: package receipts and launchd jobs the install
 * added, and the place the app really landed when the recipe's /Applications path was not it. The matching flags of
 * the check go, since the draft now has the data; a review line asks a person to drop anything another app shares.
 */
export function adoptFound(uninstall: Json, found: InstallFound, result: Pick<Result, "flags" | "notes">): string[] {
  const review: string[] = [];
  const add = (key: "pkgutil" | "launchd", items: string[], what: string) => {
    const have = (uninstall[key] as string[] | undefined) ?? [];
    const extra = items.filter((i) => !have.includes(i));
    if (!extra.length) return;
    uninstall[key] = [...have, ...extra];
    result.flags = result.flags.filter((f) => !extra.some((i) => f === `the install added ${what} ${i}, which is not in uninstall.${key}`));
    result.notes.push(`uninstall.${key}: added ${extra.join(", ")}, seen in the install test`);
    review.push(`uninstall.${key}: ${extra.join(", ")} came from the install test; drop any that another app of the vendor shares`);
  };
  add("pkgutil", found.pkgutil, "package receipt");
  add("launchd", found.launchd, "launchd job");
  const remove = (uninstall.remove as string[] | undefined) ?? [];
  const missing = remove.filter((p) => p.endsWith(".app") && result.flags.includes(`uninstall.remove path does not exist after install: ${p}`));
  if (missing.length && found.apps.length) {
    uninstall.remove = [...new Set([...found.apps, ...remove.filter((p) => !missing.includes(p))])];
    result.flags = result.flags.filter((f) => !missing.some((p) => f === `uninstall.remove path does not exist after install: ${p}`));
    result.notes.push(`uninstall.remove: the app landed in ${found.apps.join(", ")}, not in ${missing.join(", ")}`);
    review.push(`uninstall.remove: the install test found the app in ${found.apps.join(", ")}; check install.app and whether its folder holds more to remove`);
  }
  // Keep the keys in the catalog's order.
  const copy = { ...uninstall };
  for (const k of Object.keys(uninstall)) delete uninstall[k];
  for (const k of ["quit", "remove", "launchd", "pkgutil", "remove_user_data"]) if (k in copy) uninstall[k] = copy[k];
  for (const k of Object.keys(copy)) if (!(k in uninstall)) uninstall[k] = copy[k];
  return review;
}

/**
 * User data that macOS itself names after the bundle ID, for a draft without any: preferences, caches, HTTP storage,
 * saved window state, and the sandbox container when the app is sandboxed. Other folders (Application Support and
 * the like) carry names the app picks, so they are left to a person.
 */
export function systemUserData(bundleId: string, sandboxed: boolean): string[] {
  return [
    ...(sandboxed ? [`~/Library/Containers/${bundleId}`] : []),
    `~/Library/Caches/${bundleId}`,
    `~/Library/HTTPStorages/${bundleId}`,
    `~/Library/Preferences/${bundleId}.plist`,
    `~/Library/Saved Application State/${bundleId}.savedState`,
  ];
}

async function draft(body: string, o: { labels: string; out: string; install: boolean; selfTest: boolean }): Promise<Draft> {
  const req = parseRequest(body);
  const work = mkdtempSync(join(tmpdir(), "draft-"));
  const d: Draft = { id: recipeId(req.name), name: req.name, ok: false, error: null, review: [], label: null, cask: null, result: null, versionSource: null, requestedVersion: null };
  let detach = () => {};
  try {
    const file = join(work, "download");
    await download(req.download, file);
    const opened = open(file, work, req.name);
    detach = opened.detach;
    const f = opened.found;

    const bundleId = plist(f.app, "CFBundleIdentifier");
    const version = plist(f.app, "CFBundleShortVersionString");
    if (!bundleId) throw new Error("the app has no bundle ID");
    let team: string | null;
    let vendor: string | null;
    // A package whose app is packed (its scripts unpack the code on install; Acrobat Reader, #187): the app has no
    // signature yet, so Team ID and vendor come from the package's Developer ID Installer certificate, and the install
    // test checks the installed app's own signature. PackageInfo names the app as it is installed.
    const pkgFile = f.format === "pkg" ? file : f.inner.pkg ? join(work, f.format === "zip" ? "zip" : "mnt", f.inner.pkg) : null;
    const packedExe = pkgFile ? packedApp(f.app) : null;
    if (pkgFile && packedExe) {
      const s = pkgSignature(pkgFile);
      team = s.team;
      vendor = /Developer ID Installer: (.+) \([A-Z0-9]{10}\)/.exec(s.authority ?? "")?.[1] ?? null;
      if (!team || !vendor || !s.valid) throw new Error("the app in the package is packed, and the package is not signed with a Developer ID Installer certificate");
      const named = packageInfoAppName(join(work, "pkg"), bundleId);
      if (named && named !== f.appFile) {
        f.installed = f.installed.includes("/") ? `${f.installed.slice(0, f.installed.lastIndexOf("/"))}/${named}` : named;
        f.appFile = named;
      }
      d.review.push(`install: the app in the package has no ${packedExe} yet, its scripts unpack it on install; Team ID and vendor come from the package's signature (${s.authority}), and the install test checks the installed app's own`);
    } else {
      const sig = both("/usr/bin/codesign", ["-dv", "--verbose=2", f.app]);
      team = /TeamIdentifier=([A-Z0-9]{10})/.exec(sig)?.[1] ?? null;
      vendor = /Authority=Developer ID Application: (.+) \([A-Z0-9]{10}\)/.exec(sig)?.[1] ?? null;
    }
    if (!team || !vendor) throw new Error("the app is not signed with a Developer ID");
    if (req.team && req.team !== team) throw new Error(`the request says Team ID ${req.team}, the app is signed by ${team}`);

    // The app's own file name is the truth for matching sources; the request's name is what people call it.
    const appName = basename(f.appFile, ".app");
    const name = appName;
    const id = recipeId(name);
    d.id = id;
    d.name = name;
    if (!o.selfTest && existsSync(join(ROOT, "recipes", `${id}.yaml`))) throw new Error(`recipes/${id}.yaml already exists`);
    if (appName.toLowerCase() !== req.name.toLowerCase()) d.review.push(`name: the request says ${req.name}, the app is called ${appName}`);

    const labels = readLabels(o.labels).get(`${appName}\u0000${team}`) ?? [];
    const label: LabelInfo | null = [...labels].sort((x, y) => Number(!!y.downloadURL) - Number(!!x.downloadURL) || x.names[0]!.length - y.names[0]!.length)[0] ?? null;
    const res = await fetch("https://formulae.brew.sh/api/cask.json", { signal: AbortSignal.timeout(60_000) }).catch(() => null);
    const casks = res?.ok ? ((await res.json()) as Json[]) : null;
    d.label = label?.names[0] ?? null;

    // draftRecipe drops a cask that names another vendor's bundle IDs (two apps with the same file name), with a review line.
    const none: LabelInfo = { names: [], type: null, downloadURL: null, pkgName: null, versionKey: null };
    const { recipe, review, cask } = draftRecipe({ id, name, vendor, bundleId, team, label: label ?? none, labelName: label?.names[0] ?? null, cask: findCask(casks, id, f.appFile) });
    d.cask = typeof cask?.token === "string" ? cask.token : null;
    const stop = cask ? stopMark(cask as unknown as CaskMark) : null;
    d.review.push(...review);

    // What the download showed beats what the sources guessed.
    const install = recipe.install as Json;
    d.requestedVersion = version;
    let origin = install.version_from === REVIEW ? "" : label?.downloadURL && fixedLatest(install.version_from) ? `from the Installomator label ${d.label}` : `from the Homebrew cask ${d.cask}`;
    install.format = f.format;
    delete install.app;
    delete install.pkg;
    if (f.inner.app) install.app = f.inner.app;
    if (f.inner.pkg) install.pkg = f.inner.pkg;
    // The vendor's own Sparkle feed, named by the app itself, beats a moving "latest" link and a guess.
    const sparkle = sparkleFeed(plist(f.app, "SUFeedURL"), req.download, req.homepage);
    if (sparkle.note) d.review.push(`version_from: ${sparkle.note}`);
    // Settled to REVIEW on purpose below: then no fixed "latest" link is assumed for it.
    let keepReview = false;
    const requestedIsLatest = !(version && req.download.includes(version));
    if (sparkle.feed && (install.version_from === REVIEW || fixedLatest(install.version_from))) {
      install.version_from = { type: "sparkle", feed: sparkle.feed };
      delete install.download;
      origin = "named by the app itself (SUFeedURL in its Info.plist)";
      d.review.push(`version_from: the Sparkle feed ${sparkle.feed} comes from the app's Info.plist; check that it lists the newest version first`);
      // The appcast's file is often not what the requested link serves: a zip, or an update archive (tar.xz, delta).
      let enclosure: string | null = null;
      try {
        const res = await fetch(sparkle.feed, { headers: { "User-Agent": "oar-catalog-draft" }, signal: AbortSignal.timeout(30_000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        enclosure = parseAppcast(await res.text()).url;
      } catch (e) {
        d.review.push(`version_from: the appcast could not be read (${(e as Error).message}); settle version_from by hand`);
      }
      const plan = enclosure ? appcastPlan(enclosureKind(enclosure), f.format, requestedIsLatest) : "review";
      if (plan === "zip") {
        try {
          const zipFile = join(work, "appcast-download");
          await download(enclosure!, zipFile);
          const zipWork = join(work, "appcast");
          mkdirSync(zipWork);
          const z = open(zipFile, zipWork, req.name).found;
          if (z.format !== "zip") throw new Error("the appcast's .zip is not a zip");
          // A package in it is as a rule for the vendor's own updater, not the installer the request names.
          if (!z.inner.app) throw new Error("no .app in the zip");
          install.format = "zip";
          delete install.pkg;
          install.app = z.inner.app;
          f.installed = z.installed;
          f.review = z.review;
          d.review.push(`install.format: the appcast offers a zip (${enclosure}) where the requested link is a ${f.format}; format is zip with app ${z.inner.app}`);
        } catch (e) {
          // No app in the appcast's zip: usually an update package for the vendor's own updater. Like a file that is no
          // install format, keep the requested "latest" link and take only the version from the appcast.
          if (requestedIsLatest) {
            install.download = req.download;
            d.review.push(`version_from: the appcast offers a zip (${enclosure}) without an app in it (${(e as Error).message}); install.download is the requested link and the appcast only gives the version: check that the link always serves the latest version`);
          } else {
            install.version_from = REVIEW;
            keepReview = true;
            d.review.push(`version_from: the appcast offers a zip (${enclosure}) whose app could not be read (${(e as Error).message}); settle version_from and format by hand`);
          }
        }
      } else if (plan === "fixed") {
        install.download = req.download;
        d.review.push(`version_from: the appcast offers ${enclosure}, which is no install format; install.download is the requested link and the appcast only gives the version: check that the link always serves the latest version`);
      } else if (plan === "review") {
        install.version_from = REVIEW;
        keepReview = true;
        if (enclosure) d.review.push(`version_from: the appcast offers ${enclosure}, which is not a ${f.format}, and the requested link names version ${version}, so it is no latest link to pair with the appcast; settle version_from by hand`);
      }
    } else if (sparkle.feed) {
      d.review.push(`version_from: the app also names a Sparkle feed (${sparkle.feed}); consider it if the current source is unreliable`);
    }
    if (install.version_from === REVIEW && !keepReview) {
      if (version && req.download.includes(version)) {
        d.review.push(`version_from: the download URL contains the version (${version}), so it is not a latest link; find the vendor's feed`);
      } else {
        install.version_from = { type: "extract" };
        install.download = req.download;
        origin = "the link from the request";
        d.review.push("version_from: extract assumes the requested URL always serves the latest version; CI reads the version from that file for versions.json. Check it, and prefer a source the Mac can read itself (see the README)");
      }
    } else if (fixedLatest(install.version_from) && install.download !== req.download) {
      d.review.push(`install.download: the Installomator label's URL (${install.download}) differs from the requested one (${req.download})`);
    }
    // extract needs a server that binds a version to one file (a size and a Last-Modified on HEAD). Without them CI can
    // never publish a version, and a Mac would only wait a day before offering a new file: then download is better.
    // Before extract: a source the Mac reads itself, when it says the version of the app just downloaded.
    if (fixedLatest(install.version_from) && typeof install.download === "string" && version) {
      const found = await vendorSource(install.download, install.format as string, version);
      if (found) {
        install.version_from = found.vf;
        if (!found.download) delete install.download;
        origin = "found next to the download link";
        d.review.push(found.note);
      }
    }
    if (recipe.homepage === REVIEW) recipe.homepage = req.homepage;
    const uninstall = recipe.uninstall as Json;
    const installedAt = `/Applications/${f.installed}`;
    uninstall.remove = [...new Set([installedAt, ...((uninstall.remove as string[]) ?? []).filter((p) => !p.endsWith(".app") || p === installedAt)])];
    if (!((uninstall.remove_user_data as string[] | undefined) ?? []).length) {
      const ent = both("/usr/bin/codesign", ["-d", "--entitlements", "-", "--xml", f.app]);
      uninstall.remove_user_data = systemUserData(bundleId, /<key>com\.apple\.security\.app-sandbox<\/key>\s*<true\s*\/>/.test(ent));
      d.review.push("uninstall.remove_user_data: only the folders macOS names after the bundle ID; add the app's own folders (Application Support and the like) by hand");
    }
    d.review.push(...(f.review ?? []));
    if (f.installed.includes("/")) d.review.push(`install: the app is installed into a folder, ${installedAt}; check that the app alone is complete and whether the folder holds more to remove`);

    // A GitHub source: the repository may have moved, and its latest release may have no file of this name.
    const githubFlags: string[] = [];
    const vfNow = install.version_from as Json | string;
    if (typeof vfNow === "object" && vfNow.type === "github") {
      let repo = String(vfNow.repo);
      try {
        const latest = async (r: string) => {
          const res = await fetch(`https://github.com/${r}/releases/latest`, { method: "HEAD", redirect: "manual", headers: { "User-Agent": "oar-catalog-draft" }, signal: AbortSignal.timeout(30_000) });
          return res.status >= 300 && res.status <= 399 ? res.headers.get("location") : null;
        };
        let location = await latest(repo);
        // A renamed or moved repository: GitHub redirects the old name, a reader on the Mac does not follow it. The
        // draft takes the new name, and a person sees that it did.
        const moved = movedRepo(location, repo);
        if (moved) {
          githubFlags.push(`GitHub: ${repo} moved to ${moved}; the draft reads ${moved}`);
          vfNow.repo = repo = moved;
          location = await latest(repo);
        }
        // A tag that is the app's version behind fixed text: propose that text as tag_prefix.
        const tagNow = location?.split("/releases/tag/")[1];
        if (tagNow && vfNow.tag_prefix === undefined && !comparableVersion(/^[vV]/.test(tagNow) ? tagNow.slice(1) : tagNow)) {
          const prefix = proposedTagPrefix(decodeURIComponent(tagNow), version);
          if (prefix) {
            vfNow.tag_prefix = prefix;
            githubFlags.push(`GitHub: the release tag ${decodeURIComponent(tagNow)} is the app's version ${version} behind ${prefix}; the draft sets tag_prefix: ${prefix}`);
          }
        }
        const note = githubRedirectNote(location, repo);
        if (note) githubFlags.push(note);
        else {
          const rel = githubRelease(location!, repo, String(vfNow.asset), vfNow.tag_prefix as string | undefined);
          const head = await fetch(rel.url, { method: "HEAD", headers: { "User-Agent": "oar-catalog-draft" }, signal: AbortSignal.timeout(30_000) });
          if (!head.ok) githubFlags.push(`GitHub: the latest release of ${repo} (${rel.version}) has no asset ${String(vfNow.asset).replaceAll("*", rel.version)} (HTTP ${head.status}); check the asset name, or whether the latest release is for another platform`);
        }
      } catch (e) {
        githubFlags.push(`GitHub: the latest release of ${repo} could not be checked: ${(e as Error).message}`);
      }
      d.review.push(...githubFlags.map((g) => `version_from: ${g}`));
    }

    const leadNote = proposeLeading(recipe, recipe.version_key === "CFBundleVersion" ? plist(f.app, "CFBundleVersion") : version);
    if (leadNote) d.review.push(leadNote);
    d.versionSource = versionSource(install.version_from, install.download as string | undefined, origin);
    mkdirSync(join(o.out, "recipes"), { recursive: true });
    mkdirSync(join(o.out, "icons"), { recursive: true });
    const head = [
      `# Draft from an app request: the download, Installomator label ${d.label ?? "(none)"} and Homebrew cask ${d.cask ?? "(none)"}. Check before merging:`,
      ...d.review.map((r) => `#   - ${r}`),
    ];
    writeFileSync(join(o.out, "recipes", `${id}.yaml`), head.join("\n") + "\n" + stringify(recipe, { lineWidth: 0, aliasDuplicateObjects: false }));
    execFileSync("/usr/bin/swift", [join(ROOT, "tools/icon.swift"), f.app, join(o.out, "icons", id)], { stdio: "inherit" });
    detach();
    detach = () => {};

    // Check the draft like any recipe. REVIEW fields that the check does not use get a placeholder here only.
    const checkable = (): Recipe => {
      const check = structuredClone(recipe) as unknown as Recipe;
      if ((check.install.version_from as unknown) === REVIEW) {
        check.install.version_from = { type: "extract" };
        check.install.download = req.download;
      }
      return check;
    };
    let result = await verifyRecipe(checkable(), { base: null, install: o.install, mdm: true });
    // The MDM facts go with the draft as their own file. Only an analysed entry: anything else stays pending in
    // mdm.json until the MDM job (tools/mdm-refresh.ts) reads the app.
    if (result.mdm?.status === "analysed") {
      mkdirSync(join(o.out, "mdm"), { recursive: true });
      writeFileSync(join(o.out, "mdm", `${id}.json`), JSON.stringify(result.mdm, null, 2) + "\n");
    }
    delete result.mdm;
    // What the install really added goes into the draft, which is then written again with it.
    if (result.found) {
      const removeBefore = JSON.stringify((recipe.uninstall as Json).remove);
      d.review.push(...adoptFound(recipe.uninstall as Json, result.found, result));
      // The app landed elsewhere, so the check looked for it in the wrong place: check once more with the new place.
      if (JSON.stringify((recipe.uninstall as Json).remove) !== removeBefore) {
        const notes = result.notes;
        result = await verifyRecipe(checkable(), { base: null, install: o.install });
        if (result.found) adoptFound(recipe.uninstall as Json, result.found, result);
        result.notes = [...notes, "checked again with the app's place from the install test", ...result.notes];
      }
      writeFileSync(join(o.out, "recipes", `${id}.yaml`), [head[0], ...d.review.map((r) => `#   - ${r}`)].join("\n") + "\n" + stringify(recipe, { lineWidth: 0, aliasDuplicateObjects: false }));
    }
    delete result.found;
    result.flags.unshift("new recipe, drafted from an app request");
    result.flags.push(...githubFlags);
    if (stop) result.flags.push(stopFlag(stop));
    // The check downloaded through version_from, not the requested link. Does that feed find this app at least at the
    // version people asked for? An older version means the feed is probably not the right one.
    if (recipe.install && (recipe.install as Json).version_from === REVIEW) {
      result.notes.push("new versions: not checked, because version_from is not settled");
    } else {
      result.notes.push(`new versions: checked through ${d.versionSource}, not through the requested link`);
      const feed = result.appVersion;
      if (feed && version && compareVersions(feed, version) < 0) {
        result.flags.push(`version_from finds ${feed}, older than the ${version} behind the requested link; it is probably not the right feed`);
      } else if (feed && version) {
        result.notes.push(`version_from finds ${feed}; the requested link has ${version}`);
      } else {
        result.flags.push("version_from gave no version to compare with the requested link");
      }
    }
    d.result = result;
    d.ok = result.failures.length === 0;
  } catch (e) {
    d.error = (e as Error).message;
  } finally {
    // Cleaning up must never hide what happened: a dmg that macOS still holds, or files that appear while the folder
    // is removed, make rmSync throw ENOTEMPTY, and that error used to replace the real one (#367, #368).
    try {
      detach();
    } catch {
      // detach is best effort; the runner is thrown away after the job.
    }
    cleanUp(work, d);
  }
  return d;
}

/**
 * Removes the draft's work folder, a few times when the system still holds it. A folder that stays is noted in the
 * draft's review, never as its error, so an earlier error is kept and a good draft stays good.
 */
export function cleanUp(work: string, d: { review: string[] }, rm: (path: string) => void = (path) => rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })): void {
  try {
    rm(work);
  } catch (e) {
    d.review.push(`runner: the work folder could not be removed (${(e as Error).message}); this does not affect the draft`);
  }
}

async function main(): Promise<void> {
  const a = process.argv.slice(2);
  const arg = (k: string) => {
    const i = a.indexOf(k);
    return i >= 0 ? a[i + 1] : undefined;
  };
  const out = arg("--out")!;
  const install = a.includes("--install");
  mkdirSync(out, { recursive: true });
  const d = await draft(readFileSync(arg("--body-file")!, "utf8"), { labels: arg("--labels")!, out, install, selfTest: a.includes("--self-test") });
  console.log(JSON.stringify(d, null, 2));
  const system = `macOS ${both("/usr/bin/sw_vers", ["-productVersion"]).trim()} (${both("/usr/bin/uname", ["-m"]).trim()})`;
  const md = d.result
    ? report([d.result], { install, system })
    : `## Recipe check\n\nNo draft: ${d.error}\n`;
  writeFileSync(join(out, "report.md"), md);
  writeFileSync(join(out, "draft.json"), JSON.stringify(d, null, 2));
  if (!d.ok) process.exitCode = 1;
}

if (import.meta.main) await main();
