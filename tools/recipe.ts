// The recipe format (see README.md). A recipe is data only: every field has a
// fixed shape, unknown fields are refused, and nothing in it is ever run. checkRecipe() is the one place that decides
// whether a recipe file is acceptable; build.ts, the importer and the tests all use it.

export const CATEGORIES = ["browsers", "communication", "development", "design", "productivity", "security", "utilities", "media", "other"] as const;
export const FORMATS = ["dmg", "pkg", "zip", "tar"] as const;
export const KINDS = ["app", "bundle", "tool"] as const;
/** The values of major_upgrade: what a reader does with an installed app when a new major version is out. */
export const MAJOR_UPGRADES = ["auto", "confirm", "hold"] as const;
export const COMPONENT_TYPES = ["cli", "runtime", "driver"] as const;

/**
 * The installer apps a recipe may run (install.installer), by kind: the program inside the installer app and the
 * arguments that make it install without questions. Fixed code, the same table on every reader: a recipe names a kind,
 * never a program or an argument, so a recipe can only start code that the vendor signed, in the one way listed here.
 * A new kind is a change to this table, reviewed like any code. The arguments are the ones Homebrew and Installomator
 * use for the same installers.
 *
 * `installs`, only where the vendor's installer always puts the app in one fixed place deeper than the one folder below
 * /Applications that a recipe may otherwise name (Adobe Creative Cloud: three folders down). That place is part of the
 * kind, so it is code like the program: a recipe of the kind must name exactly it as the app in uninstall.remove, and a
 * reader checks the app there. It never opens deeper paths to other recipes.
 */
export const INSTALLER_KINDS = {
  /** InstallBuilder (VMware/Bitrock) installers, such as iZotope Product Portal. */
  installbuilder: { program: "Contents/MacOS/installbuilder.sh", args: ["--mode", "unattended"] },
  /** Logitech's installer for Logi Options+, online and offline. */
  "logitech-options": { program: "Contents/MacOS/logioptionsplus_installer", args: ["--quiet"] },
  /** Autodesk's downloader for Fusion: it fetches and installs the app itself. */
  "autodesk-fusion": { program: "Contents/MacOS/Fusion Client Downloader", args: ["--quiet"] },
  /** ExpressVPN's installer app, which installs without questions when it runs as root. */
  expressvpn: { program: "Contents/MacOS/ExpressVPN", args: [] },
  /** Adobe's Creative Cloud installer (Install.app in the offline disk image), which always installs into Utilities. */
  "adobe-creative-cloud": { program: "Contents/MacOS/Install", args: ["--mode=silent"], installs: "/Applications/Utilities/Adobe Creative Cloud/ACC/Creative Cloud.app" },
} as const satisfies Record<string, { program: string; args: readonly string[]; installs?: string }>;

/** The fixed place an installer kind puts its app, when the kind has one (see `installs`). */
export const kindInstalls = (kind: string): string | undefined => (Object.hasOwn(INSTALLER_KINDS, kind) ? (INSTALLER_KINDS[kind as InstallerKind] as { installs?: string }).installs : undefined);
export type InstallerKind = keyof typeof INSTALLER_KINDS;
/** What a draft writes where a person still has to decide; a recipe that still holds it is refused. */
export const REVIEW = "REVIEW";
export const VERSION_FROM_TYPES = ["github", "sparkle", "json", "electron", "redirect", "extract", "page"] as const;

// How the latest version is found. A client Mac never downloads an app only to learn its version, so every type names
// a source that is much smaller than the app:
//   github, sparkle, json, electron  the vendor's own feed, read on the Mac (electron: the update file
//                          electron-builder writes, such as latest-mac.yml, with the download's SHA-512);
//   redirect               the file name the fixed download URL redirects to (versionInFileName), read on the Mac;
//   extract                no such source exists: this repository's CI reads the version from the app itself and
//                          publishes it in versions.json (tools/versions.ts);
//   page                   the download link itself changes with every version and only a page of the vendor names
//                          it: this repository's CI finds the link on that page and publishes link and version in
//                          versions.json. install.download is then a pattern the link must fit, not a link.
// The bare word "download" (nothing names the version: the Mac only watches the download for change) was part of the
// format once. It is gone: extract gives such an app a version, so a recipe that still says it is refused.
export type VersionFrom =
  /**
   * `asset`: the file of the release, with a "*" where the version goes ("Rectangle*.dmg") or a fixed name ("Stats.dmg").
   * `tag_prefix`: for a repository whose tags carry a fixed prefix before the version ("core@13.5.0", "macfuse-5.5.0");
   * the version is the tag without it (see githubRelease).
   */
  | { type: "github"; repo: string; asset: string; tag_prefix?: string }
  /**
   * Without install.download the appcast's item also gives the download. With it the appcast only gives the
   * version and install.download is the fixed "latest" URL (TeamViewer: its appcast offers an update package, not the
   * installer). `version` says which attribute holds the version: shortVersionString (the default) or version, for a
   * vendor whose appcast names nothing else or whose shortVersionString carries words or brackets ("1.60.1 (92169)"); in
   * Sparkle it is usually the build number, so such a recipe normally sets version_key: CFBundleVersion. The item is
   * the one with the highest sparkle:version outside a channel, as Sparkle picks (see appcastItem); `item: first` takes
   * the first item instead, for a vendor whose builds do not rise with every release or are not plain numbers.
   * `enclosure` is a pattern for the download URL ("*" for any text): only the items whose enclosure matches it count,
   * for an appcast that lists several apps, such as TeamViewer's with TeamViewer and TeamViewer Host.
   * `enclosure_attribute` names attributes of the enclosure with the value they must have, such as
   * teamviewer:module: host; with both, an item must match both.
   * `channel` names the one sparkle:channel whose items count too, for a vendor that puts its normal releases in one;
   * without it an item in a channel never counts, also not with item: first.
   */
  | { type: "sparkle"; feed: string; version?: "shortVersionString" | "version"; item?: "first"; enclosure?: string; enclosure_attribute?: Record<string, string>; channel?: string }
  /**
   * Without `download` the feed only gives the version and install.download is the fixed "latest" URL. Both are paths
   * (parseJsonPath), which can choose from a list: `items[platform=mac][max:version].version`.
   */
  | { type: "json"; url: string; version: string; download?: string }
  /**
   * `feed` is the app's electron-builder update file (latest-mac.yml or a renamed one): it names the version, the file
   * next to it and that file's SHA-512, which the download must have (parseElectron in tools/verify.ts). The update file
   * gives the download, so the recipe has no install.download. Without `asset` the download is the file the update
   * file's top-level `path` names; with it, the entry of its `files` list named `asset` with the version in its "*"
   * (a feed for several architectures names the Intel file in `path`).
   */
  | { type: "electron"; feed: string; asset?: string }
  | { type: "redirect" }
  | { type: "extract" }
  /**
   * `url` is the vendor's page that names the current download, or a "latest" link that redirects to it; only this
   * repository's CI reads it. A redirect to a link that fits install.download is that link. Otherwise, without `version`
   * the page names the link itself. With it the page names only the version: `version` is the text around it, with one
   * "*" where the version is ("LightBurn-v*"), and the link is install.download with that version in every "*".
   * With `folder` there is one step first: `url` is a listing of folders, one per release, and `folder` is the name of
   * such a folder with one "*" where the version is (as in "Blender*" followed by "/"), optionally followed by up to three
   * literal folders below it ("release-*" then "macos-arm64", each with its "/"). The folder with the highest version is read next,
   * and the rules above apply to it, except that without `version` the link is the one that fits install.download
   * with the highest version in its last "*" (a folder usually lists every build of its release).
   */
  | { type: "page"; url: string; version?: string; folder?: string };

/** `info.role` of an app whose main job is to install and update other software (docs/reference.md, `info`). */
export const UPDATE_MANAGER = "update-manager";

