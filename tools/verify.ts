// Step 2 of the CI pipeline: checks recipes against the real downloads, on a throwaway macOS runner.
//
// For every recipe given:
//   1. resolve the latest version and download URL through version_from (download, github, json, sparkle, electron,
//      redirect, page, extract), the same way a reader on a Mac does; with electron the download must have the SHA-512
//      the update file names;
//   2. download it from the vendor and compute the SHA-256;
//   3. open it (dmg, zip, tar, pkg) and check the app: bundle ID, version, Developer ID signature with the recipe's Team ID,
//      and notarisation by Apple;
//   4. with --install: install it, check what landed on disk, uninstall it with exactly the recipe's paths and check
//      it is gone. Package receipts and launchd jobs the install added must be in the recipe.
// Hard failures (wrong Team ID, wrong bundle ID, not notarised, install fails) fail the run. Things a person must look
// at (new recipe, changed install data, a download domain that does not match the homepage, a Team ID that differs
// from Installomator's label) are flags: the workflow labels the pull request "needs review". A flag a maintainer
// accepted for this app before (accepted/<id>.yaml, tools/accepted.ts) is reported as accepted and is not a flag again.
//
// With --mdm <dir> it also reads what an administrator needs to allow the app through MDM (tools/mdm.ts) and writes
// <dir>/<id>.json per recipe; with --install the launchd jobs the install added are part of that. When the check failed
// on the signature or the notarisation of the version (withholdReason in tools/withheld.ts), it also writes
// <dir>/<id>.withhold.json with that version and the reason, for tools/mdm-refresh.ts to withhold it.
//
// With --icons <dir> it renders the icon of the app with tools/icon.swift and writes <dir>/<id>-512.avif and
// <dir>/<id>-128.avif, only for an app that passed every check, and checks both files like the build does.
// --icons-missing <dir> does the same, but only for the recipes that do not have both icons in icons/ yet (the recipe
// check of a pull request, which adds them to the pull request's branch).
//
// Usage: node tools/verify.ts [--base <git ref>] [--install] [--mdm <dir>] [--icons <dir> | --icons-missing <dir>] [--report report.md] [--json report.json] <recipe id>...
// --install changes the machine (sudo); only use it on a throwaway runner.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { parse } from "yaml";
import { applyAccepted, readAccepted, stopFlag, strictFlag, strictSeen, type AcceptedFlag, type StrictSeen } from "./accepted.ts";
import { readCask, stopMark, type Stop } from "./homebrew.ts";
import { withholdReason } from "./withheld.ts";
import { attachDmg, type Attached } from "./dmg.ts";
import { realFolder, unpackTar } from "./tar.ts";
import { checkIcon } from "./icon-check.ts";
import { addInstalled, inspect, installedItems, type MdmEntry } from "./mdm.ts";
import { checkRecipe, compareVersions, installsPackage, onlyPackage, parseJsonPath, topPackageName, toolBinary, TOOL_LINK_PLACES, comparableVersion, notReaderComparable, readerComparable, fitsPkgPattern, fitsPkgSegment, githubRelease, INSTALLER_KINDS, kindInstalls, notComparable, readerVersion, sameVersion, versionInFileName, type JsonStep, type Recipe } from "./recipe.ts";

const ROOT = resolve(import.meta.dirname, "..");
/**
 * The workflow's read-only token, only for a `page` recipe whose page is the GitHub API (tools/versions.ts sends it to
 * api.github.com and nowhere else): without it the macOS runners share the 60 requests an hour GitHub allows an IP
 * address, and the page answers 403. Read once and removed from the environment at once, so that no installer or other
 * program this check starts inherits it.
 */
const GITHUB_API_TOKEN = process.env.OAR_GITHUB_API_TOKEN || undefined;
delete process.env.OAR_GITHUB_API_TOKEN;
/** The same bound as MAX_HASH_BYTES in versions.ts: some IDEs ship a disk image over 2 GB. */
const MAX_DOWNLOAD = 4 * 1024 * 1024 * 1024;

export interface Result {
  id: string;
  version: string | null;
  url: string | null;
  sha256: string | null;
  /** Bytes downloaded; the SHA-256 is of exactly these. */
  size: number | null;
  /** The version the app itself says (Info.plist, version_key). */
  appVersion: string | null;
  /** When the vendor signed that app, by Apple's timestamp in its signature; null when codesign names none we can read. */
  signedAt: string | null;
  install: "passed" | "failed" | "skipped" | "not run";
  /** With --mdm: the MDM facts of the app, or why there are none. */
  mdm?: MdmEntry;
  /** With --icons: whether both icons were written and passed the icon check. */
  icons?: "written" | "failed";
  failures: string[];
  flags: string[];
  /** What codesign --strict complained about, per copy of the app, in full; the flag only has the first words. */
  strict?: StrictSeen[];
  /** In a pull request: Homebrew's mark that the app stopped. */
  stop?: Stop;
  /** Flags that are not asked again, because a maintainer accepted them for this app (accepted/<id>.yaml). */
  accepted?: AcceptedFlag[];
  notes: string[];
  /** Whether the versions were checked for being comparable (versionsComparable), which happens once. */
  versionsChecked?: boolean;
  /** With the install test: what the install really added, so a draft can take it into its uninstall data. */
  found?: InstallFound;
}

/** What one install added to the Mac: new package receipts, new launchd jobs (by label) and where the app landed. */
export interface InstallFound {
  pkgutil: string[];
  launchd: string[];
  /** New .app bundles in /Applications (or one folder down) with the recipe's bundle ID. */
  apps: string[];
}

const run = (cmd: string, args: string[], o: { input?: string; sudo?: boolean; ok?: boolean } = {}): string => {
  const [c, a] = o.sudo ? ["/usr/bin/sudo", ["-n", cmd, ...args]] : [cmd, args];
  try {
    return execFileSync(c, a, { encoding: "utf8", input: o.input, stdio: ["pipe", "pipe", "pipe"], timeout: 15 * 60_000, maxBuffer: 64 * 1024 * 1024 });
  } catch (e) {
    if (o.ok) return `${(e as { stdout?: string }).stdout ?? ""}${(e as { stderr?: string }).stderr ?? ""}`;
    throw new Error(`${basename(cmd)} ${a.join(" ")}: ${((e as { stderr?: string }).stderr ?? (e as Error).message).trim().split("\n").slice(-3).join(" ")}`);
  }
};

/**
 * codesign and spctl write their details to stderr, also on success. Dates they print are in UTC. With --strict codesign
 * names every file it complains about, over 1 MB for a large app (Epic Games Launcher), which is more than Node reads
 * by default: the rest was cut off, and half a line reads as a complaint nobody knows.
 */
export const bothAs = (cmd: string, args: string[], o: { sudo?: boolean } = {}) => {
  const [c, a] = o.sudo ? ["/usr/bin/sudo", ["-n", cmd, ...args]] : [cmd, args];
  try {
    return execFileSync("/bin/sh", ["-c", '"$0" "$@" 2>&1', c, ...a], { encoding: "utf8", timeout: 5 * 60_000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, TZ: "UTC" } });
  } catch (e) {
    return outputOfFailed(cmd, e);
  }
};
const both = (cmd: string, args: string[]) => bothAs(cmd, args);

/**
 * What a tool said that ended with an error. A tool that ran to its end and complained said everything. One that was
 * stopped (after 5 minutes, or for too much output) or crashed did not: that gets a line of its own, which `stopped`
 * finds. Such a check fails: nothing it did not get to say may pass, also when it had said nothing yet.
 */
export function outputOfFailed(cmd: string, e: unknown): string {
  const { stdout, status, signal, code } = e as { stdout?: string; status?: number | null; signal?: string | null; code?: string };
  const said = String(stdout ?? "");
  // `code` is set when Node stopped it; the shell reports a tool that a signal ended as 128 plus the signal.
  if (code === undefined && typeof status === "number" && status <= 128) return said;
  const why = code === "ETIMEDOUT" ? "it took longer than 5 minutes" : (code ?? signal ?? `status ${status}`);
  return `${said}${said === "" || said.endsWith("\n") ? "" : "\n"}output incomplete: ${basename(cmd)} was stopped (${why})\n`;
}

/** The first of these outputs that is incomplete, as "codesign was stopped (…)", or null when all are whole. */
export const stopped = (...outputs: string[]): string | null => /^output incomplete: (.+)$/m.exec(outputs.join("\n"))?.[1] ?? null;

/** The failure for a signature check that was stopped. Not worded as a bad signature: withholdReason must not take it for one. */
export const unfinished = (where: string, why: string): string => `${where}: the check of the signature and notarisation did not finish: ${why}; run the check again`;

/** Suffixes under which unrelated owners each get their own name: on these the site is one label longer. */
const SHARED_SUFFIXES = new Set([
  "github.io", "gitlab.io", "codeberg.page", "pages.dev", "workers.dev", "netlify.app", "vercel.app", "web.app",
  "firebaseapp.com", "appspot.com", "herokuapp.com", "azurewebsites.net", "blob.core.windows.net", "s3.amazonaws.com",
  "cloudfront.net", "sourceforge.io", "readthedocs.io", "itch.io", "notion.site", "framer.website",
  "co.uk", "org.uk", "ac.uk", "com.au", "net.au", "org.au", "co.nz", "co.jp", "ne.jp", "co.kr", "com.br", "com.cn", "com.tw",
]);

/** "a.b.example.com" -> "example.com", "user.github.io" -> "user.github.io"; to compare a download host with the
 * homepage. Hosts under a shared suffix keep the owner's own label, so two projects on github.io are not one site. */
export function siteOf(host: string): string {
  const labels = host.toLowerCase().replace(/\.$/, "").split(".");
  for (const n of [3, 2]) {
    if (labels.length > n && SHARED_SUFFIXES.has(labels.slice(-n).join("."))) return labels.slice(-(n + 1)).join(".");
  }
  return labels.slice(-2).join(".");
}

/** The highest version a `[max:key]` compares: numbers joined by ".", as text or as one whole number in the JSON. */
const MAX_KEY_RE = /^\d{1,12}(\.\d{1,12}){0,11}$/;

/** Whether a field of a list element is the value `[key=value]` names: that text, that whole number, or that true or false. */
function isJsonValue(v: unknown, value: string): boolean {
  if (typeof v === "string" || typeof v === "boolean") return String(v) === value;
  return typeof v === "number" && Number.isInteger(v) && /^(0|[1-9]\d{0,14})$/.test(value) && v === Number(value);
}

/**
 * The one element of `list` that a path step chooses. `[key=value]` keeps the elements whose own field is that value;
 * `[max:key]` then takes the one with the highest version. Throws, never guesses, when that is not exactly one element:
 * none or several left without a max, a version that is no plain number in any element left, or two that share the
 * highest.
 */
function chooseElement(list: unknown, step: JsonStep): unknown {
  const said = `${step.name}${step.where.map((w) => `[${w.key}=${w.value}]`).join("")}`;
  if (!Array.isArray(list)) throw new Error(`version feed: ${step.name} is not a list`);
  const own = (e: unknown, key: string): unknown => (e !== null && typeof e === "object" && !Array.isArray(e) && Object.hasOwn(e, key) ? (e as Record<string, unknown>)[key] : undefined);
  const left = list.filter((e) => step.where.every((w) => isJsonValue(own(e, w.key), w.value)));
  if (left.length === 0) throw new Error(`version feed: no element fits ${said}`);
  if (step.max === undefined) {
    if (left.length > 1) throw new Error(`version feed: ${left.length} elements fit ${said}, not exactly one`);
    return left[0];
  }
  const versions = left.map((e) => {
    const v = own(e, step.max!);
    const text = typeof v === "number" ? String(v) : v;
    if (typeof text !== "string" || !MAX_KEY_RE.test(text) || (typeof v === "number" && !Number.isInteger(v))) throw new Error(`version feed: an element of ${said} has no plain version number in ${step.max}, so none is the highest`);
    return text;
  });
  const best = versions.reduce((a, b) => (compareVersions(b, a) > 0 ? b : a));
  const at = versions.flatMap((v, n) => (compareVersions(v, best) === 0 ? [n] : []));
  if (at.length > 1) throw new Error(`version feed: ${at.length} elements of ${said} share the highest ${step.max}, ${best}`);
  return left[at[0]!];
}

/**
 * Value at a path like "releases[0].updateTo.url" or "items[platform=mac][max:version].url" (parseJsonPath). undefined
 * when a field or index is not there; a choice from a list that does not give exactly one element throws.
 */