export interface Recipe {
  id: string;
  /**
   * What the recipe installs: an app (the default), a bundle (install.bundle) or a command-line tool (install.receipt
   * and install.binary). When absent it follows from install.bundle. A reader that does not know a value leaves the
   * recipe out.
   */
  kind?: (typeof KINDS)[number];
  /** Only with kind bundle or tool: a label for what it is (Command-line tool, Runtime, Driver). Informative. */
  component_type?: (typeof COMPONENT_TYPES)[number];
  name: string;
  vendor: string;
  bundle_id: string;
  team_id: string;
  homepage: string;
  description: string;
  category: (typeof CATEGORIES)[number];
  version_key?: "CFBundleShortVersionString" | "CFBundleVersion";
  /** "leading": only the number at the start of the version counts (see leadingNumber). */
  version_number?: "leading";
  /** "suffix": the number after "+", "-" or "_" is a build number, compared only when the version numbers are equal (see buildSplit). */
  version_build?: "suffix";
  /** What a reader does when the update is a new major version: "auto" (the default), "confirm" (only after the user chose it) or "hold" (never). See docs/reference.md, "A new major version of an installed app". */
  major_upgrade?: (typeof MAJOR_UPGRADES)[number];
  min_macos?: string;
  min_update_frequency?: number;
  /** Informative data only: no reader acts on it, so a new field here never changes what a reader does. Free contents, at most 2000 characters as JSON. */
  info?: Record<string, unknown>;
  updates?: { by: "vendor"; reason: string };
  install: {
    format: (typeof FORMATS)[number];
    /** What to copy out of a dmg, zip or tar. */
    app?: string;
    /**
     * A pkg inside a dmg or zip, installed whole. In a zip it is a flat package: a file, never a folder. A zip without
     * app, pkg and installer holds exactly one package at its top, whatever its name, and that one is installed
     * (onlyPackage).
     */
    pkg?: string;
    /**
     * A vendor's installer app inside a dmg or zip, run without questions in place of copying an app or installing a
     * pkg. `kind` picks one entry of INSTALLER_KINDS: the program inside the installer and its fixed arguments are code,
     * never recipe data. The app it installs is the one uninstall.remove names (see installTarget in tools/verify.ts).
     */
    installer?: { app: string; kind: InstallerKind };
    /**
     * A package without an app: the absolute path of the one bundle it installs, in one of BUNDLE_PLACES, such as
     * /Library/Filesystems/macfuse.fs. That bundle carries the recipe's bundle ID, its version and its signature, as the
     * app does for any other recipe. Only a package installs one (format pkg, or a dmg or zip with pkg).
     */
    bundle?: string;
    /**
     * Only with kind tool: the macOS package receipt that says the tool is installed and gives its version, as a full
     * package ID or a prefix with one * at the end that exactly one installed receipt must match.
     */
    receipt?: string;
    /**
     * Only with kind tool: the absolute path of the tool's main program, a real file in /usr/local/bin/<name> or in the
     * tool's own folder /usr/local/<folder>/... (see toolBinary). A reader checks its signature: Developer ID with the
     * recipe's Team ID, and binary_identifier when given. It never runs it.
     */
    binary?: string;
    /** Only with kind tool, optional: the signing identifier of install.binary. Left out when it changes per build. */
    binary_identifier?: string;
    /**
     * A fixed URL that always serves the latest version. Required with version_from redirect, extract and
     * json without a download path; optional with sparkle (without it the appcast gives the URL); refused with github
     * and json with a download path, where the feed gives the URL. With version_from page it is a link pattern (see linkPattern): versions.json names the link.
     */
    download?: string;
    version_from: VersionFrom;
    blocking?: string[];
    self_updates?: boolean;
    /** Only with self_updates: whether the app's own updater runs only while the app is open (running, the default) or also while it is closed (background). */
    self_updates_when?: "running" | "background";
  };
  uninstall?: {
    quit?: string[];
    remove?: string[];
    launchd?: string[];
    pkgutil?: string[];
    remove_user_data?: string[];
    /**
     * Only with install.bundle: the vendor's own uninstall script, as a path inside the installed bundle (Contents/...).
     * A reader runs it as root only after the bundle passed its full code requirement in place, so it is the script the
     * vendor sealed in the signed bundle, never a command or a path the recipe chooses.
     */
    vendor_script?: string;
  };
  aliases?: string[];
  /** Where the data came from, to find an app quickly in those projects. Both optional: the catalog does not depend on them. */
  sources: { installomator?: string; homebrew?: string };
}

const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const BUNDLE_RE = /^[A-Za-z0-9][A-Za-z0-9.-]{0,254}$/;
const TEAM_RE = /^[A-Z0-9]{10}$/;
const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const HOMEBREW_RE = /^[a-z0-9][a-z0-9@._+-]{0,63}$/;
const LAUNCHD_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;
const PKG_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;
const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const MACOS_RE = /^\d{2}(\.\d+){0,2}$/;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const httpsUrl = (v: unknown): v is string => {
  if (typeof v !== "string" || v.length > 500) return false;
  try {
    const u = new URL(v);
    return u.protocol === "https:" && !u.username && !u.password;
  } catch {
    return false;
  }
};
/** An electron-builder update file: an https URL of a .yml, without a query or fragment. The same rule on the Mac. */
export const electronFeed = (v: unknown): v is string => {
  if (!httpsUrl(v) || /[?#]/.test(v)) return false;
  return new URL(v).pathname.endsWith(".yml");
};
/** What one "*" of a link pattern stands for: part of one path segment, never a "/" and never a whole "." or "..". */
const STAR = "[A-Za-z0-9._+-]{1,100}";
const MAX_STARS = 8;

// A link pattern, for version_from page: an https URL with one to eight "*" in its path, such as
// "https://cdn.example.com/releases/*/App-*.dmg". The host is always literal, so a pattern names one server; there is
// no query and no fragment. A reader on the Mac must apply the same rules.
export const linkPattern = (v: unknown): v is string => {
  if (typeof v !== "string" || v.length > 500 || /[?#\s\\]/.test(v)) return false;
  const m = /^https:\/\/([^/]+)(\/.*)$/.exec(v);
  if (!m || !/^[A-Za-z0-9.-]+(:[0-9]{1,5})?$/.test(m[1]!)) return false;
  const stars = m[2]!.split("*").length - 1;
  return stars >= 1 && stars <= MAX_STARS && !m[2]!.includes("**") && httpsUrl(v.replaceAll("*", "x"));
};

/**
 * Does `url` fit `pattern`? Compared per path segment, so a "*" never takes a "/": scheme, host and the number of
 * segments must be the same, every literal character too, and no segment of the URL is "." or "..".
 */
export function fitsPattern(pattern: string, url: unknown): url is string {
  if (!linkPattern(pattern) || !httpsUrl(url)) return false;
  const want = pattern.split("/");
  const have = url.split("/");
  if (want.length !== have.length) return false;
  return want.every((w, n) => {
    const h = have[n]!;
    if (!w.includes("*")) return w === h;
    return h !== "." && h !== ".." && new RegExp(`^${w.split("*").map((lit) => lit.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(STAR)}$`).test(h);
  });
}

/**
 * The download link on a vendor's page, for version_from page: the first link in the page that fits the recipe's
 * pattern, in the order of the page. Links are the https URLs written out in the page and the href values, which may
 * be relative to the page. One fixed rule for every recipe: a recipe gives a pattern, never an expression that is run
 * over the page. Null when no link fits.
 */
export function findLink(pageUrl: string, body: string, pattern: string): string | null {
  const text = body.replaceAll("\\/", "/").replaceAll("&amp;", "&");
  const found: { at: number; url: string }[] = [];
  for (const m of text.matchAll(/https:\/\/[^\s"'<>\\()]+/g)) found.push({ at: m.index, url: m[0] });
  for (const m of text.matchAll(/href\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    try {
      found.push({ at: m.index, url: new URL(m[1] ?? m[2] ?? "", pageUrl).href });
    } catch {
      // Not a link.
    }
  }
  return found.sort((a, b) => a.at - b.at).find((f) => fitsPattern(pattern, f.url))?.url ?? null;
}

/** Where a page names the version, for version_from page: literal text with exactly one "*", such as "LightBurn-v*". */
export const versionMark = (v: unknown): v is string => typeof v === "string" && v.length >= 3 && v.length <= 100 && /^[\x20-\x7e]+$/.test(v) && v.split("*").length === 2;

/**
 * A release folder on a listing, for version_from page with `folder`: one path segment of letters, digits, ".", "_",
 * "+" or "-" with exactly one "*", ending in "/" ("Blender*", "release-*" or a bare "*", each with its "/"). It may go on
 * with one to three literal segments, each ending in "/", for a release folder that keeps its builds a level or more
 * down ("release-*" then "macos-arm64", each with its "/"); those segments hold no "*" and are never "." or "..".
 * Filled in, it is a link relative to the listing, so it never leaves the listing's server or goes up a level.
 */
export const folderMark = (v: unknown): v is string =>
  typeof v === "string" &&
  v.length <= 100 &&
  /^[A-Za-z0-9._+-]*\*[A-Za-z0-9._+-]*\/(?:[A-Za-z0-9._+-]+\/){0,3}$/.test(v) &&
  v.split("/").slice(1, -1).every((seg) => seg !== "." && seg !== "..");

/** The part of a folder mark the listing names: its first segment, the one with the "*", with its "/". */
export const releaseFolder = (folder: string): string => folder.slice(0, folder.indexOf("/") + 1);

/**
 * The highest release a listing names at a folder mark: the folder must start a link, right after a quote (a relative
 * href) or a "/" (an absolute one), so "Blender*" plus "/" never takes the tail of another name. A bare "*" counts only
 * right after a quote: after a "/" it would take any number in any link's path, such as the footer's
 * "https://www.linkedin.com/company/29561/" on KDE's listings. Null when none.
 */
export function folderVersion(body: string, folder: string): string | null {
  if (!folderMark(folder)) return null;
  const mark = releaseFolder(folder);
  const starts = mark.startsWith("*") ? ['"', "'"] : ['"', "'", "/"];
  const found = starts.map((q) => findVersion(body, `${q}${mark}`)).filter((v): v is string => v !== null);
  return found.reduce<string | null>((best, v) => (best === null || compareVersions(v, best) > 0 ? v : best), null);
}

/**
 * The newest download link on a release folder's page, for version_from page with `folder`: of the links that fit the
 * pattern (see findLink), the one with the highest version in the pattern's last "*". Null when no link fits.
 */
export function newestLink(pageUrl: string, body: string, pattern: string): string | null {
  const text = body.replaceAll("\\/", "/").replaceAll("&amp;", "&");
  const urls: string[] = [];
  for (const m of text.matchAll(/https:\/\/[^\s"'<>\\()]+/g)) urls.push(m[0]);
  for (const m of text.matchAll(/href\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    try {
      urls.push(new URL(m[1] ?? m[2] ?? "", pageUrl).href);
    } catch {
      // Not a link.
    }
  }
  const lit = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const parts = pattern.split("*");
  const last = new RegExp(`^${parts.slice(0, -1).map(lit).join(STAR)}(${STAR})${lit(parts.at(-1)!)}$`);
  let best: { url: string; v: string } | null = null;
  for (const url of urls) {
    if (!fitsPattern(pattern, url)) continue;
    const v = last.exec(url)?.[1];
    if (v !== undefined && (best === null || compareVersions(v, best.v) > 0)) best = { url, v };
  }
  return best?.url ?? null;
}

/** -1, 0 or 1: versions compared part by part ("." "_" "-" "+" separate), numbers as numbers, so 1.10 is above 1.9. */
// Only used to pick the newest version a vendor's page names; what is installed is compared by the app itself.
export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[._+-]/);
  const pb = b.split(/[._+-]/);
  for (let n = 0; n < Math.max(pa.length, pb.length); n++) {
    // A part with letters where the other version has ended is a pre-release of it: 2.1-beta is below 2.1.
    const digits = (s: string | undefined) => s === undefined || /^[0-9]+$/.test(s);
    if (pa[n] === undefined && !digits(pb[n])) return 1;
    if (pb[n] === undefined && !digits(pa[n])) return -1;
    const x = pa[n] ?? "0";
    const y = pb[n] ?? "0";
    if (x === y) continue;
    const num = /^[0-9]+$/.test(x) && /^[0-9]+$/.test(y);
    if (num ? BigInt(x) !== BigInt(y) : true) return (num ? BigInt(x) < BigInt(y) : x < y) ? -1 : 1;
  }
  return 0;
}

/**
 * The version a page names, for version_from page with a `version` mark: every place where the text of the mark
 * stands with a version in the place of its "*", and of those the highest version. A version is numbers joined by
 * ".", "_" or "-" and nothing else, so "2.1-beta" and "3.0rc1" are never taken: this runs every hour with nobody
 * looking, and a pre-release must not become the latest version that way. One fixed rule for every recipe: the mark is
 * literal text, never an expression. Null when the page has none.
 */
export function findVersion(body: string, mark: string): string | null {
  if (!versionMark(mark)) return null;
  // A space in the mark stands for any run of white space on the page, line breaks included: Ableton's release notes
  // put the version alone on its line between indented lines ("<h2 class=\"\"> * Release Notes", PR 756).
  const lit = (s: string) => s.split(/ +/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+");
  const [before, after] = mark.split("*") as [string, string];
  // A mark that ends in "*" must not stop halfway: "App-*" takes the 2.9 of "App-2.9.dmg", but not the 3.0 of
  // "App-3.0-beta.dmg" or "App-3.0rc1.dmg", nor the 3 of "App-3.0".
  const re = new RegExp(`${lit(before)}([0-9]+(?:[._-][0-9]+){0,19})${after ? lit(after) : "(?![A-Za-z0-9]|[._-][0-9]|[-+_][A-Za-z])"}`, "g");
  let best: string | null = null;
  for (const m of body.matchAll(re)) if (best === null || compareVersions(m[1]!, best) > 0) best = m[1]!;
  return best;
}

/**
 * The file of a GitHub release, for version_from github: letters, digits, ".", "_", "-" and at most one "*", which is
 * where the version goes. Filled in, never matched: the Mac builds the download from the tag and this name.
 */
export const githubAsset = (v: unknown): v is string => typeof v === "string" && /^(?=.{1,100}$)[A-Za-z0-9._-]*\*?[A-Za-z0-9._-]*$/.test(v) && v !== "." && v !== "..";

/**
 * The fixed text before the version in every tag of a GitHub repository, for version_from github: "core@" for tags
 * like "core@13.5.0", "macfuse-" for "macfuse-5.5.0". Literal, never a pattern; never "/", "%", a space or "..".
 */
export const tagPrefix = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9._@+-]{0,39}$/.test(v) && !v.includes("..");

/**
 * Version and download of the latest GitHub release, from where https://github.com/<repo>/releases/latest redirects to:
 * the same rule a reader on the Mac applies. Only a tag of the recipe's own repository, from a fixed
 * character set; the version is the tag without a leading "v"; the download is built from the tag and the asset name.
 *
 * With a tag prefix ("core@") the tag must start with exactly that text, and the version is the tag without it (and
 * then without a leading "v"). Such a tag may hold "@", which GitHub sends as it is or as "%40": only "%40" is decoded,
 * any other "%" is refused, and "@" may stand only inside the prefix. In the download URL the tag has "@" as "%40".
 */
export function githubRelease(location: string, repo: string, asset: string, prefixOfTag?: string): { url: string; version: string } {
  const prefix = `https://github.com/${repo}/releases/tag/`;
  if (location.length > 300 || !location.toLowerCase().startsWith(prefix.toLowerCase())) throw new Error(`GitHub releases of ${repo}: no published release`);
  if (prefixOfTag !== undefined) return prefixedRelease(location.slice(prefix.length), repo, asset, prefixOfTag);
  const tag = location.slice(prefix.length);
  if (!/^[A-Za-z0-9][A-Za-z0-9._+-]{0,99}$/.test(tag) || tag.includes("..")) throw new Error(`GitHub release of ${repo}: the tag ${tag.slice(0, 40)} is not a version`);
  const version = /^[vV]/.test(tag) ? tag.slice(1) : tag;
  if (!/^[A-Za-z0-9][A-Za-z0-9._+() -]{0,59}$/.test(version)) throw new Error(`GitHub release of ${repo}: the tag ${tag} is not a version`);
  return { url: `https://github.com/${repo}/releases/download/${tag}/${asset.replaceAll("*", version)}`, version };
}

function prefixedRelease(raw: string, repo: string, asset: string, prefixOfTag: string): { url: string; version: string } {
  const notVersion = (why: string) => new Error(`GitHub release of ${repo}: the tag ${raw.slice(0, 40)} is not a version (${why})`);
  if (!tagPrefix(prefixOfTag)) throw new Error(`GitHub release of ${repo}: the tag prefix is not allowed`);
  const tag = raw.replaceAll("%40", "@");
  if (tag.includes("%")) throw notVersion("only %40 may be encoded");
  if (!/^[A-Za-z0-9][A-Za-z0-9._@+-]{0,99}$/.test(tag) || tag.includes("..")) throw notVersion("characters");
  if (!tag.startsWith(prefixOfTag)) throw notVersion(`it does not start with ${prefixOfTag}`);
  const rest = tag.slice(prefixOfTag.length);
  if (!rest || rest.includes("@")) throw notVersion("nothing, or an @, after the prefix");
  const version = /^[vV]/.test(rest) ? rest.slice(1) : rest;
  if (!/^[A-Za-z0-9][A-Za-z0-9._+() -]{0,59}$/.test(version)) throw notVersion("the version");
  return { url: `https://github.com/${repo}/releases/download/${tag.replaceAll("@", "%40")}/${asset.replaceAll("*", version)}`, version };
}

/** The pattern with `version` in every "*"; null when that is not a link the pattern itself would accept. */
export function fillPattern(pattern: string, version: string): string | null {
  const link = pattern.replaceAll("*", version);
  return fitsPattern(pattern, link) ? link : null;
}

/** A Sparkle enclosure pattern: a whole https URL with "*" for any text, such as the TeamViewer Host package after "*". */
export function enclosurePattern(x: unknown): boolean {
  return typeof x === "string" && /^[!-~]{1,300}$/.test(x) && (x.startsWith("https://") || x.startsWith("*")) && /[^*]/.test(x);
}

/** Attributes an enclosure must have: a vendor's own, such as teamviewer:module, never one Sparkle or RSS defines. */
export function enclosureAttributes(x: unknown): boolean {
  if (typeof x !== "object" || x === null || Array.isArray(x)) return false;
  const entries = Object.entries(x);
  return (
    entries.length >= 1 &&
    entries.length <= 4 &&
    entries.every(([k, v]) => /^[A-Za-z][\w.-]{0,39}:[A-Za-z][\w.-]{0,39}$/.test(k) && !k.startsWith("sparkle:") && typeof v === "string" && /^[ -~]{1,100}$/.test(v) && v.trim() === v)
  );
}

/** A relative path inside a disk image or archive: no leading slash, no "..", no wildcards. */
const innerPath = (v: unknown, ext: string): v is string =>
  typeof v === "string" && v.endsWith(ext) && !v.startsWith("/") && !v.split("/").includes("..") && !/[*?[\]\n]/.test(v) && v.length <= 300;
/**
 * install.pkg: a relative path to a package inside the disk image or zip, like innerPath, but a vendor that puts the version in
 * the package's name and folder (Adobe Acrobat Reader: `AcroRdrDC_2600322210_MUI/AcroRdrDC_2600322210_MUI.pkg`) may
 * write a `*` for it: at most one per path segment and four in all, each next to at least three literal characters in
 * its segment. A `*` stands for 1 to 100 letters, digits, ".", "_", "+" or "-" inside one segment, as in a link
 * pattern. A reader installs the package only when exactly one path in it fits (findPkg).
 */
export const pkgPattern = (v: unknown): v is string => {
  if (typeof v !== "string" || !v.endsWith(".pkg") || v.startsWith("/") || v.length > 300 || /[?[\]\n\\]/.test(v)) return false;
  const segs = v.split("/");
  if (segs.some((g) => g === "" || g === "." || g === "..")) return false;
  const stars = segs.map((g) => g.split("*").length - 1);
  return stars.every((n, k) => n <= 1 && (n === 0 || segs[k]!.length - 1 >= 3)) && stars.reduce((a, b) => a + b, 0) <= 4;
};

/**
 * Whether the recipe installs the only package at the top of its zip: format zip without app, pkg and installer, for a
 * vendor whose package has a name in every version that a `*` in install.pkg does not cover (`App(6.1.2).pkg`).
 */
export const onlyPackage = (i: { format?: unknown; app?: unknown; pkg?: unknown; installer?: unknown }): boolean =>
  i.format === "zip" && i.app === undefined && i.pkg === undefined && i.installer === undefined;

/** Whether the recipe installs a package: the download itself, or one in a dmg or zip. */
export const installsPackage = (i: { format?: unknown; app?: unknown; pkg?: unknown; installer?: unknown }): boolean =>
  i.format === "pkg" || i.pkg !== undefined || onlyPackage(i);

/**
 * Whether a name at the top of a zip counts for onlyPackage: it ends in ".pkg" and does not start with ".", which
 * leaves out the "._App.pkg" files a Mac adds to an archive.
 */
export const topPackageName = (name: string): boolean => name.endsWith(".pkg") && !name.startsWith(".") && !name.includes("/");

/** Whether a relative path in a disk image or zip fits an install.pkg (pkgPattern), segment by segment. */
export function fitsPkgPattern(pattern: string, path: string): boolean {
  if (!pkgPattern(pattern)) return false;
  const want = pattern.split("/");
  const have = path.split("/");
  if (want.length !== have.length) return false;
  return want.every((w, n) => fitsPkgSegment(w, have[n]!));
}

/** Whether one name fits one segment of an install.pkg: the same text, or with a `*` where 1 to 100 allowed characters are. */
export function fitsPkgSegment(w: string, h: string): boolean {
  if (!w.includes("*")) return w === h;
  return h !== "." && h !== ".." && new RegExp(`^${w.split("*").map((lit) => lit.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(STAR)}$`).test(h);
}

/** An absolute path to remove: only under the given roots, never with wildcards or "..". */
/**
 * Where a package without an app may leave the bundle that install.bundle names, or the bundles its uninstall.remove
 * names: one bundle directly in one of these system folders, with that folder's extension. A fixed list, the same as
 * the app updater's: a new place is a change on every reader first, never only a recipe.
 */
export const BUNDLE_PLACES = [
  { folder: "/Library/Filesystems/", ext: ".fs" },
  { folder: "/Library/Frameworks/", ext: ".framework" },
  { folder: "/Library/PreferencePanes/", ext: ".prefPane" },
  { folder: "/Library/Java/JavaVirtualMachines/", ext: ".jdk" },
  { folder: "/Library/Audio/Plug-Ins/HAL/", ext: ".driver" },
] as const;

/**
 * `<folder><name><ext>` for one of BUNDLE_PLACES: one plain name (not hidden, no control characters, no "/" or ":", at
 * most 100 characters with its extension), so never ".." and never a path further down.
 */
export const bundlePlace = (v: unknown): v is string => {
  if (typeof v !== "string") return false;
  for (const { folder, ext } of BUNDLE_PLACES) {
    if (!v.startsWith(folder)) continue;
    const name = v.slice(folder.length);
    // Length in characters (code points), as Swift's String.count counts them closely enough for plain names.
    return [...name].length <= 100 && name.length > ext.length && name.endsWith(ext) && !name.startsWith(".") && !/[\u0000-\u001f\u007f/:]/.test(name);
  }
  return false;
};

/**
 * uninstall.vendor_script: a path inside a bundle, under Contents/, with at most 20 plain names (never "." or "..",
 * never hidden, no ":" or control characters, each at most 255 characters) and at most 300 characters in all.
 */
export const bundleRelativePath = (v: unknown): v is string => {
  if (typeof v !== "string" || v.length > 300) return false;
  const parts = v.split("/");
  return parts.length >= 2 && parts.length <= 20 && parts[0] === "Contents" && parts.every((p) => p !== "" && !p.startsWith(".") && p.length <= 255 && !/[\p{Cc}\p{Cf}:]/u.test(p));
};

const removable = (v: unknown, roots: string[]): v is string =>
  typeof v === "string" && roots.some((r) => v.startsWith(r) && v.length > r.length) && !v.split("/").includes("..") && !/[*?[\]\n]/.test(v) && v.length <= 300;

/** The roots a user-data pattern may sit under, one folder deep. There is none under Preferences. */
export const USER_DATA_PATTERN_ROOTS = ["Application Support", "Caches", "Logs"];
/** A folder or file name in a user-data pattern: not empty, not hidden (so never "." or ".."), no "/", "*", control or format character. */
const literalName = (s: string) => s.length > 0 && !s.startsWith(".") && !s.includes("/") && !s.includes("*") && !/[\p{Cc}\p{Cf}]/u.test(s);

/**
 * The one wildcard a `remove_user_data` entry may have, for apps that keep their data in a folder per version
 * (`~/Library/Application Support/JetBrains/PhpStorm2026.3`):
 *
 *     ~/Library/<Application Support | Caches | Logs>/<folder>/<prefix>*
 *
 * Exactly one "*", as the last character; no "?", "[", "]" or "\"; exactly one literal folder between the root and the
 * name; a prefix of at least three characters that ends in a digit (`PhpStorm20*`), so it reaches the version folders of
 * one app and not a sibling edition with a longer name (`PyCharm*` would also reach `PyCharmCE2024.3`). On the Mac only
 * that one folder is listed, links are skipped, and more than 20 matches removes none of them.
 * Returns the folder and the prefix, or null when the path is not exactly that shape.
 */
export function userDataPattern(v: unknown): { folder: string; prefix: string } | null {
  if (typeof v !== "string" || v.length > 300 || /[?[\]\\\n\r\0]/.test(v)) return null;
  if (v.split("*").length !== 2 || !v.endsWith("*")) return null;
  // Empty components kept, so "~/Library/Caches//Foo1*" does not pass as the right depth.
  const parts = v.split("/");
  if (parts.length !== 5 || parts[0] !== "~" || parts[1] !== "Library" || !USER_DATA_PATTERN_ROOTS.includes(parts[2]!)) return null;
  const folder = parts[3]!;
  const prefix = parts[4]!.slice(0, -1);
  if (!literalName(folder) || !literalName(prefix) || prefix.length < 3 || !/[0-9]$/.test(prefix)) return null;
  return { folder: parts.slice(0, 4).join("/"), prefix };
}

/** A `remove_user_data` entry: a plain path under ~/Library/, or the one bounded wildcard of userDataPattern(). */
const userDataPath = (v: unknown): v is string => (typeof v === "string" && v.includes("*") ? userDataPattern(v) !== null : removable(v, ["~/Library/"]));

/**
 * One part of a path below /usr/local/ for a command-line tool: 1 to 255 characters, not hidden (so never "." or ".."),
 * no control character and none of : * ? [ ] \. The same rule as the app updater.
 */
const plainName = (p: string) => p.length >= 1 && p.length <= 255 && !p.startsWith(".") && !/[\u0000-\u001f\u007f:*?[\]\\]/.test(p);

/** Folders of /usr/local/ that are never a tool's own folder: shared by many programs, or Homebrew's. */
export const SHARED_LOCAL_FOLDERS = ["bin", "sbin", "share", "lib", "libexec", "include", "etc", "var", "opt", "src", "man", "homebrew", "cellar", "caskroom", "frameworks", "remotedesktop"];

/**
 * install.binary of a tool: /usr/local/bin/<name>, or a path in the tool's own folder /usr/local/<folder>/... (2 to 10
 * plain names in all, the folder not one of SHARED_LOCAL_FOLDERS), at most 300 characters. Never /opt. Returns the own
 * folder (/usr/local/<folder>), "" for /usr/local/bin/<name>, or null when the path does not fit.
 */
export function toolBinary(v: unknown): string | null {
  if (typeof v !== "string" || v.length > 300 || !v.startsWith("/usr/local/")) return null;
  const parts = v.slice("/usr/local/".length).split("/");
  if (parts.length < 2 || parts.length > 10 || !parts.every(plainName)) return null;
  if (parts[0] === "bin") return parts.length === 2 ? "" : null;
  if (SHARED_LOCAL_FOLDERS.includes(parts[0]!.toLowerCase())) return null;
  return `/usr/local/${parts[0]}`;
}

/** The shared folders where a tool's uninstall.remove may name a symbolic link into its own folder, 1 to 6 names down. */
export const TOOL_LINK_PLACES = ["/usr/local/share/man/", "/usr/local/share/zsh/site-functions/", "/usr/local/share/bash-completion/", "/usr/local/share/fish/"];

/**
 * An uninstall.remove entry of a tool: /usr/local/bin/<name>, or 1 to 6 plain names below one of TOOL_LINK_PLACES; at
 * most 300 characters. A reader removes it only when it is a symbolic link into the tool's own folder.
 */
export const toolLink = (v: unknown): v is string => {
  if (typeof v !== "string" || v.length > 300 || !v.startsWith("/usr/local/")) return false;
  if (!v.slice("/usr/local/".length).split("/").every(plainName)) return false;
  if (v.startsWith("/usr/local/bin/")) return v.slice("/usr/local/bin/".length).split("/").length === 1;
  return TOOL_LINK_PLACES.some((place) => {
    if (!v.startsWith(place)) return false;
    const n = v.slice(place.length).split("/").length;
    return n >= 1 && n <= 6;
  });
};

/** A tool's install.receipt: a full package ID, or a prefix of 8 to 201 characters with one * at the end. */
export const toolReceipt = (v: unknown): v is string => typeof v === "string" && (PKG_ID_RE.test(v) || /^[A-Za-z0-9][A-Za-z0-9._-]{7,200}\*$/.test(v));

/** Home folders a tool's remove_user_data never names: shared configuration, shells, keys and credentials of everything. */
export const PROTECTED_HOME_NAMES = ["ssh", "gnupg", "config", "local", "cache", "trash", "zshrc", "zshenv", "zprofile", "zlogin", "zlogout", "zsh_history", "zsh_sessions", "bashrc", "bash_profile", "bash_history", "bash_sessions", "profile", "inputrc", "gitconfig", "cfusertextencoding", "ds_store", "docker", "kube", "npmrc", "netrc", "pki", "keychain"];

/**
 * A remove_user_data entry only a tool may have: exactly ~/.config/<name> or ~/.<name>, one name (letters, digits and
 * . _ -, at most 100, no ".."), never one of PROTECTED_HOME_NAMES. Never a path inside it, never a wildcard.
 */
export const toolHomeData = (v: unknown): v is string => {
  if (typeof v !== "string") return false;
  const name = v.startsWith("~/.config/") ? v.slice("~/.config/".length) : v.startsWith("~/.") ? v.slice("~/.".length) : null;
  return name !== null && /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(name) && !name.includes("..") && !PROTECTED_HOME_NAMES.includes(name.toLowerCase());
};

/**
 * The version in the file name of a download URL, for version_from redirect: the last path component of the URL, and
 * in it the first run of numbers joined by ".", "_" or "-" ("…/Sonos_90.0-82050.dmg" -> "90.0-82050"). One fixed rule
 * for every recipe, so a recipe never carries a pattern. Null when the name has no such run.
 */
export function versionInFileName(url: string): string | null {
  let name: string;
  try {
    name = new URL(url).pathname.split("/").filter(Boolean).pop() ?? "";
    name = decodeURIComponent(name);
  } catch {
    return null;
  }
  return /[0-9]+(?:[._-][0-9]+)+/.exec(name)?.[0] ?? null;
}

/**
 * A version a reader can put in order: only numbers (at most 12, each of 1 to 12 digits), each two joined by exactly
 * one ".", "_", "-" or "+", and nothing else: no spaces, no brackets, no empty part and no separator at the start or the
 * end. At most 60 characters. "1.2.3", "90.0-82050", "12_3_1" and "0.4.30+2" are; "1.60.1 (92169)", "1..2", "1.2.",
 * "0.1.936-beta", "2026.11.261430-latest", "v2.1.7", "1.26b" and "R 4.6.2 GUI 1.84" are not. The separators only
 * separate: "0.4.30+2" is compared as 0.4.30.2, a missing number counting as 0. The app updater compares versions by
 * exactly this rule and cannot compare any other pair, so it can never offer an update for an
 * app whose version does not fit. The recipe check refuses such an app version and versions.json never carries one.
 */
/** A version as a source or an app gives it, as versions.json, status.json, withheld/ and accepted/ take it. */
export const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+() -]{0,59}$/;
export const COMPARABLE_VERSION_RE = /^[0-9]{1,12}(?:[._+-][0-9]{1,12}){0,11}$/;

/** Whether a reader can compare `v` with another version (see COMPARABLE_VERSION_RE). */
export const comparableVersion = (v: string): boolean => v.length <= 60 && COMPARABLE_VERSION_RE.test(v);

/** Why `v` cannot be compared, for a failure or a warning. */
export const notComparable = (v: string): string =>
  `${JSON.stringify(v)} is not a version a reader can compare: only numbers, each two joined by one ".", "_", "-" or "+", without spaces, brackets, words or letters such as "beta", "latest", "b" or a leading "v"`;

/**
 * With `version_number: leading` a recipe says that only the number at the start of a version counts, for an app whose
 * version always carries a word, a letter or a build tag (`1.27.1b`, `v2.1.0`, `7.86.0_f6d0464u`, `0.1.939-beta`,
 * `2026.12.180832-latest`) or a build in brackets or after a space (`3.29.2(400)`, `19.1 (2837)`, `4.8 R0004`). The
 * number is numbers joined by "." only: at most 12, each of 1 to 12 digits, after at most one leading "v" or "V". What follows it is one word of letters, digits, ".", "-", "_" and "+": directly behind the
 * number when it starts with "-", "_", "+" or a letter; after one space when it starts with a letter; or in one pair of
 * brackets, with or without one space before it. So a number after a space ("1.2 3") is never dropped. The whole version
 * is at most 60 characters. Anything else gives null: no version, so no update, never a
 * guess. Applying it twice gives the same answer, so a version that versions.json already carries in this form stays as
 * it is. A reader applies exactly this rule to the installed app's version and to the source's, and a reader that does
 * not know the field leaves the recipe out.
 */
export const LEADING_NUMBER_RE = /^[vV]?([0-9]{1,12}(?:\.[0-9]{1,12}){0,11})(?:[-_+A-Za-z][A-Za-z0-9._+-]*| ?\([A-Za-z0-9._+-]+\)| [A-Za-z][A-Za-z0-9._+-]*)?$/;

/** The number at the start of `v` (see LEADING_NUMBER_RE), or null. */
export function leadingNumber(v: string): string | null {
  if (v.length > 60) return null;
  return LEADING_NUMBER_RE.exec(v)?.[1] ?? null;
}

/**
 * With `version_build: suffix` a recipe says that its app's version is a version number with a separate build number:
 * numbers joined by "." (at most 11, each of 1 to 12 digits), then optionally one build number of 1 to 12 digits after
 * "+", "-" or "_". "0.4.32+3" and "0.4.32-3" are both version 0.4.32, build 3; "0.4.32" is build 0. A reader compares
 * the version numbers first, a missing number counting as 0, and the build numbers only when those are equal, so
 * "2.0+7" is below "2.0.1+1", and shows the version as "0.4.32 (build 3)". Null when the version does not fit: no
 * version, so no update. Without the field the separators only separate, as always. A reader that does not know the
 * field leaves the recipe out.
 */
export function buildSplit(v: string): { number: string; build: string | null } | null {
  if (v.length > 60) return null;
  const m = /^([0-9]{1,12}(?:\.[0-9]{1,12}){0,10})(?:[+_-]([0-9]{1,12}))?$/.exec(v);
  return m ? { number: m[1]!, build: m[2] ?? null } : null;
}

/** Whether a reader can compare `v` for this recipe: comparableVersion, and with `version_build: suffix` buildSplit too. */
export function readerComparable(r: Pick<Recipe, "version_number" | "version_build">, v: string): boolean {
  const said = readerVersion(r, v);
  return comparableVersion(said) && (r.version_build !== "suffix" || buildSplit(said) !== null);
}

/** Why `v` cannot be compared for this recipe, for a failure or a warning. */
export function notReaderComparable(r: Pick<Recipe, "version_build">, v: string): string {
  return r.version_build === "suffix" && comparableVersion(v)
    ? `${JSON.stringify(v)} does not fit version_build: suffix: a version number (numbers joined by ".") and at most one build number after "+", "-" or "_"`
    : notComparable(v);
}

/**
 * The version a reader compares, from what an app or a source says: as it is, or with `version_number: leading` its
 * leading number. When that rule finds no number the version is returned as it is, so the check that follows
 * (comparableVersion) fails on it and names it.
 */
export function readerVersion(r: Pick<Recipe, "version_number">, v: string): string {
  return r.version_number === "leading" ? (leadingNumber(v) ?? v) : v;
}

/** Are two version strings the same when ".", "_", "-" and "+" count as one separator ("90.0-82050" and "90.0.82050", "2026.12.0-298" and "2026.12.0+298")? */
export function sameVersion(a: string, b: string): boolean {
  const parts = (v: string) => v.trim().split(/[._+-]/).join(".");
  return parts(a) === parts(b);
}

/** One field of a JSON path, and what it takes from the list in that field: one index, or a choice. */
export interface JsonStep {
  name: string;
  index?: number;
  /** `[key=value]`, at most four: keep the elements whose own field `key` is `value`. */
  where: { key: string; value: string }[];
  /** `[max:key]`: of the elements left, the one with the highest version in its own field `key`. */
  max?: string;
}

const JSON_NAME = "[A-Za-z_][A-Za-z0-9_-]*";
const JSON_WHERE = `\\[${JSON_NAME}=[A-Za-z0-9](?:[A-Za-z0-9 ._+/-]{0,58}[A-Za-z0-9._+/-])?\\]`;
const JSON_STEP = `${JSON_NAME}(?:\\[\\d+\\]|(?:${JSON_WHERE}){1,4}(?:\\[max:${JSON_NAME}\\])?|\\[max:${JSON_NAME}\\])?`;
const JSON_PATH_RE = new RegExp(`^${JSON_STEP}(?:\\.${JSON_STEP})*$`);

/**
 * A path in a vendor's JSON, or null when it is not one: field names joined by dots, at most 300 characters. A name may
 * hold "-" after its first character (build-version). After a name one element of the list in that field may be taken:
 * by its place (`releases[0]`), or by one to four `[key=value]` and then at most one `[max:key]`, or by `[max:key]`
 * alone. A value is 1 to 60 letters, digits, spaces, ".", "_", "+", "/" and "-", from a letter or digit and not to a
 * space, so a dot in it does not end the name. A path holds at most one `[max:key]`. How it chooses is in jsonPath
 * (tools/verify.ts).
 */
export function parseJsonPath(path: string): JsonStep[] | null {
  if (path.length > 300 || !JSON_PATH_RE.test(path)) return null;
  const steps = [...path.matchAll(new RegExp(JSON_STEP, "g"))].map(([text]): JsonStep => {
    const index = /\[(\d+)\]$/.exec(text)?.[1];
    const max = /\[max:([^\]]+)\]$/.exec(text)?.[1];
    return {
      name: /^[^[]+/.exec(text)![0],
      ...(index === undefined ? {} : { index: Number(index) }),
      where: [...text.matchAll(/\[([^\]=:]+)=([^\]]+)\]/g)].map((m) => ({ key: m[1]!, value: m[2]! })),
      ...(max === undefined ? {} : { max }),
    };
  });
  return steps.filter((s) => s.max !== undefined).length > 1 ? null : steps;
}

const jsonPathText = (v: unknown): v is string => typeof v === "string" && parseJsonPath(v) !== null;

/**
 * Whether two paths of one source choose the same element: with a `[max:key]` in either, both must be the same text up
 * to and including it. Else the version of one element could go with the download of another.
 */
export function sameChoice(version: string, download: string): boolean {
  const upTo = (p: string) => /^.*\[max:[^\]]+\]/.exec(p)?.[0];
  return upTo(version) === upTo(download);
}

/** Every field the recipe format knows, per place. checkRecipe() refuses any other. */
/**
 * min_update_frequency: after how many days without a new version the weekly report names an app. Without the field it is
 * the default. Nothing else follows from it: only a person deprecates an app (docs/reference.md, "When an app may have
 * stopped"). Only for the checks of this repository: build.ts leaves it out of recipes.json.
 */
export const MIN_UPDATE_FREQUENCY = { default: 180, min: 30, max: 1825 } as const;

export const RECIPE_FIELDS = {
  top: ["id", "kind", "component_type", "name", "vendor", "bundle_id", "team_id", "homepage", "description", "category", "version_key", "version_number", "version_build", "major_upgrade", "min_macos", "min_update_frequency", "info", "updates", "install", "uninstall", "aliases", "sources"],
  updates: ["by", "reason"],
  install: ["format", "app", "pkg", "installer", "bundle", "receipt", "binary", "binary_identifier", "download", "version_from", "blocking", "self_updates", "self_updates_when"],
  installer: ["app", "kind"],
  version_from: {
    github: ["type", "repo", "asset", "tag_prefix"],
    sparkle: ["type", "feed", "version", "item", "enclosure", "enclosure_attribute", "channel"],
    json: ["type", "url", "version", "download"],
    electron: ["type", "feed", "asset"],
    redirect: ["type"],
    extract: ["type"],
    page: ["type", "url", "version", "folder"],
  },
  uninstall: ["quit", "remove", "launchd", "pkgutil", "remove_user_data", "vendor_script"],
  sources: ["installomator", "homebrew"],
} as const;

export class RecipeError extends Error {}

/** Throws a RecipeError naming the file and the field when the recipe does not fit; returns it otherwise. */
export function checkRecipe(file: string, raw: unknown): Recipe {
  const bad = (field: string, why = "") => new RecipeError(`${file}: ${field}${why ? ` (${why})` : ""}`);
  const only = (o: Record<string, unknown>, where: string, keys: readonly string[]) => {
    for (const k of Object.keys(o)) if (!keys.includes(k)) throw bad(`${where}${k}`, "unknown field");
  };
  const list = (v: unknown, field: string, ok: (x: unknown) => boolean, why: string) => {
    if (v === undefined) return;
    if (!Array.isArray(v) || v.length > 50 || !v.every(ok)) throw bad(field, why);
    if (new Set(v).size !== v.length) throw bad(field, "duplicates");
  };
  const str = (v: unknown, re: RegExp) => typeof v === "string" && re.test(v);

  if (!isObj(raw)) throw bad("the file", "not a YAML mapping");
  const r = raw;
  // A draft marks what a person still has to settle with REVIEW. Some fields would take that word as a value (a label,
  // a file name), so it is refused wherever it stands, also as a key.
  const review = (v: unknown, at: string): void => {
    if (v === REVIEW) throw bad(at, "REVIEW: a person still has to settle this");
    if (Array.isArray(v)) v.forEach((x, i) => review(x, `${at}[${i}]`));
    else if (isObj(v)) for (const [k, x] of Object.entries(v)) {
      if (k === REVIEW) throw bad(`${at}${at ? "." : ""}${k}`, "REVIEW: a person still has to settle this");
      review(x, `${at}${at ? "." : ""}${k}`);
    }
  };
  review(r, "");
  only(r, "", RECIPE_FIELDS.top);
  if (!str(r.id, ID_RE) || `${r.id}.yaml` !== file) throw bad("id", "lowercase with hyphens, same as the file name");
  for (const f of ["name", "vendor"] as const) if (typeof r[f] !== "string" || !r[f] || (r[f] as string).length > 100) throw bad(f);
  if (!str(r.bundle_id, BUNDLE_RE)) throw bad("bundle_id");
  if (!str(r.team_id, TEAM_RE)) throw bad("team_id", "10 capitals or digits");
  if (!httpsUrl(r.homepage)) throw bad("homepage", "an https URL");
  if (typeof r.description !== "string" || r.description.length < 20 || r.description.length > 200) throw bad("description", "20 to 200 characters");
  if (!CATEGORIES.includes(r.category as Recipe["category"])) throw bad("category", `one of ${CATEGORIES.join(", ")}`);
  if (r.version_key !== undefined && r.version_key !== "CFBundleShortVersionString" && r.version_key !== "CFBundleVersion") throw bad("version_key");
  if (r.version_number !== undefined && r.version_number !== "leading") throw bad("version_number", "only leading");
  if (r.version_build !== undefined && r.version_build !== "suffix") throw bad("version_build", "only suffix");
  if (r.version_build !== undefined && r.version_number !== undefined) throw bad("version_build", "not together with version_number");
  if (r.major_upgrade !== undefined) {
    if (!MAJOR_UPGRADES.includes(r.major_upgrade as (typeof MAJOR_UPGRADES)[number])) throw bad("major_upgrade", MAJOR_UPGRADES.join(" | "));
    // A build number says nothing about the major version, so a reader could not tell when to ask.
    if (r.major_upgrade !== "auto" && r.version_key === "CFBundleVersion") throw bad("major_upgrade", "not with version_key: CFBundleVersion");
  }
  if (r.min_macos !== undefined && !str(r.min_macos, MACOS_RE)) throw bad("min_macos");
  if (r.min_update_frequency !== undefined && !(Number.isInteger(r.min_update_frequency) && r.min_update_frequency >= MIN_UPDATE_FREQUENCY.min && r.min_update_frequency <= MIN_UPDATE_FREQUENCY.max)) throw bad("min_update_frequency", `whole days, ${MIN_UPDATE_FREQUENCY.min} to ${MIN_UPDATE_FREQUENCY.max}`);
  if (r.info !== undefined && (!isObj(r.info) || JSON.stringify(r.info).length > 2000)) throw bad("info", "a mapping of informative data, at most 2000 characters as JSON");
  // The one key with a fixed value: the site shows it, so a typo must not pass.
  if (r.info?.role !== undefined && r.info.role !== UPDATE_MANAGER) throw bad("info.role", `only ${UPDATE_MANAGER}`);
  if (r.updates !== undefined) {
    if (!isObj(r.updates)) throw bad("updates");
    only(r.updates, "updates.", RECIPE_FIELDS.updates);
    if (r.updates.by !== "vendor" || typeof r.updates.reason !== "string" || !r.updates.reason) throw bad("updates", "by: vendor, with a reason");
  }

  if (!isObj(r.install)) throw bad("install");
  const i = r.install;
  only(i, "install.", RECIPE_FIELDS.install);
  if (!FORMATS.includes(i.format as Recipe["install"]["format"])) throw bad("install.format", FORMATS.join(" | "));
  // A tar archive only ever holds an app that is copied: the one thing vendors ship in one, and the least a reader opens.
  if (i.format === "tar" && (i.app === undefined || i.pkg !== undefined || i.installer !== undefined)) throw bad("install", "a tar needs app, and takes no pkg or installer");
  if (i.installer !== undefined) {
    // An installer app replaces app and pkg: it is run, not copied, and it decides where the app goes.
    if (!isObj(i.installer)) throw bad("install.installer", "a mapping with app and kind");
    only(i.installer, "install.installer.", RECIPE_FIELDS.installer);
    if (i.format === "pkg") throw bad("install.installer", "only in a dmg or zip; a pkg is installed whole");
    if (i.bundle !== undefined) throw bad("install.installer", "not with install.bundle; only a package installs a bundle");
    if (i.app !== undefined || i.pkg !== undefined) throw bad("install.installer", "instead of app or pkg, never with them");
    if (!innerPath(i.installer.app, ".app")) throw bad("install.installer.app", "the installer app: a relative path ending in .app");
    if (typeof i.installer.kind !== "string" || !Object.hasOwn(INSTALLER_KINDS, i.installer.kind)) throw bad("install.installer.kind", Object.keys(INSTALLER_KINDS).join(" | "));
    const installed = isObj(r.uninstall) && Array.isArray(r.uninstall.remove) ? r.uninstall.remove.find((p) => typeof p === "string" && p.startsWith("/Applications/") && p.endsWith(".app")) : undefined;
    if (!installed) throw bad("uninstall.remove", "with an installer: the app it installs, as /Applications/<App>.app or /Applications/<folder>/<App>.app, so a reader knows what to check");
    const fixed = kindInstalls(i.installer.kind);
    if (fixed !== undefined && installed !== fixed) throw bad("uninstall.remove", `the installer of kind ${i.installer.kind} always installs ${fixed}: name exactly that as the app`);
  } else {
    if (i.format === "pkg" && (i.app !== undefined || i.pkg !== undefined)) throw bad("install", "a pkg is installed whole: no app or pkg");
    if (i.format === "dmg" && i.app === undefined && i.pkg === undefined) throw bad("install", "a dmg needs either app, pkg or installer");
    if (i.app !== undefined && i.pkg !== undefined) throw bad("install", `a ${i.format} takes either app or pkg, not both`);
  }
  if (i.app !== undefined && !innerPath(i.app, ".app")) throw bad("install.app", "a relative path ending in .app");
  if (i.pkg !== undefined && !pkgPattern(i.pkg)) throw bad("install.pkg", "a relative path ending in .pkg, with at most one * per folder or name (four in all) where the version is");
  const bundle = i.bundle;
  if (bundle !== undefined) {
    // A package without an app: the bundle it installs stands in for the app. Only a package installs it.
    if (!bundlePlace(bundle)) throw bad("install.bundle", `one bundle directly in ${BUNDLE_PLACES.map((b) => `${b.folder}*${b.ext}`).join(", ")}`);
    if (i.app !== undefined || !installsPackage(i)) throw bad("install.bundle", "only a package installs a bundle: format pkg, a dmg or zip with pkg, or a zip with only a package");
  }
  if (r.kind !== undefined && !KINDS.includes(r.kind as (typeof KINDS)[number])) throw bad("kind", KINDS.join(" | "));
  const kind = (r.kind ?? (bundle !== undefined ? "bundle" : "app")) as (typeof KINDS)[number];
  if ((kind === "bundle") !== (bundle !== undefined)) throw bad("kind", "bundle exactly when install.bundle is set");
  if (r.component_type !== undefined) {
    if (kind === "app") throw bad("component_type", "only with kind bundle or tool");
    if (!COMPONENT_TYPES.includes(r.component_type as (typeof COMPONENT_TYPES)[number])) throw bad("component_type", COMPONENT_TYPES.join(" | "));
  }
  // The tool's own folder (/usr/local/<folder>), "" for a tool in /usr/local/bin, undefined when not a tool.
  let ownFolder: string | undefined;
  if (kind === "tool") {
    if (i.app !== undefined || i.installer !== undefined) throw bad("install", "a tool comes from a package: no app or installer");
    if (!installsPackage(i)) throw bad("install", "a tool comes from a package: format pkg, a dmg or zip with pkg, or a zip with only a package");
    if (!toolReceipt(i.receipt)) throw bad("install.receipt", "the package receipt ID, or a prefix of at least 8 characters with one * at the end");
    const own = toolBinary(i.binary);
    if (own === null) throw bad("install.binary", `/usr/local/bin/<name>, or a path in the tool's own folder /usr/local/<folder>/... (not ${SHARED_LOCAL_FOLDERS.join(", ")}), at most 10 plain names and 300 characters`);
    ownFolder = own;
    if (i.binary_identifier !== undefined && !str(i.binary_identifier, PKG_ID_RE)) throw bad("install.binary_identifier", "a signing identifier: letters, digits and . _ -");
    if (!isObj(r.uninstall) || !Array.isArray(r.uninstall.pkgutil) || !r.uninstall.pkgutil.includes(i.receipt)) throw bad("uninstall.pkgutil", "must name install.receipt");
  } else {
    for (const f of ["receipt", "binary", "binary_identifier"] as const) if (i[f] !== undefined) throw bad(`install.${f}`, "only with kind tool");
  }
  const vf = i.version_from;
  // Whether install.download is the fixed "latest" URL (required) or the feed gives the URL (refused).
  let fixed: boolean;
  let pattern = false;
  {
    if (vf === "download") throw bad("install.version_from", "download is no longer a way to find the version; use extract");
    if (!isObj(vf)) throw bad("install.version_from", `a mapping with a type: ${VERSION_FROM_TYPES.join(" | ")}`);
    if (vf.type === "github") {
      only(vf, "install.version_from.", RECIPE_FIELDS.version_from.github);
      if (!str(vf.repo, REPO_RE)) throw bad("install.version_from.repo", "owner/name");
      if (!githubAsset(vf.asset)) throw bad("install.version_from.asset", 'the file name, with a "*" where the version goes');
      if (vf.tag_prefix !== undefined && !tagPrefix(vf.tag_prefix)) throw bad("install.version_from.tag_prefix", "the literal text before the version in the tag, such as core@ or macfuse-: letters, digits and . _ @ + -, at most 40, no ..");
      fixed = false;
    } else if (vf.type === "sparkle") {
      only(vf, "install.version_from.", RECIPE_FIELDS.version_from.sparkle);
      if (!httpsUrl(vf.feed)) throw bad("install.version_from.feed", "an https URL");
      fixed = i.download !== undefined;
      if (vf.version !== undefined && vf.version !== "shortVersionString" && vf.version !== "version") throw bad("install.version_from.version", "shortVersionString | version");
      if (vf.item !== undefined && vf.item !== "first") throw bad("install.version_from.item", "first");
      if (vf.enclosure !== undefined && !enclosurePattern(vf.enclosure)) throw bad("install.version_from.enclosure", 'a pattern for the whole download URL: https:// or "*" first, "*" for any text, at most 300 characters, no white space, more than "*" alone');
      if (vf.channel !== undefined && (typeof vf.channel !== "string" || !/^[A-Za-z0-9._-]{1,60}$/.test(vf.channel))) throw bad("install.version_from.channel", "the name of a sparkle:channel: 1 to 60 letters, digits, \".\", \"_\" or \"-\"");
      if (vf.enclosure_attribute !== undefined && !enclosureAttributes(vf.enclosure_attribute)) throw bad("install.version_from.enclosure_attribute", "1 to 4 attributes of the enclosure, each a name such as teamviewer:module (not url, length, type or a sparkle: one) with the text it must have, at most 100 characters");
    } else if (vf.type === "json") {
      only(vf, "install.version_from.", RECIPE_FIELDS.version_from.json);
      if (!httpsUrl(vf.url)) throw bad("install.version_from.url", "an https URL");
      if (!jsonPathText(vf.version) || (vf.download !== undefined && !jsonPathText(vf.download))) throw bad("install.version_from", "version and download are paths such as releases[0].url or items[platform=mac][max:version].url");
      if (vf.download !== undefined && !sameChoice(vf.version, vf.download)) throw bad("install.version_from", "with [max:...] in one path, version and download must be the same text up to and including it, so both come from one element");
      fixed = vf.download === undefined;
    } else if (vf.type === "electron") {
      only(vf, "install.version_from.", RECIPE_FIELDS.version_from.electron);
      if (i.format === "tar") throw bad("install.version_from", "electron names a dmg, pkg or zip, never a tar");
      if (!electronFeed(vf.feed)) throw bad("install.version_from.feed", "the https URL of the app's update file, ending in .yml, without a query or fragment");
      if (vf.asset !== undefined && (!githubAsset(vf.asset) || !(vf.asset as string).toLowerCase().endsWith(`.${i.format}`))) throw bad("install.version_from.asset", 'the file name in the update file\'s files list, with a "*" where the version goes, of the recipe\'s format');
      fixed = false;
    } else if (vf.type === "redirect" || vf.type === "extract") {
      // No fields: how a version is read from a file name, or by CI, is fixed code and never up to a recipe.
      only(vf, "install.version_from.", RECIPE_FIELDS.version_from.redirect);
      fixed = true;
    } else if (vf.type === "page") {
      // Only where to look. How a link is found on the page is fixed code (findLink), never up to a recipe.
      only(vf, "install.version_from.", RECIPE_FIELDS.version_from.page);
      if (!httpsUrl(vf.url)) throw bad("install.version_from.url", "an https URL");
      if (vf.version !== undefined && !versionMark(vf.version)) throw bad("install.version_from.version", "the text around the version on the page, with one * where the version is, such as LightBurn-v*");
      if (vf.folder !== undefined && !folderMark(vf.folder)) throw bad("install.version_from.folder", "the name of a release folder on the url's listing, with one * where the version is and a / at the end, such as Blender*/");
      fixed = false;
      pattern = true;
    } else throw bad("install.version_from.type", VERSION_FROM_TYPES.join(" | "));
  }
  if (fixed && !httpsUrl(i.download)) throw bad("install.download", "an https URL that always serves the latest version");
  if (fixed && (i.download as string).includes("*")) throw bad("install.download", "a * makes a link pattern, which only version_from page takes");
  if (pattern && !linkPattern(i.download)) throw bad("install.download", "a link pattern: an https URL with one to eight * in its path, such as https://cdn.example.com/releases/*/App-*.dmg");
  if (!fixed && !pattern && i.download !== undefined) throw bad("install.download", "not with this version_from; the feed gives the URL");
  list(i.blocking, "install.blocking", (x) => str(x, BUNDLE_RE), "bundle IDs");
  if (i.self_updates !== undefined && typeof i.self_updates !== "boolean") throw bad("install.self_updates", "true or false");
  if (i.self_updates_when !== undefined) {
    if (i.self_updates_when !== "running" && i.self_updates_when !== "background") throw bad("install.self_updates_when", "running | background");
    if (i.self_updates !== true) throw bad("install.self_updates_when", "only with self_updates: true");
  }

  if (r.uninstall !== undefined) {
    if (!isObj(r.uninstall)) throw bad("uninstall");
    const u = r.uninstall;
    only(u, "uninstall.", RECIPE_FIELDS.uninstall);
    list(u.quit, "uninstall.quit", (x) => str(x, BUNDLE_RE), "bundle IDs");
    if (ownFolder !== undefined) {
      // A reader removes these as root for a tool: only links into its own folder, from fixed shared places.
      if (u.remove !== undefined && !(Array.isArray(u.remove) && u.remove.length <= 20 && u.remove.every(toolLink))) throw bad("uninstall.remove", `with kind tool: at most 20 symbolic links, each /usr/local/bin/<name> or below ${TOOL_LINK_PLACES.join(", ")}`);
      if (Array.isArray(u.remove) && u.remove.length && ownFolder === "") throw bad("uninstall.remove", "with kind tool: only for a tool with its own folder in /usr/local, where the links point");
      if (Array.isArray(u.remove) && new Set(u.remove).size !== u.remove.length) throw bad("uninstall.remove", "duplicates");
      const receipt = i.receipt;
      if (!(Array.isArray(u.pkgutil) && u.pkgutil.length <= 20 && u.pkgutil.every((x) => str(x, PKG_ID_RE) || x === receipt))) throw bad("uninstall.pkgutil", "with kind tool: at most 20 package IDs, install.receipt among them");
      if (new Set(u.pkgutil).size !== u.pkgutil.length) throw bad("uninstall.pkgutil", "duplicates");
      if (u.vendor_script !== undefined) throw bad("uninstall.vendor_script", "only with install.bundle");
    } else {
      list(u.remove, "uninstall.remove", (x) => removable(x, ["/Applications/", "/Library/"]), "paths under /Applications/ or /Library/, no wildcards");
      list(u.pkgutil, "uninstall.pkgutil", (x) => str(x, PKG_ID_RE), "package IDs, no wildcards");
    }
    list(u.launchd, "uninstall.launchd", (x) => str(x, LAUNCHD_RE), "launchd labels");
    if (bundle !== undefined) {
      // A reader removes these as root for a package without an app: only bundles in BUNDLE_PLACES, and fewer of them.
      if (u.remove !== undefined && !(Array.isArray(u.remove) && u.remove.length <= 20 && u.remove.every(bundlePlace))) throw bad("uninstall.remove", "with install.bundle: at most 20 bundles, each directly in one of the bundle places");
      if (u.pkgutil !== undefined && !(Array.isArray(u.pkgutil) && u.pkgutil.length <= 20)) throw bad("uninstall.pkgutil", "with install.bundle: at most 20 package IDs");
    }
    if (u.vendor_script !== undefined) {
      if (bundle === undefined) throw bad("uninstall.vendor_script", "only with install.bundle: the script is checked in place inside that signed bundle");
      if (!bundleRelativePath(u.vendor_script)) throw bad("uninstall.vendor_script", "a path inside the bundle: Contents/ and at most 20 plain names, at most 300 characters");
    }
    list(u.remove_user_data, "uninstall.remove_user_data", (x) => userDataPath(x) || (kind === "tool" && toolHomeData(x)), `paths under ~/Library/, with one * only as ~/Library/<Application Support|Caches|Logs>/<folder>/<prefix>* (a prefix of 3 or more characters that ends in a digit)${kind === "tool" ? "; for a tool also ~/.config/<name> or ~/.<name>" : ""}`);
  }

  list(r.aliases, "aliases", (x) => str(x, ID_RE), "recipe IDs");
  if (!isObj(r.sources)) throw bad("sources");
  only(r.sources, "sources.", RECIPE_FIELDS.sources);
  if (r.sources.installomator !== undefined && !str(r.sources.installomator, LABEL_RE)) throw bad("sources.installomator", "the matching Installomator label");
  if (r.sources.homebrew !== undefined && !str(r.sources.homebrew, HOMEBREW_RE)) throw bad("sources.homebrew");

  return r as unknown as Recipe;
}