export function jsonPath(doc: unknown, path: string): unknown {
  let cur: unknown = doc;
  for (const step of parseJsonPath(path) ?? [null]) {
    if (step === null || cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[step.name];
    if (step.index !== undefined) cur = Array.isArray(cur) ? cur[step.index] : undefined;
    else if (step.where.length || step.max !== undefined) cur = chooseElement(cur, step);
  }
  return cur;
}

/**
 * Where a URL ends up, for version_from redirect: a HEAD as the app does on a Mac, or for a server that refuses HEAD a
 * GET whose body is never read.
 */
async function finalUrl(url: string): Promise<string> {
  const ask = (method: string) => fetch(url, { method, headers: { "User-Agent": "oar-catalog-verify" }, signal: AbortSignal.timeout(30_000) });
  let res = await ask("HEAD");
  if (!res.ok) {
    res = await ask("GET");
    await res.body?.cancel();
  }
  if (!res.ok) throw new Error(`redirect: HTTP ${res.status}`);
  if (!res.url.startsWith("https://")) throw new Error("redirect: ends at a non-https URL");
  return res.url;
}

/** The latest version (when the source says it) and download URL, from version_from. */
export async function resolveDownload(r: Recipe, link?: string): Promise<{ url: string; version: string | null; sha512?: string }> {
  const vf = r.install.version_from;
  // The link is on the vendor's page; tools/versions.ts passes the one it already found, so both look at one file.
  if (vf.type === "page") return { url: link ?? (await (await import("./versions.ts")).currentLink(r, { githubToken: GITHUB_API_TOKEN })), version: null };
  // The version comes from versions.json, which tools/versions.ts makes from this very check: nothing to compare with.
  if (vf.type === "extract") return { url: r.install.download!, version: null };
  if (vf.type === "redirect") {
    const end = await finalUrl(r.install.download!);
    const version = versionInFileName(end);
    if (!version) throw new Error(`redirect: no version in the file name of ${end}`);
    return { url: r.install.download!, version };
  }
  if (vf.type === "github") {
    // As the app does on a Mac: the redirect of releases/latest, never GitHub's API (60 requests per hour without a login).
    const res = await fetch(`https://github.com/${vf.repo}/releases/latest`, { method: "HEAD", redirect: "manual", headers: { "User-Agent": "oar-catalog-verify" }, signal: AbortSignal.timeout(30_000) });
    const location = res.headers.get("location");
    if (res.status < 300 || res.status > 399 || !location) throw new Error(`GitHub releases of ${vf.repo}: HTTP ${res.status}`);
    return githubRelease(location, vf.repo, vf.asset, vf.tag_prefix);
  }
  if (vf.type === "electron") {
    const res = await fetch(vf.feed, { headers: { "User-Agent": "oar-catalog-verify" }, signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`update file: HTTP ${res.status}`);
    return parseElectron(await res.text(), vf.feed, r.install.format, vf.asset);
  }
  if (vf.type === "json") {
    const res = await fetch(vf.url);
    if (!res.ok) throw new Error(`version feed: HTTP ${res.status}`);
    return readJsonFeed(r, await res.json());
  }
  const res = await fetch(vf.feed);
  if (!res.ok) throw new Error(`appcast: HTTP ${res.status}`);
  const xml = await res.text();
  try {
    // A relative link is completed from the recipe's own feed URL, never from where a redirect led.
    return readAppcast(r, xml, res.redirected ? null : vf.feed);
  } catch (e) {
    // The warning is all that is kept of a run, so it says what came back: without that a feed that only now and then
    // answers with something else (a challenge page, an empty body, an old copy) cannot be told apart afterwards.
    throw new Error(`${(e as Error).message} (${answerSummary(res.status, res.headers.get("content-type"), res.redirected ? res.url : null, xml)})`);
  }
}

/**
 * What an answer was, in one short line for a warning: status, Content-Type, size, where a redirect ended and how the
 * body starts. The start is squashed to printable characters without quotes or backticks, as it lands in an issue.
 */
export function answerSummary(status: number, contentType: string | null, redirectedTo: string | null, body: string): string {
  const start = body.slice(0, 400).replace(/\s+/g, " ").replace(/[^\x20-\x7e]|["'`]/g, "").trim().slice(0, 80);
  return [
    `HTTP ${status}`,
    contentType ?? "no Content-Type",
    `${Buffer.byteLength(body)} bytes`,
    ...(redirectedTo ? [`redirected to ${redirectedTo.slice(0, 100)}`] : []),
    start ? `starts with: ${start}` : "empty body",
  ].join(", ");
}

/**
 * Download and version from a vendor's JSON, as version_from asks for them. Without a download path the feed only gives
 * the version, so one without it is of no use at all. The same goes when either path chooses from a list: a link without
 * a version would then hide that the choice took the wrong element.
 */
export function readJsonFeed(r: Pick<Recipe, "install">, doc: unknown): { url: string; version: string | null } {
  const vf = r.install.version_from as { version: string; download?: string };
  const found = jsonPath(doc, vf.version);
  const version = typeof found === "string" && found !== "" ? found : null;
  const chooses = [vf.version, vf.download].some((p) => p !== undefined && parseJsonPath(p)?.some((s) => s.where.length > 0 || s.max !== undefined));
  if (version === null && (vf.download === undefined || chooses)) throw new Error(`version feed: no version at ${vf.version}`);
  if (vf.download === undefined) return { url: r.install.download!, version };
  const url = jsonPath(doc, vf.download);
  if (typeof url !== "string" || !url.startsWith("https://")) throw new Error(`version feed: no https URL at ${vf.download}`);
  return { url, version };
}

/**
 * The recipes with item: first whose first item may be in a sparkle:channel, with the one channel each may take.
 * item: first takes the first item whatever its channel, so without this a vendor's beta would go to everyone, as
 * DuckDuckGo's internal-channel did. A recipe is listed only when that channel holds the vendor's normal releases.
 */
const FIRST_ITEM_CHANNELS: ReadonlyMap<string, string> = new Map([
  ["commander", "release"],
  ["retcon", "release"],
  // Listed as it was found: the feed does not say whether "express" is meant for everyone.
  ["white-rabbit", "express"],
]);

/** Download and version from the text of an appcast, as version_from asks for them. */
function readAppcast(r: Recipe, xml: string, feed: string | null): { url: string; version: string | null } {
  const vf = r.install.version_from as { version?: "shortVersionString" | "version"; item?: "first"; enclosure?: string; enclosure_attribute?: Record<string, string> };
  // Like Sparkle itself: the item with the highest build, unless the recipe asks for the first (see appcastItem); with
  // enclosure and enclosure_attribute only among the items whose enclosure matches them.
  const pick = vf.item ?? "highest_build";
  const only: AppcastFilter = { enclosure: vf.enclosure, attributes: vf.enclosure_attribute };
  if (pick === "first") {
    const item = appcastItem(xml, pick, only, feed);
    const channel = item === null ? null : appcastChannel(item);
    if (channel !== null && FIRST_ITEM_CHANNELS.get(r.id) !== channel) throw new Error(`appcast: the first item is in the channel ${channel}, which Sparkle offers only to those who chose it (leave item: first out, or add the recipe to FIRST_ITEM_CHANNELS when the vendor means that channel for everyone)`);
  }
  // With a fixed download the appcast only gives the version; then an appcast without one is of no use at all.
  if (r.install.download !== undefined) {
    const read = vf.version ?? "shortVersionString";
    const version = appcastVersion(xml, read, pick, only, feed);
    if (!version) throw new Error(`appcast: no sparkle:${read} in the ${pick === "first" ? "first" : "highest-build"} item`);
    return { url: r.install.download, version };
  }
  // Without a fixed download the first item gives the download, and with version: version also its sparkle:version,
  // which the recipe asked for by name: an item without one is of no use then.
  if (vf.version === "version") {
    const found = parseAppcast(xml, "version", pick, only, feed);
    if (!found.version) throw new Error(`appcast: no sparkle:version in the ${pick === "first" ? "first" : "highest-build"} item`);
    return found;
  }
  return parseAppcast(xml, "shortVersionString", pick, only, feed);
}

/** A version as the Mac accepts one from a feed ; the same set as versions.json. */
const FEED_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+() -]{0,59}$/;
/** A file name an update file may name; the same on the Mac (Feeds.electronNameShape). */
const ELECTRON_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._+ -]*$/;

/**
 * Version, download and SHA-512 from an electron-builder update file (latest-mac.yml), read line by line, not as YAML.
 * Lines end at "\r\n", "\r" or "\n", and a leading byte order mark is dropped. A top-level line (no indentation) that
 * starts with `version:`, `path:` or `sha512:` gives that value; each may be there once. The lines indented under a
 * top-level `files:` are its entries: a line `- url: <name>` starts one, and a `sha512:` line after it gives that entry's
 * hash (once per entry). A value is the rest of its line, trimmed, and in single or double quotes only when it starts and
 * ends with the same one, holding no other. Without `asset` the download is the top-level `path` with the top-level
 * `sha512`; with it, the one entry whose url is `asset` with the version in its "*", with that entry's `sha512`. Then
 * everything is checked strictly: a version from the fixed set, a bare file name with the recipe's format as its
 * extension, and a SHA-512 of 64 bytes in base64. The download is that file name in the update file's own folder, so the
 * feed can never point at another server. A reader on the Mac must apply the same rules.
 */
export function parseElectron(text: string, feed: string, format: string, asset?: string): { url: string; version: string; sha512: string } {
  const unquote = (key: string, raw: string): string => {
    let value = raw.trim();
    const q = value[0];
    if (q === "'" || q === '"') {
      if (value.length < 2 || !value.endsWith(q)) throw new Error(`update file: ${key} is not quoted properly`);
      value = value.slice(1, -1);
      if (value.includes(q)) throw new Error(`update file: ${key} is not quoted properly`);
    }
    return value;
  };
  if (text.startsWith("\uFEFF")) text = text.slice(1);
  const top = new Map<string, string>();
  const entries: { url: string; sha512?: string }[] = [];
  let inFiles = false;
  let sawFiles = false;
  for (const line of text.split(/\r\n|\r|\n/)) {
    if (line[0] === " " || line[0] === "\t") {
      if (!inFiles) continue;
      const item = line.replace(/^[ \t]+/, "");
      if (item.startsWith("- ") || item === "-") {
        const rest = item.slice(1).replace(/^[ \t]+/, "");
        entries.push({ url: rest.startsWith("url:") ? unquote("files url", rest.slice(4)) : "" });
      } else if (item.startsWith("sha512:") && entries.length) {
        const last = entries[entries.length - 1]!;
        if (last.sha512 !== undefined) throw new Error("update file: sha512 twice in one entry of files");
        last.sha512 = unquote("files sha512", item.slice(7));
      }
      continue;
    }
    inFiles = false;
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const key = line.slice(0, colon);
    if (key === "files") {
      if (sawFiles) throw new Error("update file: files twice");
      sawFiles = inFiles = true;
      continue;
    }
    if (key !== "version" && key !== "path" && key !== "sha512") continue;
    if (top.has(key)) throw new Error(`update file: ${key} twice`);
    top.set(key, unquote(key, line.slice(colon + 1)));
  }
  const version = top.get("version");
  if (version === undefined || !FEED_VERSION_RE.test(version)) throw new Error("update file: no valid version");
  let name: string | undefined;
  let sha512: string | undefined;
  if (asset !== undefined) {
    const wanted = asset.replace("*", version);
    const found = entries.filter((e) => e.url === wanted);
    // electron-builder sometimes lists one file several times; that is one entry as long as every copy has the same hash.
    if (found.length === 0 || found.some((e) => e.sha512 !== found[0]!.sha512)) throw new Error(`update file: no single entry ${wanted} in files`);
    name = found[0]!.url;
    sha512 = found[0]!.sha512;
  } else {
    name = top.get("path");
    sha512 = top.get("sha512");
  }
  if (name === undefined || name.length > 200 || !ELECTRON_NAME_RE.test(name) || name.includes("..")) throw new Error("update file: no valid file name");
  const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "";
  if (ext !== format) throw new Error(`update file: ${name} is not a ${format}`);
  if (sha512 === undefined || !/^[A-Za-z0-9+/]{86}==$/.test(sha512) || Buffer.from(sha512, "base64").length !== 64) throw new Error("update file: no valid sha512");
  const u = new URL(feed);
  const folder = u.pathname.slice(0, u.pathname.lastIndexOf("/") + 1);
  const url = `https://${u.host}${folder}${encodeURIComponent(name).replace(/%2B/g, "+")}`;
  if (new URL(url).host !== u.host) throw new Error("update file: no download link");
  return { url, version, sha512 };
}

/** One item of a Sparkle appcast as Sparkle reads it: the attributes of its enclosure and its first-level elements. */
export type AppcastItem = {
  /** The attributes of the item's first enclosure, entities decoded; null without one. */
  enclosure: Map<string, string> | null;
  /** The download link of that enclosure, a relative one completed (see appcastLink): undefined without a url attribute, null when the link is refused. */
  url: string | null | undefined;
  /** The text of each first-level element by name, the first of each name: all text inside it (also inside elements within it), entities decoded, CDATA as it stands, trimmed. */
  elements: Map<string, string>;
};

/** The namespace URI Sparkle reads its own elements and attributes by. */
const SPARKLE_NS = "http://www.andymatuschak.org/xml-namespaces/sparkle";

/**
 * The items of a Sparkle appcast, read as Sparkle reads them (SUAppcast.m, SUAppcastItem.m): only the first-level
 * children of an <item> count, so the enclosures inside <sparkle:deltas> and an attribute on any other element (such
 * as <sparkle:criticalUpdate sparkle:version="...">) never do. Tags may carry attributes and white space, closing tags
 * too (</item >), and a ">" inside a quoted attribute value does not end the tag. XML comments are no part of the
 * appcast; a CDATA section is text. Sparkle's namespace may be bound to another prefix, read as sparkle:. A feed that
 * is not well-formed XML is refused, as Sparkle's own parser refuses it: a closing tag that does not close the element
 * opened last, a "<" that starts no valid tag, an element that is never closed.
 */
export function appcastItems(xml: string, feed: string | null = null): AppcastItem[] {
  // xml:base would change what a relative link means; no known appcast has it, so a relative link is refused then.
  const base = /\sxml:base\s*=/.test(xml) ? null : feed;
  // Sparkle reads a name in its namespace by that namespace, whatever the prefix (Fetch's appcast says ns0:), and any
  // other name as written, so sparkle: always counts, also when a feed binds it to another URI (Cakebrew, NeoFinder
  // and Pacifist write https://www.andymatuschak.org/...). Another prefix bound to Sparkle's namespace is read as
  // sparkle:; two such prefixes refuse the feed.
  const prefixes = new Set<string>();
  for (const m of xml.matchAll(/\sxmlns:([A-Za-z_][\w.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    if (m[1] !== "sparkle" && xmlText(m[2] ?? m[3]!) === SPARKLE_NS) prefixes.add(m[1]!);
  }
  if (prefixes.size > 1) throw new Error(`appcast: Sparkle's namespace is bound to more than one other prefix (${[...prefixes].join(", ")})`);
  const alias = [...prefixes][0];
  const named = (n: string): string => (alias !== undefined && n.startsWith(`${alias}:`) ? `sparkle:${n.slice(alias.length + 1)}` : n);
  const token = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<[?!][^>]*>|<(\/?)([A-Za-z_][\w.:-]*)((?:\s+[A-Za-z_][\w.:-]*\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)|</g;
  const items: AppcastItem[] = [];
  // Every open element by name, so a closing tag must close the element opened last, as in any XML parser: a feed
  // that is not well-formed (<p hidden>, a lone <br>, </p> without its <p>) is refused, never read around.
  const open: string[] = [];
  let item: AppcastItem | null = null;
  let itemDepth = 0; // the length of `open` with the item itself on it
  let child: { name: string; text: string } | null = null;
  for (const m of xml.matchAll(token)) {
    const [whole, cdata, close, rawName, attrs, selfClose, text] = m;
    const name = rawName === undefined ? undefined : named(rawName);
    if (whole.startsWith("<!--") || whole.startsWith("<?") || (whole.startsWith("<!") && cdata === undefined)) continue;
    if (whole === "<") throw new Error("appcast: not well-formed XML (a \"<\" that starts no valid tag)");
    if (cdata !== undefined || text !== undefined) {
      // An element's text is all the text inside it, also inside elements within it, as Sparkle's stringValue.
      if (child !== null) child.text += cdata ?? xmlText(text!);
      continue;
    }
    if (close) {
      if (open.length === 0 || open[open.length - 1] !== name) throw new Error(`appcast: not well-formed XML (</${name}> closes ${open.length === 0 ? "nothing" : `<${open[open.length - 1]}>`})`);
      open.pop();
      if (item !== null && open.length === itemDepth && child !== null) {
        if (!item.elements.has(child.name)) item.elements.set(child.name, child.text.trim());
        child = null;
      }
      if (item !== null && open.length === itemDepth - 1) (items.push(done(item)), (item = null));
      continue;
    }
    if (item === null) {
      if (name === "item") {
        item = { enclosure: null, url: undefined, elements: new Map() };
        if (selfClose) (items.push(done(item)), (item = null));
        else (open.push(name), (itemDepth = open.length));
      } else if (!selfClose) open.push(name!);
      continue;
    }
    if (open.length === itemDepth) {
      if (name === "enclosure" && item.enclosure === null) item.enclosure = tagAttributes(attrs!, named);
      if (selfClose) {
        if (!item.elements.has(name!)) item.elements.set(name!, "");
        continue;
      }
      child = { name: name!, text: "" };
    }
    if (!selfClose) open.push(name!);
  }
  if (open.length > 0) throw new Error(`appcast: not well-formed XML (<${open[open.length - 1]}> is never closed)`);
  return items;

  function done(it: AppcastItem): AppcastItem {
    const raw = it.enclosure?.get("url");
    it.url = raw === undefined ? undefined : appcastLink(raw, base);
    return it;
  }
}

/**
 * The download link of an enclosure as a reader takes it: a full https link as it stands, and a relative one
 * (/path/App.zip or folder/App.zip) completed from the recipe's feed URL, as a browser would, but only within strict
 * bounds; null when it is refused. Refused: a relative link without a feed to complete it from (the feed was
 * redirected, or declares xml:base), an empty link or one with only a query, //host/path, any other scheme (http:,
 * file:, javascript:), a character a full link may not hold (a backslash, a space), "." or ".." as a path segment (also written %2e), %2f or %5c, and a fragment. The
 * completed link must have the shape of APPCAST_URL_SHAPE and the same host and port as the feed. So a relative link
 * can only point within the feed's own server, which a full link cannot be held to.
 */
export function appcastLink(raw: string, feed: string | null): string | null {
  if (raw.startsWith("https://")) return raw;
  if (feed === null || raw === "" || raw.startsWith("?") || raw.startsWith("//") || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(raw)) return null;
  // Only the characters a full link may hold too, so completing it never encodes anything.
  if (!/^[A-Za-z0-9._~!$&'()*+,;=:@%/?-]+$/.test(raw) || /%2f|%5c/i.test(raw)) return null;
  const path = raw.split("?")[0]!;
  if (path.split("/").some((seg) => /^(?:\.|%2e){1,2}$/i.test(seg))) return null;
  let url: URL, base: URL;
  try {
    base = new URL(feed);
    url = new URL(raw, base);
  } catch {
    return null;
  }
  if (base.protocol !== "https:" || url.protocol !== "https:" || url.host !== base.host || url.port !== base.port) return null;
  return httpsUrl(url.href) ? url.href : null;
}

/** The attributes of one tag, by name as written, values with their entities decoded. */
function tagAttributes(attrs: string, named: (n: string) => string = (n) => n): Map<string, string> {
  const map = new Map<string, string>();
  for (const a of attrs.matchAll(/([A-Za-z_][\w.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) if (!map.has(named(a[1]!))) map.set(named(a[1]!), xmlText(a[2] ?? a[3]!));
  return map;
}

/**
 * The channel of an item as Sparkle takes it (SUAppcastItem.m): none without <sparkle:channel>, and none either when
 * that element is empty or its name holds anything but [a-zA-Z0-9._-], which Sparkle ignores with a warning; such an
 * item is offered to everyone, like an item without a channel.
 */
function appcastChannel(item: AppcastItem): string | null {
  const channel = item.elements.get("sparkle:channel");
  if (channel === undefined || channel === "" || !/^[A-Za-z0-9._-]+$/.test(channel)) return null;
  return channel;
}

/** A version of an item as Sparkle reads it: the attribute on its enclosure, else the element; null without either. */
function appcastField(item: AppcastItem, read: "shortVersionString" | "version"): string | null {
  const attr = item.enclosure?.get(`sparkle:${read}`);
  if (attr !== undefined) return attr;
  return item.elements.get(`sparkle:${read}`) ?? null;
}

/**
 * One item of a Sparkle appcast: with "highest_build" (what a recipe gets unless it says item: first) the
 * one with the highest sparkle:version among the items without a channel, as Sparkle itself picks: Apple
 * has a macOS app raise its build (CFBundleVersion) with every release, and a beta channel is never offered.
 * sparkle:version must be numbers joined by "." in every such item, compared number by number; anything else refuses
 * the appcast, and such a recipe says item: first. So does a tie: then no item has the highest build. An item without
 * an enclosure URL (release notes only) is no update and does not count. The filter (a recipe's
 * install.version_from.enclosure and enclosure_attribute) keeps only the items whose enclosure URL matches the pattern
 * and whose enclosure has every attribute with that value, for an appcast that lists several apps (TeamViewer lists
 * TeamViewer and TeamViewer Host with one build, marked teamviewer:module="full" and "host"); none left refuses it too.
 * How an item is read is in appcastItems. A reader on the Mac picks the same item.
 */
export function appcastItem(xml: string, pick: "first" | "highest_build" = "first", filter: AppcastFilter = {}, feed: string | null = null): AppcastItem | null {
  let items = appcastItems(xml, feed);
  const { enclosure, attributes } = filter;
  if (enclosure !== undefined || attributes !== undefined) {
    const re = enclosure === undefined ? null : enclosureMatcher(enclosure);
    items = items.filter((item) => (re === null || re.test(item.url ?? "")) && Object.entries(attributes ?? {}).every(([k, v]) => item.enclosure?.get(k) === v));
    if (items.length === 0) throw new Error(`appcast: no item with an enclosure that matches ${[enclosure, ...Object.entries(attributes ?? {}).map(([k, v]) => `${k}="${v}"`)].filter(Boolean).join(" and ")}`);
  }
  if (pick === "first") return items[0] ?? null;
  // An item with a link counts, also one whose link is refused: that refuses the appcast only when it is the one picked.
  items = items.filter((item) => item.url !== undefined);
  let best: { item: AppcastItem; parts: number[] } | null = null;
  let tie = false;
  for (const item of items) {
    if (appcastChannel(item) !== null) continue;
    const raw = appcastField(item, "version");
    const v = raw === null ? null : raw.trim();
    if (v === null || !/^\d{1,12}(\.\d{1,12}){0,11}$/.test(v)) throw new Error("appcast: an item without a numeric sparkle:version, so no item has the highest build (the recipe may say item: first)");
    const parts = v.split(".").map(Number);
    const c = best === null ? 1 : compareParts(parts, best.parts);
    if (c > 0) {
      best = { item, parts };
      tie = false;
    } else if (c === 0) tie = true;
  }
  if (best === null) throw new Error("appcast: no item outside a channel");
  if (tie) throw new Error("appcast: two items share the highest sparkle:version (an appcast with several apps needs enclosure)");
  return best.item;
}

/** Which items of an appcast count: those whose enclosure URL matches `enclosure` and that have every attribute. */
export type AppcastFilter = { enclosure?: string; attributes?: Record<string, string> };

/** A recipe's enclosure pattern as a matcher for a whole URL: "*" stands for any text, everything else for itself. */
export function enclosureMatcher(pattern: string): RegExp {
  const literal = pattern.split("*").map((part) => part.replace(/[.+?^$|{}()[\]\\]/g, "\\$&"));
  return new RegExp("^" + literal.join(".*") + "$");
}

function compareParts(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * Download URL and version of one item in a Sparkle appcast (the first, or the one with the highest build: see appcastItem). Values are
 * read as XML says them: an attribute in double or single quotes with its entities decoded, an element's text trimmed
 * or a CDATA section as it stands. Only then are they checked, as strictly as on the Mac: an https URL of at most 2000
 * characters in APPCAST_URL_SHAPE, and a version from the fixed character set. A reader on the Mac must read an
 * appcast by the same rules.
 */
export function parseAppcast(xml: string, read: "shortVersionString" | "version" = "shortVersionString", pick: "first" | "highest_build" = "first", filter: AppcastFilter = {}, feed: string | null = null): { url: string; version: string | null } {
  const url = appcastItem(xml, pick, filter, feed)?.url;
  if (!url || !httpsUrl(url)) throw new Error(`appcast: no https enclosure in the ${pick === "first" ? "first" : "highest-build"} item`);
  return { url, version: appcastVersion(xml, read, pick, filter, feed) };
}

/**
 * The version of one item of a Sparkle appcast (the first, or the one with the highest build: see appcastItem), from the attribute or
 * element `read` names, read as XML says it and checked like every version; null when the item names none. A reader
 * on the Mac reads it the same way.
 */
export function appcastVersion(xml: string, read: "shortVersionString" | "version", pick: "first" | "highest_build" = "first", filter: AppcastFilter = {}, feed: string | null = null): string | null {
  const item = appcastItem(xml, pick, filter, feed);
  const version = item === null ? null : appcastField(item, read);
  return version !== null && FEED_VERSION_RE.test(version) ? version : null;
}

/**
 * The shape an appcast's download URL must have after decoding, the same shape a reader on the Mac accepts: https,
 * a plain host name, no user, port or fragment, and only the ASCII characters RFC 3986 allows in a path and query.
 * Within it Node and Foundation read a URL alike; outside it one would re-encode or refuse what the other takes.
 */
const APPCAST_URL_SHAPE = /^https:\/\/[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*(\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]*)?(\?[A-Za-z0-9._~!$&'()*+,;=:@%/?-]*)?$/;

function httpsUrl(s: string): boolean {
  if (s.length > 2000 || !APPCAST_URL_SHAPE.test(s) || /%(?![0-9A-Fa-f]{2})/.test(s)) return false;
  try {
    return new URL(s).hostname !== "";
  } catch {
    return false;
  }
}

/**
 * Text with the entities XML defines decoded in one pass ("&amp;lt;" is "&lt;", never "<"). A bare "&", an entity XML
 * does not define, or a numeric reference to NUL, a surrogate or past Unicode stays as it stands.
 */
export function xmlText(s: string): string {
  const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
  return s.replace(/&(amp|lt|gt|quot|apos|#[0-9]{1,7}|#x[0-9A-Fa-f]{1,6});/g, (whole, name: string) => {
    if (name in named) return named[name];
    const code = name.startsWith("#x") ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return whole;
    return String.fromCodePoint(code);
  });
}

export async function download(url: string, to: string): Promise<{ sha256: string; sha512: string; size: number; finalUrl: string }> {
  const res = await fetch(url, { headers: { "User-Agent": "oar-catalog-verify" } });
  if (!res.ok || !res.body) throw new Error(`download: HTTP ${res.status}`);
  if (!res.url.startsWith("https://")) throw new Error(`download redirected to a non-https URL`);
  const hash = createHash("sha256");
  const hash512 = createHash("sha512");
  let size = 0;
  const counted = Readable.fromWeb(res.body as import("node:stream/web").ReadableStream).map((chunk: Buffer) => {
    size += chunk.length;
    if (size > MAX_DOWNLOAD) throw new Error("download larger than 4 GB");
    hash.update(chunk);
    hash512.update(chunk);
    return chunk;
  });
  await pipeline(counted, createWriteStream(to));
  return { sha256: hash.digest("hex"), sha512: hash512.digest("base64"), size, finalUrl: res.url };
}

interface Signed {
  team: string | null;
  authority: string | null;
  valid: boolean;
  notarized: boolean;
  /** What spctl said, for the report when notarisation is not accepted. */
  gatekeeper: string;
  /** Set when a tool was stopped before it had said everything: then nothing else here counts. */
  stopped: string | null;
  detail?: string;
  strict?: string | null;
  /** The whole of what --strict said, with the app's path written one way. */
  strictFull?: string | null;
  /** The secure timestamp of the signature, as YYYY-MM-DDTHH:MM:SSZ. */
  signedAt?: string | null;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/**
 * The secure timestamp in what `codesign -dvv` prints, as YYYY-MM-DDTHH:MM:SSZ, or null. Apple's timestamp service
 * signs that moment into the signature when the vendor signs the app, so unlike a file date no archive, copy or
 * updater changes it. codesign prints it as a date for people, in the time zone of the process (the caller runs codesign
 * with TZ=UTC): "2 Dec 2026 at 05:23:52" on the Macs it was read on. Other regions may write the same moment another
 * way ("Dec 2, 2026 at 5:23:52 AM"), so day and month in either order and a 12-hour clock are read too, with English
 * month names. An ad hoc "Signed Time" (the signer's own clock) is not taken. Anything that is not
 * clearly one of the known shapes gives null: no date is better than a wrong one.
 */
export function signingTime(codesignOutput: string): string | null {
  const line = /^Timestamp=(.{1,60})$/m.exec(codesignOutput)?.[1];
  if (!line) return null;
  // Regions separate with commas, "at" and (before AM/PM) a narrow no-break space.
  const t = line.replace(/[\s\u00a0\u202f,]+/g, " ").trim();
  const m = /^(?:(\d{1,2}) ([A-Za-z]{3})[a-z]*\.?|([A-Za-z]{3})[a-z]*\.? (\d{1,2})) (\d{4}) (?:at )?(\d{1,2})[:.](\d{2})[:.](\d{2})(?: ([AaPp])\.?[Mm]\.?)?$/.exec(t);
  if (!m) return null;
  const month = MONTHS.indexOf((m[2] ?? m[3]!).toLowerCase());
  const day = Number(m[1] ?? m[4]);
  let hour = Number(m[6]);
  if (m[9]) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (m[9].toUpperCase() === "P" ? 12 : 0);
  }
  const [year, minute, second] = [Number(m[5]), Number(m[7]), Number(m[8])];
  if (month < 0 || hour > 23 || minute > 59 || second > 59) return null;
  const d = new Date(Date.UTC(year, month, day, hour, minute, second));
  // A day the month does not have (31 Feb) would have rolled over.
  if (d.getUTCMonth() !== month || d.getUTCDate() !== day) return null;
  return d.toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * The signature facts of an app. `asRoot` runs codesign and spctl as root: an app the install test put in place as
 * root may hold files only root can read (Okta Verify, Eclipse; #384, #359), and the app updater checks it as root too.
 */
function appSignature(app: string, asRoot = false): Signed {
  const both = (cmd: string, args: string[]) => bothAs(cmd, args, { sudo: asRoot });
  const d = both("/usr/bin/codesign", ["-dv", "--verbose=2", app]);
  // The hard check is what macOS itself enforces. --strict also refuses things that do not break the seal, such as
  // Finder information on a file inside the bundle (Google Chrome has that); a strict failure is shown to a person.
  const ok = (out: string) => /valid on disk/.test(out) && /satisfies its Designated Requirement/.test(out);
  const verifyOut = both("/usr/bin/codesign", ["--verify", "--deep", "--verbose=1", app]).trim();
  const strictOut = both("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--verbose=1", app]).trim();
  const valid = ok(verifyOut);
  // codesign names a file by its real path (/private/var/…), which need not be the path it was given.
  let real = app;
  try {
    real = realpathSync(app);
  } catch {
    // the path as given
  }
  const spctl = both("/usr/sbin/spctl", ["--assess", "--type", "execute", "-vv", app]);
  return {
    team: /TeamIdentifier=([A-Z0-9]{10})/.exec(d)?.[1] ?? null,
    authority: /Authority=(Developer ID Application: [^\n]+)/.exec(d)?.[1] ?? null,
    valid,
    notarized: /accepted/.test(spctl) && /Notarized Developer ID/.test(spctl),
    gatekeeper: spctl.trim().replace(/\s+/g, " "),
    stopped: stopped(d, verifyOut, strictOut, spctl),
    detail: verifyOut.replace(/\s+/g, " ").slice(0, 400),
    strict: ok(strictOut) ? null : strictOut.replace(/\s+/g, " ").replace(/\/(private\/)?var\/folders\/\S+?\/(mnt|zip|tar|pkg)\//g, "").slice(0, 300),
    strictFull: ok(strictOut) ? null : real === app ? strictOut : strictOut.replaceAll(real, app),
    signedAt: signingTime(d),
  };
}

export function pkgSignature(pkg: string): Signed {
  const out = both("/usr/sbin/pkgutil", ["--check-signature", pkg]);
  const spctl = both("/usr/sbin/spctl", ["--assess", "--type", "install", "-vv", pkg]);
  const cert = /Developer ID Installer: [^\n]*\(([A-Z0-9]{10})\)/.exec(out);
  return {
    team: cert?.[1] ?? null,
    authority: cert ? cert[0].trim() : null,
    valid: /Status: signed by a (developer )?certificate issued by Apple/.test(out),
    notarized: /Notarized Developer ID/.test(spctl) || /Notarization: trusted by the Apple notary service/.test(out),
    gatekeeper: spctl.trim().replace(/\s+/g, " "),
    stopped: stopped(out, spctl),
  };
}

const plistValue = (plist: string, key: string): string | null => {
  try {
    return execFileSync("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", plist], { encoding: "utf8" }).trim();
  } catch {
    return null;
  }
};

/** Top-level .app bundles inside an expanded pkg payload. */
export function appsIn(dir: string, depth = 4): string[] {
  if (depth < 0 || !existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const p = join(dir, e.name);
    if (e.name.endsWith(".app")) out.push(p);
    else out.push(...appsIn(p, depth - 1));
  }
  return out;
}

/**
 * The executable an app inside an expanded package lacks, when the package ships it packed and its scripts unpack it
 * on install (Adobe Acrobat Reader: Contents/MacOS.7z and a postinstall that unpacks it; #187, #367); null when the
 * app has its executable. Such an app has no code signature to check until it is installed.
 */
/**
 * The paths in `root` (a mounted disk image or an unpacked zip) that fit install.pkg, which may hold a `*` per
 * segment (pkgPattern). Only names that are listed are followed, never a symbolic link, so nothing outside it is looked
 * at. A flat package is a file, a bundle package a folder; both count in a disk image. From a zip only a flat package
 * is installed (flatPkg).
 */
export function findPkg(root: string, pattern: string): string[] {
  const segs = pattern.split("/");
  let found = [""];
  for (const [n, seg] of segs.entries()) {
    const last = n === segs.length - 1;
    found = found.flatMap((dir) => {
      let names: string[];
      try {
        names = readdirSync(join(root, dir), { withFileTypes: true }).filter((e) => (last ? e.isFile() || e.isDirectory() : e.isDirectory())).map((e) => e.name);
      } catch {
        return [];
      }
      return names.filter((name) => fitsPkgSegment(seg, name)).map((name) => (dir ? `${dir}/${name}` : name));
    });
  }
  return found.filter((f) => fitsPkgPattern(pattern, f)).sort();
}

/**
 * The packages at the top of an unpacked zip, for a recipe that names none (onlyPackage in tools/recipe.ts): files and
 * folders whose name ends in ".pkg" and does not start with ".". No folder is opened and a symbolic link never counts.
 * A reader installs only when there is exactly one, and only a flat one (flatPkg).
 */
export const topPkgs = (root: string): string[] =>
  readdirSync(root, { withFileTypes: true }).filter((e) => (e.isFile() || e.isDirectory()) && topPackageName(e.name)).map((e) => e.name).sort();

/**
 * Whether the package findPkg found in an unpacked zip is a flat one, a file. Unlike a disk image, an unpacked folder is
 * not read-only and may hold links, so for a bundle package what is checked need not be what is installed. It is asked
 * after findPkg, so a bundle package that fits still counts: next to a flat one, two fit and a reader refuses both.
 */
export const flatPkg = (root: string, pkg: string): boolean => lstatSync(join(root, pkg)).isFile();

export function packedApp(app: string, executableOf: (app: string) => string | null = (a) => plistValue(join(a, "Contents/Info.plist"), "CFBundleExecutable")): string | null {
  const exe = executableOf(app);
  if (!exe || exe.includes("/")) return null;
  return existsSync(join(app, "Contents/MacOS", exe)) ? null : exe;
}

/**
 * The name a package's PackageInfo gives the bundle with this ID (`<bundle path="./Adobe Acrobat Reader.app" id=…>`),
 * which can differ from the payload's folder when the scripts rename it (Acrobat Reader's payload holds Reader.app).
 * Read from the expanded package's own PackageInfo files, at its top and one component down.
 */
export function packageInfoAppName(expanded: string, bundleId: string): string | null {
  const files = [join(expanded, "PackageInfo"), ...(existsSync(expanded) ? readdirSync(expanded).map((n) => join(expanded, n, "PackageInfo")) : [])];
  for (const f of files) {
    if (!existsSync(f) || !lstatSync(f).isFile()) continue;
    for (const m of readFileSync(f, "utf8").matchAll(/<bundle\b[^>]*>/g)) {
      const attr = (k: string) => new RegExp(`\\b${k}="([^"]*)"`).exec(m[0])?.[1] ?? null;
      const path = attr("path");
      if (attr("id") !== bundleId || !path) continue;
      const name = basename(path);
      if (name.endsWith(".app") && !name.startsWith(".") && name.length > 4 && !/[\/\n]/.test(name)) return name;
    }
  }
  return null;
}

/**
 * A package's install-location for an app: /Applications/<App>.app with at most two folders between, such as
 * "/Applications/OpenVPN Connect/tmp/OpenVPN Connect.app" (the package's scripts move the app afterwards). Only used to
 * recognise a payload bundle and take its name, never as the install target. No "." or ".." segment, no wildcard or
 * newline, no empty segment; a folder does not start with "." or end in ".app".
 */
export function packageLocation(p: string): boolean {
  if (p.length > 300 || !p.startsWith("/Applications/") || /[\n\r*?[\]]/.test(p)) return false;
  const segs = p.slice("/Applications/".length).split("/");
  const app = segs.pop()!;
  if (segs.length > 2 || !app.endsWith(".app") || app === ".app" || app.trim() !== app || app === "..") return false;
  return segs.every((seg) => seg !== "" && seg.trim() === seg && !seg.startsWith(".") && !seg.endsWith(".app"));
}

/**
 * The install-location of a component package, from its PackageInfo, when it is an app in /Applications (see
 * packageLocation); null otherwise. The attribute is read as XML says it, entities decoded.
 */
export function packageInstallLocation(packageInfo: string, accept: (location: string) => boolean = packageLocation): string | null {
  const raw = /<pkg-info\b[^>]*?\sinstall-location\s*=\s*(["'])([\s\S]*?)\1/.exec(packageInfo)?.[2];
  if (raw === undefined) return null;
  const location = xmlText(raw);
  return accept(location) ? location : null;
}

export interface PayloadBundle {
  /** The payload folder that is itself a bundle: it has Contents/Info.plist. */
  payload: string;
  /** The package's install-location, from PackageInfo: /Applications/[<folder>/[<folder>/]]<App>.app, or install.bundle for a package without an app. Gives the bundle's name; the install test still checks installTarget(r). */
  location: string;
  /** The component folder (or the expanded root for a flat component package). */
  component: string;
}

/**
 * Payload folders of an expanded package (pkgutil --expand-full) that are themselves an app bundle: <component>.pkg/Payload,
 * or Payload at the root of a flat component package, with Contents/Info.plist and an install-location in
 * /Applications (or, with accept, another install-location: install.bundle for a package without an app). Payload,
 * Contents and Info.plist must be real (no symbolic link), as on the Mac. Some vendors build packages that way, without
 * a folder named *.app (or *.jdk).
 */
export function payloadBundles(expanded: string, accept: (location: string) => boolean = packageLocation): PayloadBundle[] {
  if (!existsSync(expanded)) return [];
  const components = [expanded, ...readdirSync(expanded, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name.endsWith(".pkg") && !e.name.startsWith(".")).map((e) => join(expanded, e.name))];
  const out: PayloadBundle[] = [];
  for (const component of components) {
    const payload = join(component, "Payload");
    const info = join(component, "PackageInfo");
    const real = (p: string, dir: boolean) => {
      try {
        const st = lstatSync(p);
        return !st.isSymbolicLink() && (dir ? st.isDirectory() : st.isFile());
      } catch {
        return false;
      }
    };
    if (!real(payload, true) || !real(join(payload, "Contents"), true) || !real(join(payload, "Contents/Info.plist"), false) || !real(info, false)) continue;
    const location = packageInstallLocation(readFileSync(info, "utf8"), accept);
    if (location) out.push({ payload, location, component });
  }
  return out;
}

/**
 * The payload folder renamed (inside the throwaway expanded package) to the name it gets once installed, so codesign,
 * spctl and the icon renderer see an ordinary <App>.app. Returns the new path.
 */
export function adoptPayload(b: PayloadBundle): string {
  const to = join(b.component, basename(b.location));
  if (existsSync(to)) throw new Error(`package payload: ${basename(b.location)} already exists next to the payload`);
  renameSync(b.payload, to);
  return to;
}

/**
 * The app with the recipe's bundle ID in an expanded package: a *.app folder in the payload as always, and only when
 * there is none, a payload folder that is itself that bundle (rule P). The bundle ID, Team ID and notarisation are
 * checked on what this returns like on any app.
 */
export function packageApp(expanded: string, bundleId: string, bundleIdOf: (app: string) => string | null): { app: string; location: string | null } | null {
  const app = appsIn(expanded).find((a) => bundleIdOf(a) === bundleId);
  if (app) return { app, location: null };
  const bundle = payloadBundles(expanded).find((b) => bundleIdOf(b.payload) === bundleId);
  return bundle ? { app: adoptPayload(bundle), location: bundle.location } : null;
}

/**
 * The bundle a package without an app installs (install.bundle), in an expanded package: a real folder (never a
 * symbolic link) with the same name as install.bundle and the recipe's bundle ID, never inside another bundle (a folder
 * with Contents/Info.plist, or one named like a bundle, is not looked into). The same rule as the Mac, which checks this
 * bundle's code requirement before the package may run as root. Returns every such folder; exactly one must be found.
 */
export function bundlesIn(expanded: string, name: string, bundleId: string, bundleIdOf: (bundle: string) => string | null, depth = 12): string[] {
  const out: string[] = [];
  const bundleLike = /\.(app|appex|bundle|fs|framework|jdk|kext|plugin|prefPane|driver|xpc|systemextension)$/i;
  const walk = (dir: string, left: number) => {
    if (left < 0) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue; // never a symbolic link: Dirent of a link is not a directory
      const p = join(dir, e.name);
      if (e.name === name) {
        if (bundleIdOf(p) === bundleId) out.push(p);
        continue;
      }
      if (bundleLike.test(e.name) || existsSync(join(p, "Contents/Info.plist"))) continue;
      walk(p, left - 1);
    }
  };
  walk(expanded, depth);
  return out;
}

/**
 * The bundle of a package without an app (install.bundle) in an expanded package: a folder named like install.bundle
 * with the recipe's bundle ID (bundlesIn), and only when there is none, a component payload that is itself that bundle,
 * with install.bundle as its package install-location (Oracle and Azul build their JDK packages that way). The same
 * rule as the Mac. Returns every folder found by the first rule, or the one payload (renamed to its installed name, see
 * adoptPayload) with its install-location.
 */
export function packageBundle(expanded: string, bundle: string, bundleId: string, bundleIdOf: (b: string) => string | null): { bundles: string[]; location: string | null } {
  const bundles = bundlesIn(expanded, basename(bundle), bundleId, bundleIdOf);
  if (bundles.length) return { bundles, location: null };
  const payload = payloadBundles(expanded, (l) => l === bundle).find((b) => bundleIdOf(b.payload) === bundleId);
  return payload ? { bundles: [adoptPayload(payload)], location: payload.location } : { bundles: [], location: null };
}

/** Whether an installed receipt ID fits a tool's install.receipt: the same ID, or a prefix with * and at least one more character. */
export function receiptMatches(id: string, receipt: string): boolean {
  return receipt.endsWith("*") ? id.length > receipt.length - 1 && id.startsWith(receipt.slice(0, -1)) : id === receipt;
}

/** The customLocation a Distribution sets (where Installer puts a component without its own place), or null. */
export function distributionLocation(distribution: string): string | null {
  const raw = /\scustomLocation\s*=\s*(["'])([\s\S]*?)\1/.exec(distribution)?.[2];
  return raw === undefined ? null : xmlText(raw);
}

export interface PackageReceipt {
  /** The component folder (or the expanded root for a flat component package). */
  component: string;
  id: string;
  version: string;
  /** Where its payload goes: the Distribution's customLocation, else the PackageInfo install-location, else /. */
  location: string;
}

/** The receipts an expanded package (pkgutil --expand-full) would add, from each component's PackageInfo. */
export function packageReceipts(expanded: string): PackageReceipt[] {
  if (!existsSync(expanded)) return [];
  const dist = join(expanded, "Distribution");
  const custom = existsSync(dist) ? distributionLocation(readFileSync(dist, "utf8")) : null;
  const components = [expanded, ...readdirSync(expanded, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name.endsWith(".pkg") && !e.name.startsWith(".")).map((e) => join(expanded, e.name))];
  const out: PackageReceipt[] = [];
  for (const component of components) {
    const info = join(component, "PackageInfo");
    if (!existsSync(info) || !lstatSync(info).isFile()) continue;
    const tag = /<pkg-info\b[^>]*>/.exec(readFileSync(info, "utf8"))?.[0] ?? "";
    const attr = (name: string) => {
      const raw = new RegExp(`\\s${name}\\s*=\\s*(["'])([\\s\\S]*?)\\1`).exec(tag)?.[2];
      return raw === undefined ? null : xmlText(raw);
    };
    const id = attr("identifier");
    if (!id) continue;
    out.push({ component, id, version: attr("version") ?? "", location: custom ?? attr("install-location") ?? "/" });
  }
  return out;
}

/**
 * A tool in an expanded package, as the Mac finds it before the package may run as root: exactly one component whose
 * receipt fits install.receipt, and in its payload install.binary as a real file (never a symbolic link) at the path
 * it gets once installed. Returns the receipt and the program's path in the payload, or why not.
 */
export function packageTool(expanded: string, r: Pick<Recipe, "install">): { receipt: PackageReceipt; binary: string } | { error: string } {
  const receipt = r.install.receipt!;
  const fits = packageReceipts(expanded).filter((p) => receiptMatches(p.id, receipt));
  if (fits.length !== 1) return { error: `${fits.length} package receipts fit install.receipt ${receipt}; a reader installs only when exactly one does` };
  const found = fits[0]!;
  const rel = relative(found.location, r.install.binary!);
  if (rel === "" || rel.startsWith("..") || rel.startsWith("/")) return { error: `install.binary ${r.install.binary} is not below the package's install location ${found.location}` };
  const binary = join(found.component, "Payload", rel);
  try {
    if (!lstatSync(binary).isFile()) return { error: `install.binary ${r.install.binary} is not a file in the package payload` };
  } catch {
    return { error: `install.binary ${r.install.binary} is not in the package payload (install location ${found.location})` };
  }
  return { receipt: found, binary };
}

/** The code requirement a tool's program must meet on the Mac: Developer ID Application, the recipe's Team ID, and its signing identifier when the recipe names one. */
export function toolRequirement(r: Pick<Recipe, "team_id" | "install">): string {
  const id = r.install.binary_identifier ? ` and identifier "${r.install.binary_identifier}"` : "";
  return `anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "${r.team_id}"${id}`;
}

/** Whether a program meets toolRequirement, with its identifier and Team ID for the report. */
function toolSignature(r: Recipe, binary: string, asRoot = false): { ok: boolean; identifier: string | null; team: string | null; detail: string } {
  const d = bothAs("/usr/bin/codesign", ["-dv", "--verbose=2", binary], { sudo: asRoot });
  const v = bothAs("/usr/bin/codesign", ["--verify", "--strict", "--verbose=1", `-R=${toolRequirement(r)}`, binary], { sudo: asRoot }).trim();
  return { ok: /valid on disk/.test(v) && /explicit requirement satisfied|satisfies its Designated Requirement/.test(v) && !/failed|not satisfied/i.test(v), identifier: /^Identifier=(.+)$/m.exec(d)?.[1] ?? null, team: /TeamIdentifier=([A-Z0-9]{10})/.exec(d)?.[1] ?? null, detail: v.replace(/\s+/g, " ").slice(0, 300) };
}

/**
 * Which files of a tool's receipt a reader removes (option A): only directly in /usr/local/bin, below the shared man
 * and completion folders, or in the tool's own folder; and only those no other receipt lists. The rest stays.
 */
export function toolRemovalPlan(files: string[], ownFolder: string, otherReceipts: (file: string) => string[]): { remove: string[]; keep: { file: string; why: string }[] } {
  const remove: string[] = [];
  const keep: { file: string; why: string }[] = [];
  for (const f of files) {
    const inBin = f.startsWith("/usr/local/bin/") && !f.slice("/usr/local/bin/".length).includes("/");
    const inPlace = inBin || TOOL_LINK_PLACES.some((p) => f.startsWith(p)) || (ownFolder !== "" && f.startsWith(`${ownFolder}/`));
    if (!inPlace || f.split("/").includes("..")) keep.push({ file: f, why: "outside the places a reader removes from" });
    else if (otherReceipts(f).length) keep.push({ file: f, why: `also in receipt ${otherReceipts(f).join(", ")}` });
    else remove.push(f);
  }
  return { remove, keep };
}

/**
 * Where the install test puts the app, by the same rule as the Mac (rule F): install.app with one folder
 * ("KiCad/KiCad.app") installs into that folder of /Applications; or else the first /Applications/*.app in
 * uninstall.remove, when it is /Applications/<App>.app or /Applications/<folder>/<App>.app and, with install.app set,
 * names the same <App>.app. A folder may not start with "." or end in ".app". Otherwise /Applications/<App>.app.
 * An installer kind with a fixed place (`installs` in INSTALLER_KINDS) puts the app there, and the recipe names it.
 */
export function installTarget(r: Recipe): string {
  // A tool: its program at its one path.
  if (r.install.binary !== undefined) return r.install.binary;
  // A package without an app: its bundle is found at its one path, never elsewhere.
  if (r.install.bundle !== undefined) return r.install.bundle;
  const fixed = r.install.installer ? kindInstalls(r.install.installer.kind) : undefined;
  if (fixed !== undefined) return fixed;
  const goodFolder = (f: string) => f !== "" && !f.startsWith(".") && !f.endsWith(".app");
  const app = r.install.app;
  const parts = app?.split("/") ?? [];
  if (parts.length === 2 && goodFolder(parts[0]!)) return `/Applications/${app}`;
  const fallback = `/Applications/${basename(app ?? `${r.name}.app`)}`;
  const removed = r.uninstall?.remove?.find((p) => p.startsWith("/Applications/") && p.endsWith(".app"));
  if (!removed) return fallback;
  const rest = removed.slice("/Applications/".length).split("/");
  if (rest.length > 2 || (rest.length === 2 && !goodFolder(rest[0]!)) || !rest.at(-1)) return fallback;
  if (app !== undefined && rest.at(-1) !== basename(app)) return fallback;
  return removed;
}

/** Whether an app is checked as root: only what the install test put in place as root ("installed", "installed app"). */
export const checkedAsRoot = (where: string): boolean => where.startsWith("installed");
/**
 * Whether Gatekeeper's verdict on this app counts: not for an app inside an expanded package, and not for the app a
 * package installed (see checkApp). The app updater does the same: for a pkg recipe it checks the package's
 * notarisation before it runs it, and the installed app's code signature, not Gatekeeper's verdict on that app.
 */
export const gatekeeperCounts = (where: string): boolean => where !== "package payload" && where !== PKG_INSTALLED;
/** The app a package put in place in the install test. */
const PKG_INSTALLED = "installed from the package";
/** The app the install test put in place, whatever put it there, except an installer app ("installed app"). */
const fromInstall = (where: string): boolean => where === "installed" || where === PKG_INSTALLED;

function checkApp(r: Recipe, app: string, res: Result, where: string): void {
  if (!existsSync(join(app, "Contents/Info.plist"))) {
    res.failures.push(`${where}: no app at ${app}`);
    return;
  }
  const plist = join(app, "Contents/Info.plist");
  const bundle = plistValue(plist, "CFBundleIdentifier");
  const said = plistValue(plist, r.version_key ?? "CFBundleShortVersionString");
  // What a reader compares: with version_number: leading only the number at its start.
  const version = said === null ? null : readerVersion(r, said);
  if (bundle !== r.bundle_id) res.failures.push(`${where}: bundle ID is ${bundle}, the recipe says ${r.bundle_id}`);
  if (version && !fromInstall(where)) {
    // ".", "_" and "-" count as one separator, as in the app: a file name says 90.0-82050 where the app says 90.0.82050.
    if (res.version && !sameVersion(res.version, version) && !res.notes.some((n) => n.startsWith("feed version"))) {
      res.flags.push(`the feed says version ${res.version}, the app says ${version} (${r.version_key ?? "CFBundleShortVersionString"}); a reader would compare these`);
      res.notes.push(`feed version ${res.version}`);
    }
    res.appVersion ??= version;
  }
  if (where !== "installed") versionsComparable(r, plist, res, where, version);
  const s = appSignature(app, checkedAsRoot(where));
  if (s.stopped) {
    res.failures.push(unfinished(where, s.stopped));
    return;
  }
  // Only of a signature that holds, and of the app the version was read from.
  if (s.valid && !fromInstall(where)) res.signedAt ??= s.signedAt ?? null;
  if (!s.valid) res.failures.push(`${where}: the app's signature does not verify (codesign: ${s.detail})`);
  if (s.team !== r.team_id) res.failures.push(`${where}: signed by Team ID ${s.team ?? "none"}, the recipe says ${r.team_id}`);
  if (s.valid && s.strict) {
    res.flags.push(strictFlag(where) + s.strict);
    (res.strict ??= []).push(strictSeen(s.strictFull ?? "", app, where));
  }
  // An app inside an expanded package is not assessed on its own: Gatekeeper refuses some of them there ("the code is
  // valid but does not seem to be an app", Engine DJ, WiFiman; #444, #440), and some of them once installed as well.
  // What counts, here and on the Mac, is the package's notarisation, checked above; the installed app's code signature,
  // bundle ID and Team ID are still checked and must hold.
  if (!s.notarized && gatekeeperCounts(where)) res.failures.push(`${where}: not accepted as notarised by Gatekeeper (spctl: ${s.gatekeeper})`);
  else if (!s.notarized && where === PKG_INSTALLED) res.notes.push(`${where}: Gatekeeper does not accept the installed app as an app (spctl: ${s.gatekeeper}); as on the Mac, the package's notarisation counts`);
  else if (!s.notarized) res.notes.push(`${where}: Gatekeeper does not assess the app inside the package (spctl: ${s.gatekeeper}); the package's notarisation counts`);
  if (s.authority) res.notes.push(`${where}: ${s.authority}`);
}

/**
 * A reader compares the app's version (under the recipe's version_key) with the one its source names, and only versions
 * made of numbers can be put in order (comparableVersion). An app or a source that says "0.1.936-beta" or
 * "2026.11.261430-latest" could be installed, but never updated: a failure, once per recipe. The failure names both
 * keys of the app, because the other one is often the way out (version_key).
 */
function versionsComparable(r: Recipe, plist: string, res: Result, where: string, version: string | null): void {
  if (res.versionsChecked) return;
  res.versionsChecked = true;
  const key = r.version_key ?? "CFBundleShortVersionString";
  const both = `the app says CFBundleShortVersionString ${JSON.stringify(plistValue(plist, "CFBundleShortVersionString"))}, CFBundleVersion ${JSON.stringify(plistValue(plist, "CFBundleVersion"))}`;
  if (version && !readerComparable(r, version)) res.failures.push(`${where}: the app's ${key} ${notReaderComparable(r, version)} (${both})`);
  if (res.version && !readerComparable(r, res.version)) res.failures.push(`the source's version ${notReaderComparable(r, readerVersion(r, res.version))} (${both})`);
}

/** Words that say nothing about whose a path is: "app", the end of many a bundle ID, is in "Application Support" too. */
const ANY_APP = new Set(["app", "apps", "application", "mac", "macos", "macosx", "osx", "desktop", "client", "com", "the", "library", "data", "support", "service", "manager", "helper"]);
/** Is this path one of the app's own locations? Used to flag uninstall paths, never to fail. */
export function ownPath(r: Recipe, path: string): boolean {
  const p = path.toLowerCase();
  const name = r.name.toLowerCase();
  const tokens = [r.bundle_id, r.team_id, name, name.replace(/\s+/g, ""), name.split(/\s+/)[0]!, r.bundle_id.split(".").slice(-1)[0]!, r.id].map((t) => t.toLowerCase()).filter((t) => t.length >= 3 && !ANY_APP.has(t));
  return tokens.some((t) => p.includes(t));
}

const receipts = () => new Set(run("/usr/sbin/pkgutil", ["--pkgs"], { ok: true }).split("\n").filter(Boolean));
const launchdFiles = () =>
  new Set(["/Library/LaunchDaemons", "/Library/LaunchAgents"].flatMap((d) => (existsSync(d) ? readdirSync(d).map((f) => join(d, f)) : [])));
/** .app bundles in /Applications and one folder down: a package may put the app somewhere else than the recipe says. */
const applications = () => {
  const out = new Set<string>();
  const list = (d: string) => {
    try {
      return readdirSync(d);
    } catch {
      return [];
    }
  };
  for (const e of list("/Applications")) {
    const p = join("/Applications", e);
    if (e.endsWith(".app")) out.add(p);
    else if (!e.startsWith(".")) for (const s of list(p)) if (s.endsWith(".app")) out.add(join(p, s));
  }
  return out;
};

/** Whether every folder from / down to `path`, and `path` itself, is real (no link), root's and writable by nobody else. */
export function rootOnly(path: string, stat: (p: string) => { uid: number; mode: number; link: boolean } | null = (p) => {
  try {
    const st = lstatSync(p);
    return { uid: st.uid, mode: st.mode, link: st.isSymbolicLink() };
  } catch {
    return null;
  }
}): boolean {
  if (!path.startsWith("/")) return false;
  const parts = path.split("/").filter(Boolean);
  for (let n = 0; n <= parts.length; n++) {
    const st = stat(`/${parts.slice(0, n).join("/")}`);
    if (!st || st.link || st.uid !== 0 || (st.mode & 0o022) !== 0) return false;
  }
  return true;
}

/** The interpreter a vendor script may name on its first line, the same three as on the Mac; null for any other. */
export function scriptShell(firstLine: string): string | null {
  const m = /^#!(\/bin\/(?:bash|sh|zsh))[ \t]*$/.exec(firstLine.replace(/\r$/, ""));
  return m ? m[1]! : null;
}

/**
 * uninstall.vendor_script, run as the Mac runs it: only from the installed bundle that passed its check, only when the
 * path is root's alone, with the interpreter its first line names, no arguments, a fixed environment and / as its
 * folder. Its outcome is a note; the removal that follows is what has to leave nothing.
 */
function vendorScript(r: Recipe, bundle: string, res: Result): void {
  const script = join(bundle, r.uninstall!.vendor_script!);
  if (!existsSync(script) || !lstatSync(script).isFile()) {
    res.failures.push(`uninstall.vendor_script: no file ${r.uninstall!.vendor_script} in the installed ${basename(bundle)}`);
    return;
  }
  if (!rootOnly(script)) {
    res.failures.push(`uninstall.vendor_script: ${script} or a folder above it is a link, not root's, or writable by others; a reader does not run it`);
    return;
  }
  const shell = scriptShell(readFileSync(script, "utf8").split("\n", 1)[0] ?? "");
  if (!shell) {
    res.failures.push("uninstall.vendor_script: its first line is not #!/bin/bash, #!/bin/sh or #!/bin/zsh; a reader does not run it");
    return;
  }
  const out = run("/usr/bin/env", ["-i", "PATH=/usr/bin:/bin:/usr/sbin:/sbin", "LANG=C", "LC_ALL=C", "/bin/sh", "-c", 'cd / && exec "$0" "$1"', shell, script], { sudo: true, ok: true });
  res.notes.push(`uninstall.vendor_script ran: ${out.trim().split("\n").slice(-3).join(" / ").slice(0, 300) || "no output"}`);
}

/**
 * After a package without an app is removed: how many files of the receipts it added are still on the Mac. A reader
 * removes only bundles it can tie to the vendor's signature, so what stays is for the vendor's script; a person sees it
 * here. Read before the receipts are forgotten.
 */
function receiptLeftovers(ids: string[], res: Result): void {
  for (const id of ids) {
    const info = run("/usr/sbin/pkgutil", ["--pkg-info", id], { ok: true });
    const volume = /^volume: (.*)$/m.exec(info)?.[1] ?? "/";
    const location = /^location: (.*)$/m.exec(info)?.[1] ?? "";
    const files = run("/usr/sbin/pkgutil", ["--only-files", "--files", id], { ok: true }).split("\n").filter(Boolean);
    const left = files.map((f) => join(volume, location, f)).filter((f) => existsSync(f));
    if (left.length) res.flags.push(`after the removal, ${left.length} of ${files.length} files of receipt ${id} are still there (${left.slice(0, 3).join(", ")})`);
  }
}

function installTest(r: Recipe, payload: { app?: string; pkg?: string; installer?: string }, res: Result, packed: boolean, afterInstall?: (target: string) => void): void {
  const beforePkgs = receipts();
  const beforeLaunchd = launchdFiles();
  const beforeApps = applications();
  const target = installTarget(r);
  const failuresBefore = res.failures.length;
  if (payload.app) run("/usr/bin/ditto", [payload.app, target], { sudo: true });
  else if (payload.pkg) run("/usr/sbin/installer", ["-pkg", payload.pkg, "-target", "/"], { sudo: true });
  else if (payload.installer) {
    // The vendor's installer, run the one way INSTALLER_KINDS names for its kind; nothing of it comes from the recipe.
    const kind = INSTALLER_KINDS[r.install.installer!.kind];
    run(join(payload.installer, kind.program), [...kind.args], { sudo: true });
  }
  // An installer recipe, or a package whose app is packed, has no app to read before the install: the installed app is
  // where its version and signature are read, and Gatekeeper must accept it as an app.
  checkApp(r, target, res, payload.installer || packed ? "installed app" : payload.pkg ? PKG_INSTALLED : "installed");
  if (afterInstall && res.failures.length === failuresBefore) afterInstall(target);
  for (const p of r.uninstall?.remove ?? []) {
    if (!existsSync(p)) res.flags.push(`uninstall.remove path does not exist after install: ${p}`);
  }
  const found: InstallFound = { pkgutil: [], launchd: [], apps: [] };
  for (const p of [...receipts()].filter((p) => !beforePkgs.has(p))) {
    found.pkgutil.push(p);
    if (!(r.uninstall?.pkgutil ?? []).includes(p)) res.flags.push(`the install added package receipt ${p}, which is not in uninstall.pkgutil`);
  }
  const added = [...launchdFiles()].filter((f) => !beforeLaunchd.has(f));
  if (res.mdm) addInstalled(res.mdm, installedItems(added));
  for (const f of added) {
    const label = plistValue(f, "Label") ?? basename(f, ".plist");
    found.launchd.push(label);
    if (!(r.uninstall?.launchd ?? []).includes(label)) res.flags.push(`the install added launchd job ${label}, which is not in uninstall.launchd`);
  }
  for (const a of [...applications()].filter((a) => !beforeApps.has(a))) {
    if (plistValue(join(a, "Contents/Info.plist"), "CFBundleIdentifier") === r.bundle_id) found.apps.push(a);
  }
  res.found = found;
  // Uninstall with exactly the recipe's data.
  for (const label of r.uninstall?.launchd ?? []) run("/bin/launchctl", ["bootout", `system/${label}`], { sudo: true, ok: true });
  for (const id of r.uninstall?.quit ?? []) run("/usr/bin/osascript", ["-e", `tell application id "${id}" to quit`], { ok: true });
  // A package without an app is removed as the Mac removes it: the vendor's script from inside its signed bundle
  // first, then the bundles in uninstall.remove, the recipe's own bundle last, then the receipts are forgotten.
  // Only from a bundle that passed its check in place, as on the Mac.
  if (r.install.bundle !== undefined && r.uninstall?.vendor_script !== undefined && res.failures.length === failuresBefore) vendorScript(r, target, res);
  for (const p of r.uninstall?.remove ?? []) run("/bin/rm", ["-rf", p], { sudo: true });
  if (r.install.bundle !== undefined) run("/bin/rm", ["-rf", target], { sudo: true });
  if (r.install.bundle !== undefined) receiptLeftovers(found.pkgutil, res);
  for (const id of r.uninstall?.pkgutil ?? []) run("/usr/sbin/pkgutil", ["--forget", id], { sudo: true, ok: true });
  for (const p of [target, ...(r.uninstall?.remove ?? [])]) if (existsSync(p)) res.failures.push(`uninstall: ${p} is still there`);
  // Leave the runner as it was, also for what the recipe missed; the flags above already report it.
  for (const label of found.launchd.filter((l) => !(r.uninstall?.launchd ?? []).includes(l))) run("/bin/launchctl", ["bootout", `system/${label}`], { sudo: true, ok: true });
  for (const f of added) run("/bin/rm", ["-f", f], { sudo: true, ok: true });
  for (const a of found.apps) run("/bin/rm", ["-rf", a], { sudo: true, ok: true });
  for (const id of found.pkgutil.filter((p) => !(r.uninstall?.pkgutil ?? []).includes(p))) run("/usr/sbin/pkgutil", ["--forget", id], { sudo: true, ok: true });
  res.install = res.failures.length > failuresBefore ? "failed" : "passed";
  res.notes.push(`install test: installed to ${target} and removed again`);
}

/**
 * The install test of a tool, as the Mac does it: install the package, find the tool by its receipt (exactly one, at
 * the version read from the package) and its program at install.binary (a real file that meets toolRequirement), then
 * remove it by option A: the receipt's files in the fixed places that no other receipt lists, after every program among
 * them proved to be the vendor's; the links of uninstall.remove that point into the tool's own folder; the empty
 * folders of that own folder; then the receipts are forgotten. What stays is reported.
 */
function toolInstallTest(r: Recipe, pkg: string, res: Result): void {
  const failuresBefore = res.failures.length;
  const receipt = r.install.receipt!;
  const binary = r.install.binary!;
  const ownFolder = toolBinary(binary) ?? "";
  // The runner image may come with the tool (the AWS CLI does): take that copy away first, so the test sees only what
  // the package puts in place and the removal is judged on this install.
  const preinstalled = [...receipts()].filter((p) => receiptMatches(p, receipt) || (r.uninstall?.pkgutil ?? []).some((x) => receiptMatches(p, x)));
  const hadBinary = existsSync(binary);
  if (preinstalled.length || hadBinary) {
    for (const p of preinstalled) run("/usr/sbin/pkgutil", ["--forget", p], { sudo: true, ok: true });
    if (ownFolder !== "") run("/bin/rm", ["-rf", ownFolder], { sudo: true, ok: true });
    else run("/bin/rm", ["-f", binary], { sudo: true, ok: true });
    for (const link of r.uninstall?.remove ?? []) run("/bin/rm", ["-f", link], { sudo: true, ok: true });
    res.notes.push(`install test: the runner already had the tool (${[...preinstalled, ...(hadBinary ? [binary] : [])].join(", ")}); it was removed before the test`);
  }
  const beforePkgs = receipts();
  const beforeLaunchd = launchdFiles();
  run("/usr/sbin/installer", ["-pkg", pkg, "-target", "/"], { sudo: true });
  const fits = [...receipts()].filter((id) => receiptMatches(id, receipt));
  if (fits.length !== 1) res.failures.push(`${PKG_INSTALLED}: ${fits.length} receipts fit install.receipt ${receipt}; a reader sees the tool only when exactly one does`);
  const id = fits[0];
  if (id) {
    const version = /^version: (.*)$/m.exec(run("/usr/sbin/pkgutil", ["--pkg-info", id], { ok: true }))?.[1]?.trim() ?? null;
    if (version !== res.appVersion) res.failures.push(`${PKG_INSTALLED}: receipt ${id} says version ${version}, the package said ${res.appVersion}`);
  }
  let real = false;
  try {
    real = lstatSync(binary).isFile();
  } catch {
    // not there
  }
  if (!real) res.failures.push(`${PKG_INSTALLED}: install.binary ${binary} is not a file (a symbolic link or missing); a reader does not see the tool`);
  else {
    const sig = toolSignature(r, binary, true);
    if (!sig.ok) res.failures.push(`${PKG_INSTALLED}: ${binary} does not meet the tool's requirement (identifier ${sig.identifier}, Team ID ${sig.team}; codesign: ${sig.detail})`);
  }
  for (const p of r.uninstall?.remove ?? []) {
    if (!existsSync(p)) res.flags.push(`uninstall.remove path does not exist after install: ${p}`);
  }
  const found: InstallFound = { pkgutil: [], launchd: [], apps: [] };
  for (const p of [...receipts()].filter((p) => !beforePkgs.has(p))) {
    found.pkgutil.push(p);
    if (!(r.uninstall?.pkgutil ?? []).some((x) => receiptMatches(p, x))) res.flags.push(`the install added package receipt ${p}, which is not in uninstall.pkgutil`);
  }
  const added = [...launchdFiles()].filter((f) => !beforeLaunchd.has(f));
  for (const f of added) {
    const label = plistValue(f, "Label") ?? basename(f, ".plist");
    found.launchd.push(label);
    if (!(r.uninstall?.launchd ?? []).includes(label)) res.flags.push(`the install added launchd job ${label}, which is not in uninstall.launchd`);
  }
  res.found = found;

  // Removal, option A, with exactly the recipe's data.
  for (const label of r.uninstall?.launchd ?? []) run("/bin/launchctl", ["bootout", `system/${label}`], { sudo: true, ok: true });
  const ids = found.pkgutil.filter((p) => (r.uninstall?.pkgutil ?? []).some((x) => receiptMatches(p, x)));
  const others = (file: string) =>
    run("/usr/sbin/pkgutil", ["--file-info", file], { ok: true })
      .split("\n")
      .map((l) => /^pkgid: (.*)$/.exec(l.trim())?.[1])
      .filter((x): x is string => !!x && !ids.includes(x));
  const files = ids.flatMap((rid) => {
    const info = run("/usr/sbin/pkgutil", ["--pkg-info", rid], { ok: true });
    const volume = /^volume: (.*)$/m.exec(info)?.[1] ?? "/";
    const location = /^location: (.*)$/m.exec(info)?.[1] ?? "";
    return run("/usr/sbin/pkgutil", ["--only-files", "--files", rid], { ok: true }).split("\n").filter(Boolean).map((f) => join(volume, location, f));
  });
  const plan = toolRemovalPlan([...new Set(files)], ownFolder, others);
  const foreign = plan.remove.filter((f) => {
    try {
      if (!lstatSync(f).isFile()) return false;
    } catch {
      return false;
    }
    if (!/Mach-O/.test(run("/usr/bin/file", ["-b", f], { ok: true }))) return false;
    return /TeamIdentifier=([A-Z0-9]{10})/.exec(bothAs("/usr/bin/codesign", ["-dv", f], { sudo: true }))?.[1] !== r.team_id;
  });
  if (foreign.length) res.failures.push(`uninstall: ${foreign.length} program(s) in the receipt are not signed with Team ID ${r.team_id} (${foreign.slice(0, 3).join(", ")}); a reader removes nothing`);
  else {
    for (const f of plan.remove) run("/bin/rm", ["-f", f], { sudo: true, ok: true });
    for (const link of r.uninstall?.remove ?? []) {
      let target: string | null = null;
      try {
        if (lstatSync(link).isSymbolicLink()) target = resolve(join(link, ".."), readlinkSync(link));
      } catch {
        // not there
      }
      if (target !== null && ownFolder !== "" && target.startsWith(`${ownFolder}/`)) run("/bin/rm", ["-f", link], { sudo: true });
      else if (existsSync(link) || target !== null) res.failures.push(`uninstall.remove: ${link} is not a symbolic link into ${ownFolder || "the tool's own folder"}; a reader leaves it`);
    }
    if (ownFolder !== "" && existsSync(ownFolder)) run("/usr/bin/find", [ownFolder, "-depth", "-type", "d", "-empty", "-delete"], { sudo: true, ok: true });
  }
  if (plan.keep.length) res.notes.push(`uninstall: ${plan.keep.length} file(s) of the receipt stay (${plan.keep.slice(0, 3).map((k) => `${k.file}: ${k.why}`).join("; ")})`);
  receiptLeftovers(ids, res);
  for (const rid of ids) run("/usr/sbin/pkgutil", ["--forget", rid], { sudo: true, ok: true });
  if (existsSync(binary)) res.failures.push(`uninstall: ${binary} is still there`);
  if (ownFolder !== "" && existsSync(ownFolder)) {
    const left = run("/usr/bin/find", [ownFolder, "-type", "f"], { sudo: true, ok: true }).split("\n").filter(Boolean);
    res.flags.push(`after the removal, ${ownFolder} is still there with ${left.length} file(s) no receipt lists (${left.slice(0, 3).join(", ")})`);
  }
  // Leave the runner as it was, also for what the recipe missed; the flags above already report it.
  for (const label of found.launchd.filter((l) => !(r.uninstall?.launchd ?? []).includes(l))) run("/bin/launchctl", ["bootout", `system/${label}`], { sudo: true, ok: true });
  for (const f of added) run("/bin/rm", ["-f", f], { sudo: true, ok: true });
  if (ownFolder !== "") run("/bin/rm", ["-rf", ownFolder], { sudo: true, ok: true });
  for (const link of r.uninstall?.remove ?? []) run("/bin/rm", ["-f", link], { sudo: true, ok: true });
  for (const rid of found.pkgutil.filter((p) => !ids.includes(p))) run("/usr/sbin/pkgutil", ["--forget", rid], { sudo: true, ok: true });
  res.install = res.failures.length > failuresBefore ? "failed" : "passed";
  res.notes.push(`install test: installed ${binary} from the package and removed it again`);
}

/** The Installomator label's expected Team ID, read as text from the Installomator repository. */
export async function labelTeam(label: string): Promise<string | null> {
  const res = await fetch(`https://raw.githubusercontent.com/Installomator/Installomator/main/fragments/labels/${encodeURIComponent(label)}.sh`);
  if (!res.ok) return null;
  return /^\s*expectedTeamID="([A-Z0-9]{10})"/m.exec(await res.text())?.[1] ?? null;
}

function baseRecipe(base: string | null, id: string): Recipe | null {
  if (!base) return null;
  try {
    const text = execFileSync("/usr/bin/git", ["-C", ROOT, "show", `${base}:recipes/${id}.yaml`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return parse(text) as Recipe;
  } catch {
    return null;
  }
}

/** A file as it is on the base branch, or null when it is not there. */
function baseText(base: string, path: string): string | null {
  try {
    return execFileSync("/usr/bin/git", ["-C", ROOT, "show", `${base}:${path}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
}

function ownText(path: string): string | null {
  try {
    return readFileSync(join(ROOT, path), "utf8");
  } catch {
    return null;
  }
}

export async function verify(id: string, o: { base: string | null; install: boolean; mdm?: boolean; icons?: string }): Promise<Result> {
  let r: Recipe;
  try {
    r = checkRecipe(`${id}.yaml`, parse(readFileSync(join(ROOT, "recipes", `${id}.yaml`), "utf8")));
  } catch (e) {
    return { id, version: null, url: null, sha256: null, size: null, appVersion: null, install: o.install ? "skipped" : "not run", failures: [(e as Error).message], flags: [], notes: [] };
  }
  return verifyRecipe(r, o);
}

/** Checks a recipe object against the real download. The draft runner uses this for a draft that still has REVIEW fields. */
export async function verifyRecipe(r: Recipe, o: { base: string | null; install: boolean; link?: string; mdm?: boolean; icons?: string }): Promise<Result> {
  const id = r.id;
  const res: Result = { id, version: null, url: null, sha256: null, size: null, appVersion: null, signedAt: null, install: "not run", failures: [], flags: [], notes: [] };
  const work = mkdtempSync(join(tmpdir(), `verify-${id}-`));
  let disk: Attached | null = null;
  try {
    const old = baseRecipe(o.base, id);
    if (o.base && !old) res.flags.push("new recipe");
    if (old) {
      const changed = (["bundle_id", "team_id", "version_key", "version_number", "version_build", "major_upgrade", "install", "uninstall"] as const).filter((k) => JSON.stringify(old[k]) !== JSON.stringify(r[k]));
      if (changed.length) res.flags.push(`changed: ${changed.join(", ")}`);
    }
    // Never accepted itself: a maintainer sees every change to what is accepted.
    if (o.base && baseText(o.base, `accepted/${id}.yaml`) !== ownText(`accepted/${id}.yaml`)) res.flags.push(`changed: accepted/${id}.yaml, the findings a person accepted for this app`);

    // Only for a pull request; the apps already in the catalog are looked at every day by tools/discontinued.ts.
    if (o.base && r.sources.homebrew) {
      try {
        const cask = await readCask(r.sources.homebrew);
        const stop = cask && stopMark(cask);
        if (stop) {
          res.stop = stop;
          res.flags.push(stopFlag(stop));
        }
      } catch (e) {
        res.notes.push(`Homebrew: ${(e as Error).message}`);
      }
    }

    const { url, version, sha512 } = await resolveDownload(r, o.link);
    res.version = version === null ? null : readerVersion(r, version);
    const file = join(work, `download.${r.install.format}`);
    const d = await download(url, file);
    // The update file named the download by its SHA-512: a Mac refuses any other file, so the check does too.
    if (sha512 !== undefined && d.sha512 !== sha512) throw new Error("the download is not the file the update file names (its SHA-512 differs)");
    res.url = d.finalUrl;
    res.sha256 = d.sha256;
    res.size = d.size;
    const host = new URL(d.finalUrl).hostname;
    const github = typeof r.install.version_from === "object" && r.install.version_from.type === "github";
    const githubHost = /(^|\.)github\.com$|(^|\.)githubusercontent\.com$/.test(host);
    if (github ? !githubHost : siteOf(host) !== siteOf(new URL(r.homepage).hostname)) res.flags.push(`download comes from ${host}, the homepage is ${new URL(r.homepage).hostname}`);
    if (old) {
      const oldHost = old.install?.download ? new URL(old.install.download).hostname : null;
      if (oldHost && r.install.download && oldHost !== new URL(r.install.download).hostname) res.flags.push(`new download domain: ${oldHost} -> ${new URL(r.install.download).hostname}`);
    }

    const payload: { app?: string; pkg?: string; installer?: string } = {};
    // install.pkg may hold a `*` where the version is: exactly one package in the image or zip must fit it.
    const packageIn = (root: string, flat: boolean): string | undefined => {
      const only = onlyPackage(r.install);
      const pkgs = only ? topPkgs(root) : findPkg(root, r.install.pkg!);
      if (only && pkgs.length !== 1) res.failures.push(`download: ${pkgs.length} packages at the top of the zip${pkgs.length ? ` (${pkgs.slice(0, 3).join(", ")})` : ""}; without install.pkg a reader installs only when there is exactly one`);
      else if (pkgs.length > 1) res.failures.push(`download: ${pkgs.length} packages fit ${r.install.pkg} (${pkgs.slice(0, 3).join(", ")}); a reader installs only when exactly one does`);
      else if (!pkgs.length) res.failures.push(`download: no package at ${r.install.pkg}`);
      else if (flat && !flatPkg(root, pkgs[0]!)) res.failures.push(`download: ${pkgs[0]} in the zip is a folder (a bundle package); from a zip a reader only installs a package that is a file`);
      if (pkgs.length !== 1 || (flat && !flatPkg(root, pkgs[0]!))) return undefined;
      if (pkgs[0] !== r.install.pkg) res.notes.push(only ? `download: the only package in the zip is ${pkgs[0]}` : `download: install.pkg ${r.install.pkg} is ${pkgs[0]}`);
      return join(root, pkgs[0]!);
    };
    const inner = r.install.installer?.app ?? r.install.app;
    if (r.install.format === "pkg") payload.pkg = file;
    else if (r.install.format === "zip") {
      run("/usr/bin/ditto", ["-x", "-k", file, join(work, "zip")]);
      if (r.install.installer) payload.installer = join(work, "zip", inner!);
      else if (installsPackage(r.install)) payload.pkg = packageIn(join(work, "zip"), true);
      else payload.app = join(work, "zip", inner!);
    } else if (r.install.format === "tar") {
      unpackTar(file, join(work, "tar"));
      // As on a Mac: the app is a real folder, reached without a symbolic link.
      if (realFolder(join(work, "tar"), inner!)) payload.app = join(work, "tar", inner!);
      else res.failures.push(`download: no app at ${inner} in the tar archive (as a real folder, not through a symbolic link)`);
    } else {
      const mounted = join(work, "mnt");
      disk = attachDmg(file, mounted, work);
      if (r.install.installer) payload.installer = join(mounted, inner!);
      else if (r.install.app) payload.app = join(mounted, r.install.app);
      else payload.pkg = packageIn(mounted, false);
    }
    if (payload.installer) {
      // The installer itself must be the vendor's before it runs: the recipe's Team ID, notarised. Its bundle ID is not the app's.
      if (!existsSync(join(payload.installer, "Contents/Info.plist"))) res.failures.push(`download: no installer at ${inner}`);
      else {
        const s = appSignature(payload.installer);
        if (s.stopped) res.failures.push(unfinished("download", s.stopped));
        else {
          if (!s.valid) res.failures.push(`download: the installer's signature does not verify (codesign: ${s.detail})`);
          if (s.team !== r.team_id) res.failures.push(`download: installer signed by Team ID ${s.team ?? "none"}, the recipe says ${r.team_id}`);
          if (!s.notarized) res.failures.push(`download: the installer is not accepted as notarised by Gatekeeper (spctl: ${s.gatekeeper})`);
        }
        if (!existsSync(join(payload.installer, INSTALLER_KINDS[r.install.installer!.kind].program))) res.failures.push(`download: the installer has no ${INSTALLER_KINDS[r.install.installer!.kind].program}, so it is not of kind ${r.install.installer!.kind}`);
        const v = plistValue(join(payload.installer, "Contents/Info.plist"), r.version_key ?? "CFBundleShortVersionString");
        if (v) res.notes.push(`download: installer version ${v}`);
      }
      if (!o.install) res.failures.push("an installer recipe is only checked with the install test: the app exists only after the installer ran");
    }

    // The app whose MDM facts are read, and for a pkg the expanded payload around it.
    let looked: { app: string; payload?: string } | null = null;
    // A package whose app is packed (packedApp): like an installer, its app is checked and read once installed.
    let packed = false;
    // A tool's program in the expanded package: its icon is the Mac's own icon for a program.
    let tool: string | null = null;
    if (payload.app) {
      checkApp(r, payload.app, res, "download");
      looked = { app: payload.app };
    }
    if (payload.pkg) {
      if (!existsSync(payload.pkg)) res.failures.push(`download: no package at ${r.install.pkg ?? "the download"}`);
      else {
        const s = pkgSignature(payload.pkg);
        if (s.stopped) res.failures.push(unfinished("download", s.stopped));
        else {
          if (!s.valid) res.failures.push("download: the package is not signed with an Apple-issued certificate");
          if (s.team !== r.team_id) res.failures.push(`download: package signed by Team ID ${s.team ?? "none"}, the recipe says ${r.team_id}`);
          if (!s.notarized) res.failures.push(`download: the package is not notarised (spctl: ${s.gatekeeper})`);
        }
        if (s.authority) res.notes.push(`download: ${s.authority}`);
        const expanded = join(work, "pkg");
        run("/usr/sbin/pkgutil", ["--expand-full", payload.pkg, expanded]);
        if (r.install.receipt !== undefined) {
          // A tool: its receipt and its program in the payload, checked before the package may run as root.
          const t = packageTool(expanded, r);
          if ("error" in t) res.failures.push(`download: ${t.error}`);
          else {
            const version = readerVersion(r, t.receipt.version);
            res.appVersion = t.receipt.version;
            res.notes.push(`download: receipt ${t.receipt.id} version ${t.receipt.version}, installed at ${t.receipt.location}`);
            if (res.version && !sameVersion(res.version, version)) res.failures.push(`download: the source says version ${res.version}, the package receipt says ${t.receipt.version}; a reader compares these and would never see the tool as up to date`);
            if (!readerComparable(r, version)) res.failures.push(`download: the receipt's version ${notReaderComparable(r, version)}`);
            if (res.version && !readerComparable(r, res.version)) res.failures.push(`the source's version ${notReaderComparable(r, res.version)}`);
            const sig = toolSignature(r, t.binary);
            if (!sig.ok) res.failures.push(`package payload: ${r.install.binary} does not meet the tool's requirement (identifier ${sig.identifier}, Team ID ${sig.team}; codesign: ${sig.detail})`);
            else res.notes.push(`package payload: ${r.install.binary} signed with identifier ${sig.identifier}, Team ID ${sig.team}`);
            tool = t.binary;
          }
        } else {
          const idOf = (a: string) => plistValue(join(a, "Contents/Info.plist"), "CFBundleIdentifier");
          const bundleName = r.install.bundle === undefined ? null : basename(r.install.bundle);
          const inPackage = r.install.bundle === undefined ? null : packageBundle(expanded, r.install.bundle, r.bundle_id, idOf);
          const bundles = inPackage?.bundles ?? [];
          const found = inPackage !== null ? (bundles.length === 1 ? { app: bundles[0]!, location: inPackage.location } : null) : packageApp(expanded, r.bundle_id, idOf);
          const exe = found && bundleName === null ? packedApp(found.app) : null;
          if (bundleName !== null && bundles.length > 1) res.failures.push(`download: ${bundles.length} folders named ${bundleName} with bundle ID ${r.bundle_id} in the package; a reader checks exactly one`);
          else if (bundleName !== null && !found) res.failures.push(`download: no bundle ${bundleName} with bundle ID ${r.bundle_id} in the package, outside other bundles, and no package payload that is that bundle with install-location ${r.install.bundle}`);
          else if (!found) res.failures.push(`download: no app with bundle ID ${r.bundle_id} in the package`);
          else if (exe) {
            // Only a bundle ID to check here: the code and its signature exist once the package's scripts ran.
            packed = true;
            res.notes.push(`download: the app in the package has no ${exe} yet; the package's scripts unpack it on install, so its signature, version and MDM facts come from the installed app`);
            if (!o.install) res.failures.push("a package whose app is packed is only checked with the install test: the app's code exists only after the package's scripts ran");
          } else {
            if (found.location) res.notes.push(`download: the package payload is the ${bundleName === null ? "app" : "bundle"} itself (package install-location ${found.location})`);
            checkApp(r, found.app, res, "package payload");
            looked = { app: found.app, payload: expanded };
          }
        }
      }
    }

    const label = r.sources.installomator;
    if (label) {
      const team = /^[A-Za-z0-9._-]+$/.test(label) ? await labelTeam(label) : null;
      if (!team) res.flags.push(`Installomator label ${label} not found, or it has no fixed expectedTeamID`);
      else if (team !== r.team_id) res.flags.push(`Installomator label ${label} expects Team ID ${team}, the recipe says ${r.team_id}`);
    }

    for (const p of [...(r.uninstall?.remove ?? []), ...(r.uninstall?.remove_user_data ?? [])]) {
      if (!ownPath(r, p)) res.flags.push(`uninstall path does not look like this app's own: ${p}`);
    }

    const facts = () => {
    // Only an app that passed every check is read: facts about an app that is not the recipe's are worth nothing.
    if (o.mdm && tool !== null) {
      res.mdm = { id, status: "failed", reason: "inspect-failed" };
      res.notes.push("MDM facts: not read for command-line tools yet");
    } else if (o.mdm) {
      if (res.failures.length || !looked) res.mdm = { id, status: "failed", reason: "not-verified" };
      else {
        try {
          res.mdm = inspect(looked.app, r, { payload: looked.payload, version: res.appVersion ?? res.version, sha256: res.sha256 });
        } catch (e) {
          const why = (e as Error).message;
          res.mdm = { id, status: "failed", reason: why.startsWith("requirement:") ? "requirement-refused" : "inspect-failed" };
          res.notes.push(`MDM facts: ${why}`);
        }
      }
    }

    // The icon, like the MDM facts, only of an app that passed every check: an icon of another app would be shown as this one.
    if (o.icons) {
      const iconOf = tool ?? looked?.app;
      if (res.failures.length || !iconOf) res.icons = "failed";
      else {
        mkdirSync(o.icons, { recursive: true });
        run("/usr/bin/swift", [join(ROOT, "tools/icon.swift"), iconOf, join(o.icons, id)]);
        for (const size of [512, 128] as const) checkIcon(readFileSync(join(o.icons, `${id}-${size}.avif`)), size, `${id}-${size}.avif`);
        res.icons = "written";
      }
    }
    };

    if (payload.installer || packed) {
      // The app is only there once the installer ran: its facts and icon are read from the installed app, before removal.
      if (o.install && res.failures.length === 0)
        installTest(r, payload, res, packed, (target) => {
          looked = { app: target };
          facts();
        });
      else res.install = o.install ? "skipped" : res.install;
      if (res.install !== "passed") facts();
    } else {
      facts();
      if (o.install) {
        if (res.failures.length === 0) tool !== null ? toolInstallTest(r, payload.pkg!, res) : installTest(r, payload, res, false);
        else res.install = "skipped";
      }
    }
  } catch (e) {
    res.failures.push((e as Error).message);
    if (o.install && res.install === "not run") res.install = "failed";
    if (o.mdm && !res.mdm) res.mdm = { id, status: "failed", reason: res.sha256 ? "not-verified" : "download-failed" };
    if (o.icons && res.icons !== "written") {
      res.icons = "failed";
      for (const size of [512, 128]) rmSync(join(o.icons, `${id}-${size}.avif`), { force: true });
    }
  } finally {
    disk?.detach();
    rmSync(work, { recursive: true, force: true });
  }
  // A new app must be maintained (docs/app-policy.md): a version signed long ago asks a person to check that the vendor still supports it.
  const quiet = o.base && !baseRecipe(o.base, id) ? quietFlag(res.signedAt, new Date()) : null;
  if (quiet) res.flags.push(quiet);
  try {
    applyAccepted(res, readAccepted(ROOT, id));
  } catch (e) {
    res.failures.push((e as Error).message);
  }
  return res;
}

/** Days after which the newest version of a new app counts as quiet: the "It is maintained" rule of docs/app-policy.md. */
export const QUIET_DAYS = 180;

/** The flag for a new app whose newest version was signed more than QUIET_DAYS ago, or null. Without a signing time there is nothing to go by. */
export function quietFlag(signedAt: string | null, now: Date): string | null {
  const t = signedAt === null ? NaN : Date.parse(signedAt);
  if (Number.isNaN(t)) return null;
  const days = Math.floor((now.getTime() - t) / 86_400_000);
  if (days <= QUIET_DAYS) return null;
  return `the newest version was signed ${days} days ago (${signedAt!.slice(0, 10)}); check that the vendor still supports the app before it is added`;
}

export function report(results: Result[], o: { install: boolean; system: string }): string {
  const icon = (r: Result) => (r.failures.length ? "❌" : r.flags.length ? "⚠️" : "✅");
  const lines = [
    "## Recipe check",
    "",
    `Downloaded from the vendor and checked on ${o.system}.${o.install ? " Install and uninstall test only for recipes without failures." : ""}`,
    "",
    "| | Recipe | Version | Download | SHA-256 | Install test |",
    "| --- | --- | --- | --- | --- | --- |",
    ...results.map((r) => `| ${icon(r)} | \`${r.id}\` | ${r.appVersion ?? r.version ?? "?"} | ${r.url ? new URL(r.url).hostname : "?"} | \`${r.sha256?.slice(0, 12) ?? "?"}\` | ${r.install} |`),
    "",
  ];
  for (const r of results) {
    if (!r.failures.length && !r.flags.length && !r.accepted?.length) continue;
    lines.push(`### ${icon(r)} \`${r.id}\``, "");
    for (const f of r.failures) lines.push(`- **Fails:** ${f}`);
    for (const f of r.flags) lines.push(`- **Needs a person:** ${f}`);
    for (const a of r.accepted ?? []) {
      const pr = a.pull_request !== undefined ? `, pull request #${a.pull_request}` : "";
      const what = a.finding === "discontinued" ? "Homebrew marks the app as stopped" : `${a.where}: the signature is valid but fails codesign --strict (${a.kinds.join("; ")}; ${a.files.length} ${a.files.length === 1 ? "place" : "places"} in the app)`;
      lines.push(`- **Accepted before:** ${what}. ${/[.!?]$/.test(a.reason) ? a.reason : `${a.reason}.`} Accepted by \`${a.accepted_by}\` on ${a.accepted_on}${pr}, in \`accepted/${r.id}.yaml\`.`);
    }
    for (const n of r.notes) lines.push(`- ${n}`);
    lines.push("");
  }
  const failed = results.some((r) => r.failures.length);
  const flagged = results.some((r) => r.flags.length);
  if (failed) lines.push("Fix the points marked ❌ first; the check fails until they are solved.");
  if (flagged) lines.push("A person has to look at the points marked ⚠️ before this can be merged.");
  if (!failed && !flagged) lines.push("Nothing for a person to look at.");
  return lines.join("\n") + "\n";
}

/** Whether the recipe `id` in `root` lacks one of its two icons (--icons-missing renders only those). */
export function lacksIcons(root: string, id: string): boolean {
  return [512, 128].some((size) => !existsSync(join(root, "icons", `${id}-${size}.avif`)));
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let base: string | null = null;
  let install = false;
  let md: string | null = null;
  let json: string | null = null;
  let mdmDir: string | null = null;
  let iconDir: string | null = null;
  let iconsMissingOnly = false;
  const ids: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--base") base = argv[++i] ?? null;
    else if (a === "--install") install = true;
    else if (a === "--report") md = argv[++i] ?? null;
    else if (a === "--json") json = argv[++i] ?? null;
    else if (a === "--mdm") mdmDir = argv[++i] ?? null;
    else if (a === "--icons") iconDir = argv[++i] ?? null;
    else if (a === "--icons-missing") {
      iconDir = argv[++i] ?? null;
      iconsMissingOnly = true;
    }
    else ids.push(a);
  }
  if (ids.length === 0) {
    console.log("no recipes to check");
    return;
  }
  const results: Result[] = [];
  for (const id of ids) {
    console.log(`::group::${id}`);
    const icons = iconDir && (!iconsMissingOnly || lacksIcons(ROOT, id));
    const r = await verify(id, { base, install, mdm: mdmDir !== null, ...(icons ? { icons: iconDir! } : {}) });
    if (mdmDir && r.mdm) {
      mkdirSync(mdmDir, { recursive: true });
      writeFileSync(join(mdmDir, `${id}.json`), JSON.stringify(r.mdm, null, 2) + "\n");
      const reason = withholdReason(r.failures);
      const version = r.version ?? r.appVersion;
      if (reason && version) writeFileSync(join(mdmDir, `${id}.withhold.json`), JSON.stringify({ id, version, reason }, null, 2) + "\n");
    }
    console.log(JSON.stringify(r, null, 2));
    console.log("::endgroup::");
    results.push(r);
  }
  console.log(`Gatekeeper: ${both("/usr/sbin/spctl", ["--status"]).trim()}`);
  const system = `macOS ${run("/usr/bin/sw_vers", ["-productVersion"], { ok: true }).trim()} (${run("/usr/bin/uname", ["-m"], { ok: true }).trim()})`;
  const text = report(results, { install, system });
  console.log(text);
  if (md) writeFileSync(md, text);
  if (json) writeFileSync(json, JSON.stringify({ results, flagged: results.some((r) => r.flags.length), failed: results.some((r) => r.failures.length) }, null, 2));
  if (results.some((r) => r.failures.length)) process.exitCode = 1;
}

if (import.meta.main) await main();
