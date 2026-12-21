// versions.json (oar.versions.v1): the latest version of every app in the catalog, as this repository's own check saw it.
//
// A client Mac never downloads an app only to learn its version. Most recipes name a small source the Mac reads itself
// (version_from github, sparkle, json, electron, redirect). For the rest (version_from extract) this repository's CI
// downloads the app, checks it like any recipe check (bundle ID, Team ID, notarisation) and publishes the version the
// app itself says, in a file of its own that is signed like recipes.json. The recipes a Mac reads itself are listed in
// the same file, checked the same way: the link their source named, the version the app says and the SHA-256 of that
// file, so one signed file names the current version and file of every app. A Mac still reads those sources itself;
// their entries are for showing and reporting. An entry's link is always one its recipe's source can name (fitsRecipe).
// For extract an entry is something to show: the latest
// version CI saw. A reader never installs because of it; an install downloads the recipe's own link, checks it and
// reads the version from the app. Each entry names the SHA-256 of the file CI checked and, when the vendor's server
// gives them, the size, Last-Modified and strong ETag of a HEAD request, so a reader can tell whether the server still
// serves that file. A server that gives none of them still gets an entry.
//
// Two dates say how old a version is, each only when it is known. `app_signed_at` is when the vendor signed the app, by
// Apple's timestamp in the app's signature: the nearest thing to a release date that the file itself proves. `first_seen`
// is the time of the build in which this catalog first published this version of the app. Only assemble sets it, never
// the step that opens vendor files, and it stays with the entry for as long as the version does. `last_seen` is the
// time of the last build that confirmed the entry: this build, unless the download could not be reached or checked.
//
// For some apps the download link itself changes with every version and only a page of the vendor names it
// (version_from page). The recipe then holds a link pattern and the page; CI finds the link on the page (findLink) and
// the entry carries it. That is the one thing an entry says beyond a version: which file on the recipe's own server,
// within the recipe's pattern. A Mac refuses a link that does not fit the pattern of its recipe.
//
// Three steps, so that the macOS runner only starts when a file changed, and the step that opens vendor files never
// has the signing key:
//
//   node tools/versions.ts plan --previous <versions.json> --out <plan.json>
//       Linux. Per recipe the link it downloads from now (sourceLink) and one HEAD of it, a few vendors at a time. An
//       entry of the published versions.json that still matches is kept; the other recipes go on the todo list, of the
//       apps that have no published entry at all only NEW_PER_RUN per run (extract and page recipes always). A few kept entries without app_signed_at go back on it too (SIGNED_AT_PER_RUN), to read when the app was signed. When the HEAD cannot show that (only the Last-Modified moved, as vendors and
//       CDNs do without changing the file, or the server gives neither a Last-Modified nor an ETag), plan reads
//       the version from the file here (tools/measure.ts: a few kilobytes of a zip or pkg, a whole dmg): the same
//       version was already checked on macOS, so the entry is kept with what the HEAD says now. Writes {keep, todo, seen}, and todo=<ids> to $GITHUB_OUTPUT. `seen` is what the published file said of
//       every recipe that is not kept (version and first_seen), so that the same version keeps its first_seen, also
//       when its download is away for a build or more: assemble writes the lines that got no entry into the file.
//       `stale` holds the published entries of the extract recipes that are not kept, for assemble to fall back on.
//   node tools/versions.ts extract --out <extracted.json> <recipe id>...
//       macOS. Downloads and checks each app (tools/verify.ts, never installs) and writes {entries}.
//   node tools/versions.ts assemble [--plan <plan.json>] [--extracted <extracted.json or a directory of them>]
//                                   [--previous <versions.json> [--previous-sig <sig>]] [--dist dist]
//       Next to the key. Merges both, keeps only what passes checkVersions and always writes dist/versions.json,
//       with the sequence of the recipes.json of the same build.
//
// A vendor problem (HEAD fails, the page gives no link, the download does not verify) is a warning and never fails the
// run. The published entry stays as the last build that confirmed it left it, and its last_seen says how old that is
// (the plan's `stale`). For version_from page that keeps the app installable: the entry names the link and the SHA-256
// of a file this catalog checked, and a Mac installs nothing else by it. Only an entry that no longer fits its recipe
// goes; what the file said of its version stays in the file's `seen`, which only the next plan reads.
// An entry of the published file that no longer fits its recipe (the recipe changed since) is only a notice: the
// recipe is planned again as if it had no entry, and nothing needs fixing.
// checkVersions() is the one place that decides what may be in the file: a version number of limited length and a
// description of one file that the recipe's own source can name, and nothing else.
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { record, startApp } from "./stats.ts";
import { buildSplit, checkRecipe, comparableVersion, notReaderComparable, VERSION_RE, fillPattern, findLink, findVersion, fitsPattern, folderVersion, newestLink, notComparable, type Recipe } from "./recipe.ts";
import { buildLink, ciOverride, type CiOverride } from "./ci-overrides.ts";

const ROOT = resolve(import.meta.dirname, "..");
export const VERSIONS_FILE = "versions.json";
const USER_AGENT = "oar-catalog-versions";
/**
 * The workflow's read-only token, for a `page` recipe whose page is the GitHub API: without it every runner shares the
 * 60 requests an hour that GitHub allows an IP address, and the page answers 403. Only the plan step gets it; the
 * extract step, which opens vendor files, never does and reads such a page without it. Read once and removed from the
 * environment at once, so that nothing this process starts inherits it.
 */
const GITHUB_API_TOKEN = process.env.OAR_GITHUB_API_TOKEN || undefined;
delete process.env.OAR_GITHUB_API_TOKEN;
const MAX_ENTRIES = 5000;
/** No input of assemble is ever larger than this; anything bigger is not read at all. */
const MAX_INPUT = 2 * 1024 * 1024;
/** Readers may refuse a versions.json larger than this, so none is written. */
export const MAX_VERSIONS_BYTES = 2 * 1024 * 1024;
/** A vendor's page is read up to this size, and no further. */
const MAX_PAGE = 2 * 1024 * 1024;
/** How often a HEAD or a page read is tried again after a network-level failure, and how long it waits first. */
const NET_RETRIES = 2;
const NET_RETRY_DELAY = 3_000;

/**
 * Every entry has these; `size`, `last_modified` and `etag` only when the vendor's server gave them, `app_signed_at` only
 * when the app's signature names it, and `first_seen` only when this catalog saw the version arrive. There is no hash of
 * the file: a reader trusts the developer's signature on the download, never a hash from this catalog.
 */
export const ENTRY_KEYS = ["id", "version", "download"] as const;
export const OPTIONAL_KEYS = ["size", "last_modified", "etag", "app_signed_at", "first_seen", "last_seen"] as const;
const DATE_KEYS = ["app_signed_at", "first_seen", "last_seen"] as const;
export const FILE_KEYS = ["schema", "catalog", "sequence", "generated_at", "versions"] as const;
export { VERSION_RE };
const TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const CATALOG_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** A strong ETag: printable ASCII without spaces, at most 200 characters. A weak one (W/) names no exact bytes. */
const ETAG_RE = /^(?!W\/)[\x21-\x7e]{1,200}$/;

export interface VersionEntry {
  id: string;
  /** What the app itself says under the recipe's version_key. */
  version: string;
  /** The recipe's install.download; with version_from page the link CI found, which fits that pattern. */
  download: string;
  /** What a HEAD request said about the file CI checked, when the server said it. */
  size?: number;
  last_modified?: string;
  etag?: string;
  /** When the vendor signed the app, by Apple's timestamp in its signature. */
  app_signed_at?: string;
  /** The generated_at of the build in which this catalog first published this version of the app. */
  first_seen?: string;
  /**
   * The generated_at of the last build that confirmed this entry: its download was reached and is still this file.
   * The same as the file's generated_at, unless the download could not be reached or checked since: then the entry is
   * the last one that was confirmed, and this says how old that is.
   */
  last_seen?: string;
}

export interface VersionsFile {
  schema: "oar.versions.v1";
  catalog: string;
  sequence: number;
  generated_at: string;
  versions: VersionEntry[];
  /**
   * Only when there is something to remember: the version this catalog last published for a recipe that has no entry
   * now (its download could not be reached or checked), and since when. It is the file's memory for `first_seen`, so
   * that the same version does not count as new when its entry comes back. A reader has no use for it.
   */
  seen?: Seen[];
}

export class VersionsError extends Error {}
/**
 * An entry that belongs to no recipe as the recipes are now: the recipe is gone, no longer version_from extract or
 * page, or downloads from elsewhere. In a file that was signed for older recipes this is what a recipe change looks
 * like, not a problem.
 */
export class RecipeChangedError extends VersionsError {}

/** A warning; with "notice" only something to know, which the workflow shows but opens no issue for. */
export type Warn = (m: string, level?: "notice") => void;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const exactKeys = (o: Record<string, unknown>, keys: readonly string[], optional: readonly string[] = []) =>
  keys.every((k) => Object.hasOwn(o, k)) && Object.keys(o).every((k) => keys.includes(k) || optional.includes(k));
const iso = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, "Z");
/** A real moment in exactly this form: 2026-02-30 and 2026-13-01 are refused too. */
const utcTime = (v: unknown): v is string => typeof v === "string" && TIME_RE.test(v) && !Number.isNaN(Date.parse(v)) && iso(new Date(v)) === v;
const isPage = (r: Recipe) => typeof r.install.version_from === "object" && r.install.version_from.type === "page";
/** version_from extract and page: the recipes whose version a Mac cannot learn from the vendor, only from versions.json. */
const isExtract = (r: Recipe) => isPage(r) || (typeof r.install.version_from === "object" && r.install.version_from.type === "extract");
/**
 * The recipes versions.json speaks for: every recipe that names a source for its version. For extract and page it is
 * where a Mac learns the version; for the others (github, sparkle, json, electron, redirect) it says what this
 * catalog's own check saw at the vendor, so one signed file names the current version and file of every app.
 */
const isListed = (r: Recipe) => typeof r.install.version_from === "object";

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** No link in an entry is longer than this. */
const MAX_LINK = 2000;

/**
 * Whether `download` is a link the recipe's own source can name. This is all that binds an entry's link to its recipe,
 * so it is as tight as the recipe allows:
 *   a fixed install.download        exactly that link
 *   page                            a link that fits the recipe's pattern
 *   github                          a file of a release of the recipe's repository, named as the recipe's asset
 *   electron                        a file with the recipe's format in the update file's own folder
 *   sparkle without a download,     any https link: the vendor's feed names it and nothing in the recipe bounds it.
 *   json with a download path       A Mac reads that feed itself and never takes this link from versions.json.
 */
export function fitsRecipe(r: Recipe, download: unknown): download is string {
  if (typeof download !== "string" || download.length > MAX_LINK) return false;
  const vf = r.install.version_from;
  if (typeof vf !== "object") return false;
  if (vf.type === "page") return fitsPattern(r.install.download!, download);
  if (r.install.download !== undefined) return download === r.install.download;
  if (vf.type === "github") {
    const file = vf.asset.split("*").map(escapeRe).join("[A-Za-z0-9._+() -]{1,60}");
    return new RegExp(`^${escapeRe(`https://github.com/${vf.repo}/releases/download/`)}[A-Za-z0-9][A-Za-z0-9._@%+-]{0,119}/${file}$`).test(download);
  }
  let url: URL;
  try {
    url = new URL(download);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password) return false;
  if (vf.type === "electron") {
    const feed = new URL(vf.feed);
    const folder = feed.pathname.slice(0, feed.pathname.lastIndexOf("/") + 1);
    const name = url.pathname.slice(folder.length);
    return url.host === feed.host && url.pathname.startsWith(folder) && !url.search && !url.hash && name.length > 0 && !name.includes("/") && name.endsWith(`.${r.install.format}`);
  }
  return true;
}

/**
 * Whether an entry says enough to recognise its file again from a HEAD: a size and a Last-Modified (which then decide),
 * or else a strong ETag.
 */
export const isBound = (e: { size?: number; last_modified?: string; etag?: string }) => (e.size !== undefined && e.last_modified !== undefined) || e.etag !== undefined;

/**
 * One entry, or a VersionsError that says what is wrong with it. Returns a new object with only the known fields, in a
 * fixed order: nothing of the input object itself ever reaches the file.
 */
export function checkEntry(e: unknown, recipes: Recipe[]): VersionEntry {
  if (!isObj(e)) throw new VersionsError("an entry is not an object");
  const id = typeof e.id === "string" ? e.id.slice(0, 40) : "?";
  const bad = (why: string) => new VersionsError(`${JSON.stringify(id)}: ${why}`);
  if (!exactKeys(e, ENTRY_KEYS, OPTIONAL_KEYS)) throw bad(`must have ${ENTRY_KEYS.join(", ")}, may have ${OPTIONAL_KEYS.join(", ")}, and nothing else`);
  const r = recipes.find((x) => x.id === e.id);
  const changed = (why: string) => new RecipeChangedError(`${JSON.stringify(id)}: ${why}`);
  if (!r || !isListed(r)) throw changed("not a recipe that names a source for its version");
  if (typeof e.version !== "string" || !VERSION_RE.test(e.version)) throw bad("version is not a version number of at most 60 characters");
  // A reader puts versions in order by numbers only: an entry it cannot compare would tell a Mac nothing.
  if (!comparableVersion(e.version)) throw bad(`version ${notComparable(e.version)}; set the recipe's version_key or version_from so that the app gives one`);
  if (r.version_build === "suffix" && buildSplit(e.version) === null) throw bad(`version ${notReaderComparable(r, e.version)}`);
  if (!fitsRecipe(r, e.download)) throw changed(isPage(r) ? "download does not fit the pattern in the recipe's install.download" : r.install.download !== undefined ? "download is not the recipe's install.download" : "download is not a link the recipe's source can name");
  if (Object.hasOwn(e, "size") && (typeof e.size !== "number" || !Number.isSafeInteger(e.size) || e.size <= 0)) throw bad("size is not a positive whole number");
  if (Object.hasOwn(e, "last_modified") && !utcTime(e.last_modified)) throw bad("last_modified is not YYYY-MM-DDTHH:MM:SSZ");
  if (Object.hasOwn(e, "etag") && (typeof e.etag !== "string" || !ETAG_RE.test(e.etag))) throw bad("etag is not a strong ETag of at most 200 characters");
  for (const k of DATE_KEYS) if (Object.hasOwn(e, k) && !utcTime(e[k])) throw bad(`${k} is not YYYY-MM-DDTHH:MM:SSZ`);
  return {
    id: r.id,
    version: e.version,
    download: e.download as string,
    ...(Object.hasOwn(e, "size") && { size: e.size as number }),
    ...(Object.hasOwn(e, "last_modified") && { last_modified: e.last_modified as string }),
    ...(Object.hasOwn(e, "etag") && { etag: e.etag as string }),
    ...(Object.hasOwn(e, "app_signed_at") && { app_signed_at: e.app_signed_at as string }),
    ...(Object.hasOwn(e, "first_seen") && { first_seen: e.first_seen as string }),
    ...(Object.hasOwn(e, "last_seen") && { last_seen: e.last_seen as string }),
  };
}

/** Throws a VersionsError when `doc` is not exactly a versions file for these recipes; returns it, rebuilt, otherwise. */
export function checkVersions(doc: unknown, recipes: Recipe[]): VersionsFile {
  if (!isObj(doc) || doc.schema !== "oar.versions.v1") throw new VersionsError("not an oar.versions.v1 file");
  if (!exactKeys(doc, FILE_KEYS, ["seen"])) throw new VersionsError(`must have ${FILE_KEYS.join(", ")}, may have seen, and nothing else`);
  if (typeof doc.catalog !== "string" || !CATALOG_RE.test(doc.catalog)) throw new VersionsError("catalog is not a catalog name");
  if (typeof doc.sequence !== "number" || !Number.isSafeInteger(doc.sequence) || doc.sequence <= 0) throw new VersionsError("sequence is not a positive whole number");
  if (!utcTime(doc.generated_at)) throw new VersionsError("generated_at is not YYYY-MM-DDTHH:MM:SSZ");
  if (!Array.isArray(doc.versions) || doc.versions.length > MAX_ENTRIES) throw new VersionsError(`versions is not a list of at most ${MAX_ENTRIES} entries`);
  const seen = new Set<string>();
  const versions = doc.versions.map((e) => {
    const entry = checkEntry(e, recipes);
    // Nothing is signed or seen after the build that says so. (The form is fixed, so the texts compare as times.)
    for (const k of DATE_KEYS) if (entry[k] !== undefined && entry[k] > (doc.generated_at as string)) throw new VersionsError(`"${entry.id}": ${k} is later than generated_at`);
    if (seen.has(entry.id)) throw new VersionsError(`"${entry.id}": more than one entry`);
    seen.add(entry.id);
    return entry;
  });
  const file: VersionsFile = { schema: "oar.versions.v1", catalog: doc.catalog, sequence: doc.sequence, generated_at: doc.generated_at, versions };
  if (Object.hasOwn(doc, "seen")) {
    // What is remembered is as strict as an entry: a line per recipe that could have an entry and has none.
    if (!Array.isArray(doc.seen) || doc.seen.length === 0 || doc.seen.length > MAX_ENTRIES) throw new VersionsError(`seen is not a list of 1 to ${MAX_ENTRIES} lines`);
    const lines = doc.seen.map((s) => {
      if (!isObj(s) || typeof s.id !== "string") throw new VersionsError("seen: a line without an id");
      const bad = (why: string) => new VersionsError(`seen "${s.id.slice(0, 40)}": ${why}`);
      if (!exactKeys(s, ["id", "version"], ["first_seen"])) throw bad("must have id and version, may have first_seen, and nothing else");
      const r = recipes.find((x) => x.id === s.id);
      if (!r || !isListed(r)) throw bad("not a recipe that names a source for its version");
      if (seen.has(s.id)) throw bad("has an entry, or more than one line");
      seen.add(s.id);
      if (typeof s.version !== "string" || !VERSION_RE.test(s.version)) throw bad("version is not a version number of at most 60 characters");
      if (Object.hasOwn(s, "first_seen") && (!utcTime(s.first_seen) || s.first_seen > (doc.generated_at as string))) throw bad("first_seen is not a time before generated_at");
      return { id: s.id, version: s.version, ...(utcTime(s.first_seen) && { first_seen: s.first_seen }) };
    });
    file.seen = lines;
  }
  return file;
}

/**
 * The versions.json in `dist`, checked against the recipes.json next to it: every entry belongs to a recipe in it, the
 * catalog is the same, and it is not older than that recipes.json. Signing and the signature check both use it.
 */
export function checkVersionsIn(dist: string, o: { sameBuild?: boolean } = {}): VersionsFile {
  const recipes = JSON.parse(readFileSync(join(dist, "recipes.json"), "utf8")) as { catalog: string; sequence: number; generated_at: string; recipes: Recipe[] };
  const doc = checkVersions(JSON.parse(readFileSync(join(dist, VERSIONS_FILE), "utf8")), recipes.recipes);
  if (doc.catalog !== recipes.catalog) throw new VersionsError("catalog differs from recipes.json");
  // A build gives both files the same sequence and time. Published, versions.json may be the newer of the two: a
  // recipes.json that says nothing new is not published again (publish.yml), so that Macs need not fetch it again.
  // What is signed is always one build (`sameBuild`): there the two must be exactly the same.
  for (const k of ["sequence", "generated_at"] as const) {
    if (o.sameBuild && doc[k] !== recipes[k]) throw new VersionsError(`${k} differs from recipes.json`);
    if (doc[k] < recipes[k]) throw new VersionsError(`${k} is older than that of recipes.json`);
  }
  return doc;
}

/** The entries of an untrusted list that pass the check, one per recipe (the first wins), with a warning for each of the rest. */
export function validEntries(list: unknown, recipes: Recipe[], warn: Warn, from: string, o: { recipesChanged?: boolean } = {}): VersionEntry[] {
  if (list === undefined) return [];
  if (!Array.isArray(list)) {
    warn(`${from}: not a list, ignored`);
    return [];
  }
  const out = new Map<string, VersionEntry>();
  // Never more work than a full file could ask for, whatever the input holds.
  for (const e of list.slice(0, MAX_ENTRIES)) {
    try {
      const entry = checkEntry(e, recipes);
      if (out.has(entry.id)) warn(`${from}: "${entry.id}": more than one entry, the first is used`);
      else out.set(entry.id, entry);
    } catch (err) {
      // With `recipesChanged` the list was signed for the recipes of an earlier build: an entry that no longer fits its
      // recipe is the result of a change in this repository, and the recipe is planned as if it had no entry.
      if (o.recipesChanged && err instanceof RecipeChangedError) warn(`${from}: left out ${err.message}; the recipe changed since that file was published`, "notice");
      else warn(`${from}: dropped ${(err as Error).message}`);
    }
  }
  if (list.length > MAX_ENTRIES) warn(`${from}: more than ${MAX_ENTRIES} entries, the rest is ignored`);
  return [...out.values()];
}

/**
 * A failure below HTTP: no connection, a reset, DNS, TLS, a timeout or a body cut off halfway. Another try may not hit
 * it, for instance because a mirror redirector hands out another mirror. Everything else that head and page throw (an
 * HTTP status, a non-https hop, a missing header) is a fact about the answer and is never tried again.
 */
class NetworkError extends Error {}

function netError(e: unknown, url: string): Error {
  const err = e as Error & { cause?: { code?: unknown; message?: unknown } };
  let host = "?";
  try {
    host = new URL(url).host;
  } catch {}
  if (err?.name === "TimeoutError") return new NetworkError(`no answer in time from ${host}`);
  if (err instanceof TypeError && (err.message === "fetch failed" || err.message === "terminated")) {
    const c = err.cause;
    const why = typeof c?.code === "string" ? c.code : typeof c?.message === "string" ? c.message : "";
    return new NetworkError(`${err.message} (${why ? `${why.slice(0, 80)} at ` : ""}${host})`);
  }
  return err instanceof Error ? err : new Error(String(e));
}

/** fetchFn, with a network-level failure turned into a NetworkError that names the cause and the host. */
async function send(fetchFn: typeof fetch, url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetchFn(url, init);
  } catch (e) {
    throw netError(e, url);
  }
}

export interface RetryOptions {
  retries?: number;
  /** Waits before the next try; injected so the tests do not sleep. */
  sleep?: (ms: number) => Promise<void>;
}

/** Runs `f` again from the start after a NetworkError, at most `retries` times, waiting a little longer each time. */
async function retrying<T>(f: () => Promise<T>, o: RetryOptions): Promise<T> {
  const retries = o.retries ?? NET_RETRIES;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  for (let attempt = 0; ; attempt++) {
    try {
      return await f();
    } catch (e) {
      if (!(e instanceof NetworkError) || attempt >= retries) throw e;
      await sleep(NET_RETRY_DELAY * (attempt + 1));
    }
  }
}

export interface Head {
  /** Where the URL ends up after its redirects. */
  finalUrl: string;
  /** Content-Length of the file itself; undefined when the server gives none, or only that of a compressed copy. */
  size?: number;
  /** Last-Modified as YYYY-MM-DDTHH:MM:SSZ, when the server gives one. */
  lastModified?: string;
  /** A strong ETag, when the server gives one. */
  etag?: string;
}

/**
 * A HEAD request that follows redirects itself, so every hop is checked to be https. What it returns describes the
 * file behind a "latest" URL without downloading it, as far as the server tells: a Content-Length, a Last-Modified and
 * a strong ETag are each optional. It asks for the file as it is (Accept-Encoding: identity): some vendors otherwise
 * answer with the size of a compressed copy, which is not the size of the file and differs per client, so such a size
 * is left out. A reader that compares with an entry has to ask the same way. `fetch` is injected so the tests need no
 * network.
 */
export async function head(url: string, o: { userAgent?: string; fetch?: typeof fetch; timeout?: number } & RetryOptions = {}): Promise<Head> {
  return retrying(() => headOnce(url, o), o);
}

async function headOnce(url: string, o: { userAgent?: string; fetch?: typeof fetch; timeout?: number }): Promise<Head> {
  const fetchFn = o.fetch ?? fetch;
  // Some servers refuse HEAD (403, 404, 405, 501) and serve the file all the same: then once more with a GET whose body
  // is never read. Its headers describe the same file a HEAD would have described.
  for (const method of ["HEAD", "GET"] as const) {
    let cur = url;
    let refused = 0;
    for (let hop = 0; hop < 10 && !refused; hop++) {
      if (!cur.startsWith("https://")) throw new Error(hop ? "HEAD redirected to a non-https URL" : "HEAD: not an https URL");
      const res = await send(fetchFn, cur, { method, redirect: "manual", headers: { "User-Agent": o.userAgent ?? USER_AGENT, "Accept-Encoding": "identity" }, signal: AbortSignal.timeout(o.timeout ?? 30_000) });
      await res.body?.cancel().catch(() => {});
      if (res.status >= 300 && res.status < 400) {
        const to = res.headers.get("location");
        if (!to) throw new Error(`HEAD: HTTP ${res.status} without a Location`);
        cur = new URL(to, cur).href;
        continue;
      }
      if (res.ok) return { finalUrl: cur, ...described(res.headers) };
      if (method === "HEAD" && [403, 404, 405, 501].includes(res.status)) refused = res.status;
      else throw new Error(`HEAD: HTTP ${res.status}`);
    }
    if (!refused) throw new Error("HEAD: more than 10 redirects");
  }
  throw new Error("HEAD: no answer");
}

/** Size, Last-Modified and strong ETag of a response, each only when it is usable. */
function described(h: Headers): Omit<Head, "finalUrl"> {
  const out: Omit<Head, "finalUrl"> = {};
  const length = h.get("content-length") ?? "";
  // The size of a compressed copy is not the size of the file.
  if ((h.get("content-encoding") ?? "identity") === "identity" && /^[1-9][0-9]{0,15}$/.test(length)) out.size = Number(length);
  const modified = new Date(h.get("last-modified") ?? "");
  // Some servers give the time of the answer as Last-Modified (Enreach's nginx does, on every request): that is no date
  // of the file, and it would make every two HEADs look like two files. A Last-Modified that is not before the Date of
  // the answer is left out.
  const answered = new Date(h.get("date") ?? "");
  if (!Number.isNaN(modified.getTime()) && (Number.isNaN(answered.getTime()) || modified.getTime() < answered.getTime())) out.lastModified = iso(modified);
  const etag = h.get("etag") ?? "";
  if (ETAG_RE.test(etag)) out.etag = etag;
  return out;
}

/** Whether a HEAD gives both a size and a Last-Modified: then those two describe the file, and an ETag is not used. */
const dated = (h: Omit<Head, "finalUrl">) => h.size !== undefined && h.lastModified !== undefined;

/**
 * The fields of an entry that describe the file, from a HEAD: only what the server gave, the ETag included. With a size
 * and a Last-Modified the ETag is a second way to recognise the same file (sameFile): a CDN whose nodes give two dates
 * for one file (Google Drive's does) keeps the ETag, and one whose nodes give two ETags keeps the date.
 */
const fileFields = (h: Omit<Head, "finalUrl">) => ({
  ...(h.size !== undefined && { size: h.size }),
  ...(h.lastModified !== undefined && { last_modified: h.lastModified }),
  ...(h.etag !== undefined && { etag: h.etag }),
});

/**
 * Whether two HEADs of one link describe the same file: the same size, and the same Last-Modified or the same strong
 * ETag. Without a size and a Last-Modified on both, the ETag alone decides, as it always did.
 */
const sameHead = (a: Omit<Head, "finalUrl">, b: Omit<Head, "finalUrl">) =>
  dated(a) && dated(b) ? a.size === b.size && (a.lastModified === b.lastModified || (a.etag !== undefined && a.etag === b.etag)) : a.size === b.size && a.lastModified === b.lastModified && a.etag === b.etag;

type HeadFn = (url: string) => Promise<Head>;
/**
 * Reads the version from the file itself on Linux, without installing: a few kilobytes by range for a zip or pkg, the
 * whole file for a dmg or a server without ranges (tools/measure.ts). `size` is what the HEAD said, when it did.
 */
export type ReadFn = (r: Recipe, url: string, size: number | undefined) => Promise<{ version: string }>;
/** How long plan may spend reading versions in all; what is left after that goes to the macOS step as before. */
const READ_BUDGET = 15 * 60_000;

/** The link a recipe downloads from right now: install.download, or for version_from page the link on the vendor's page. */
export type LinkFn = (r: Recipe) => Promise<string>;

/**
 * The body of a vendor's page, for version_from page. Follows redirects itself so every hop is https, and stops
 * reading at MAX_PAGE. With `stopAt`, a redirect to a URL it accepts ends there, without fetching that URL: then
 * finalUrl is that URL and the body is empty. `fetch` is injected so the tests need no network.
 */
export async function page(url: string, o: { fetch?: typeof fetch; timeout?: number; stopAt?: (url: string) => boolean; githubToken?: string } & RetryOptions = {}): Promise<{ finalUrl: string; body: string }> {
  return retrying(() => pageOnce(url, o), o);
}

async function pageOnce(url: string, o: { fetch?: typeof fetch; timeout?: number; stopAt?: (url: string) => boolean; githubToken?: string }): Promise<{ finalUrl: string; body: string }> {
  const fetchFn = o.fetch ?? fetch;
  const token = "githubToken" in o ? o.githubToken : GITHUB_API_TOKEN;
  let cur = url;
  for (let hop = 0; hop < 10; hop++) {
    if (!cur.startsWith("https://")) throw new Error(hop ? "page: redirected to a non-https URL" : "page: not an https URL");
    const headers: Record<string, string> = { "User-Agent": USER_AGENT, Accept: "text/html,application/json;q=0.9,*/*;q=0.8" };
    // The token goes to the GitHub API alone, decided per hop: a redirect to any other host never carries it.
    if (token && new URL(cur).hostname === "api.github.com") headers.Authorization = `Bearer ${token}`;
    const res = await send(fetchFn, cur, { redirect: "manual", headers, signal: AbortSignal.timeout(o.timeout ?? 30_000) });
    if (res.status >= 300 && res.status < 400) {
      const to = res.headers.get("location");
      await res.body?.cancel();
      if (!to) throw new Error(`page: HTTP ${res.status} without a Location`);
      cur = new URL(to, cur).href;
      if (cur.startsWith("https://") && o.stopAt?.(cur)) return { finalUrl: cur, body: "" };
      continue;
    }
    if (!res.ok) throw new Error(`page: HTTP ${res.status}`);
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for await (const chunk of res.body ?? []) {
        size += chunk.length;
        if (size > MAX_PAGE) throw new Error(`page: larger than ${MAX_PAGE / (1024 * 1024)} MB`);
        chunks.push(chunk);
      }
    } catch (e) {
      throw netError(e, cur);
    }
    return { finalUrl: cur, body: Buffer.concat(chunks).toString("utf8") };
  }
  throw new Error("page: more than 10 redirects");
}

/**
 * The LinkFn of the real world: the fixed URL, or what the vendor's page says. A page names either the link itself
 * (the first one that fits the recipe's pattern) or, with a `version` mark, only the version: then the link is the
 * pattern with the highest version on the page filled in. A "latest" link that redirects to a link that fits the
 * pattern gives that link: the file itself is never fetched.
 */
export async function currentLink(r: Recipe, o: { fetch?: typeof fetch; githubToken?: string; override?: (id: string) => CiOverride | null } = {}): Promise<string> {
  const vf = r.install.version_from;
  if (typeof vf !== "object" || vf.type !== "page") return r.install.download!;
  const fits = (u: string) => fitsPattern(r.install.download!, u);
  let p = await page(vf.url, { ...o, stopAt: fits });
  if (fits(p.finalUrl)) return p.finalUrl;
  if (vf.folder !== undefined) {
    // One step first: the listing names a folder per release; the newest one is read next.
    const release = folderVersion(p.body, vf.folder);
    if (!release) throw new Error(`page: no folder on ${vf.url} at ${vf.folder}`);
    const folderUrl = new URL(vf.folder.replace("*", release), p.finalUrl).href;
    p = await page(folderUrl, { ...o, stopAt: fits });
    if (fits(p.finalUrl)) return p.finalUrl;
    if (vf.version === undefined) {
      const link = newestLink(p.finalUrl, p.body, r.install.download!);
      if (!link) throw new Error(`page: no link on ${folderUrl} fits ${r.install.download}`);
      return link;
    }
  }
  // A vendor that names its download nowhere: the download_template of ci-overrides/<id>.yaml builds the link from the version (tools/ci-overrides.ts). Without
  // a version mark the page is the version alone (Adobe's current_version.txt: "26.003.22210").
  const template = (o.override ?? ((id: string) => ciOverride(ROOT, id)))(r.id)?.download_template;
  if (template && vf.version === undefined) {
    const version = p.body.trim();
    if (!/^[0-9]+(?:[._-][0-9]+){0,19}$/.test(version)) throw new Error(`page: ${vf.url} is not a version alone`);
    const built = buildLink(template, version);
    if (!built || !fits(built)) throw new Error(`page: version ${version} does not make a link that fits ${r.install.download}`);
    return built;
  }
  if (vf.version !== undefined) {
    const version = findVersion(p.body, vf.version);
    if (!version) throw new Error(`page: no version on ${vf.url} at ${vf.version}`);
    const filled = template ? buildLink(template, version) : fillPattern(r.install.download!, version);
    if (!filled || !fitsPattern(r.install.download!, filled)) throw new Error(`page: version ${version} does not make a link that fits ${r.install.download}`);
    return filled;
  }
  const link = findLink(p.finalUrl, p.body, r.install.download!);
  if (!link) throw new Error(`page: no link on ${vf.url} fits ${r.install.download}`);
  return link;
}

/** How long a vendor's feed may take to name its download. */
const SOURCE_TIMEOUT = 60_000;

/**
 * The link any listed recipe downloads from right now: currentLink for extract and page, and for a recipe whose source
 * a Mac reads itself what that source names, resolved exactly as the recipe check does (resolveDownload in
 * tools/verify.ts). A feed that does not answer in time or drops the connection is tried again like a HEAD; a link the
 * recipe does not allow is an error, so nothing is ever asked of a server the recipe's source could not have named.
 */
export async function sourceLink(r: Recipe, o: { resolve?: (r: Recipe) => Promise<{ url: string }>; timeout?: number } & RetryOptions = {}): Promise<string> {
  const vf = r.install.version_from;
  if (typeof vf !== "object" || vf.type === "extract") return r.install.download!;
  if (vf.type === "page") return currentLink(r);
  const resolve = o.resolve ?? (await import("./verify.ts")).resolveDownload;
  const source = vf.type === "github" ? `https://github.com/${vf.repo}` : vf.type === "json" ? vf.url : vf.type === "redirect" ? r.install.download! : vf.feed;
  const url = await retrying(async () => {
    let timer: NodeJS.Timeout | undefined;
    try {
      const late = new Promise<never>((_, no) => (timer = setTimeout(() => no(Object.assign(new Error("timeout"), { name: "TimeoutError" })), o.timeout ?? SOURCE_TIMEOUT)));
      return (await Promise.race([resolve(r), late])).url;
    } catch (e) {
      throw netError(e, source);
    } finally {
      clearTimeout(timer);
    }
  }, o);
  if (!fitsRecipe(r, url)) throw new Error("the source names a download the recipe does not allow");
  return url;
}

/** At most this many vendors are asked at the same time by plan. */
const PARALLEL = 8;
/**
 * How many apps that have no published entry at all plan sends to the macOS step per run, beyond the extract and page
 * recipes (which always go). When versions.json starts to list hundreds of apps it did not list before, this spreads
 * their first check over a few runs, so a publish run is not held up for hours by one macOS job per 8 of them.
 */
const NEW_PER_RUN = 40;
/**
 * How many kept entries without `app_signed_at` plan sends back to the macOS step per run, to read the signing time
 * the file holds. The macOS step only began reading it at SIGNED_AT_SINCE, so the versions it checked before then were
 * never asked. A version first seen later was read with it, and has none because its signature names none: it is not
 * sent again. A version that still gives none stays in the turn, at this many per run, until a new version replaces it.
 */
const SIGNED_AT_PER_RUN = 10;
const SIGNED_AT_SINCE = "2026-12-10T14:00:00Z";

export interface PlanOptions {
  /** See NEW_PER_RUN. */
  newPerRun?: number;
  /** See SIGNED_AT_PER_RUN; none when not given. */
  signedAtPerRun?: number;
  /** See PARALLEL. */
  parallel?: number;
  /** Whether a recipe is checked at most once a day (`check: daily` in ci-overrides/<id>.yaml); see DAILY. By default the file in this repository decides. */
  checksDaily?: (id: string) => boolean;
}

/**
 * A recipe with `check: daily` in ci-overrides/<id>.yaml is checked at most once a day, to keep the requests to its vendor down: its entry,
 * once confirmed, is not asked about again for this long. It is handed on as a stale entry with the last_seen it has,
 * so the next run after that asks again. A little under a day, so an hourly run checks it once a day and not every
 * other day.
 */
export const DAILY = 23 * 3600_000;

export interface Plan {
  /** Entries of the previous file whose download is still the file they describe. */
  keep: VersionEntry[];
  /** Recipes whose download has to be opened (again). */
  todo: string[];
  /** What the previous file said (as an entry or as a remembered line) of every recipe that is not in `keep`. */
  seen: Seen[];
  /**
   * The published entries of the recipes that are not in `keep`: what the file goes on saying of a recipe when this
   * run gives it no new entry, each with the last build that confirmed it.
   */
  stale: VersionEntry[];
}

/**
 * The version the published file named for a recipe, and since when (nothing when that file did not say). When the
 * file that is opened again turns out to hold the same version, assemble gives the new entry this first_seen.
 */
export interface Seen {
  id: string;
  version: string;
  first_seen?: string;
}

/**
 * Which entries of `previous` (the published versions.json, untrusted and possibly missing or broken) still describe
 * the file behind the download, and which recipes need the macOS step. A HEAD that fails gives neither. An entry is
 * kept as it is when the HEAD shows the same file: the same size and Last-Modified, or (for an entry without both) the
 * same strong ETag. Where size and Last-Modified are there, they decide and an ETag is ignored. Otherwise, with `readFn`, the version is read from the file here when that can still show it is the same version
 * (its size, when both know it, is unchanged): the entry's version keeps it with what the HEAD says now. A failed read
 * or another version puts the recipe on the todo list. Once `readBudget` milliseconds of reading are spent, an entry
 * the HEAD could have recognised goes on the todo list as before; one it never could (the server gives neither a
 * Last-Modified nor an ETag) is kept as it was, with a notice, because for extract an entry is only something to show
 * and the macOS step must not open dozens of files every run. The reading starts at another recipe every run, so none
 * waits for ever. A `sha256` in an entry of a file published before entries lost their hash is read past.
 */
export async function plan(recipes: Recipe[], previous: unknown, headFn: HeadFn, warn: Warn = () => {}, linkFn: LinkFn = async (r) => r.install.download!, readFn?: ReadFn, readBudget = READ_BUDGET, now: () => number = Date.now, o: PlanOptions = {}): Promise<Plan> {
  const readUntil = now() + readBudget;
  const old = validEntries(withoutHash(isObj(previous) ? previous.versions : undefined), recipes, warn, "previous versions.json", { recipesChanged: true });
  const out: Plan = { keep: [], todo: [], seen: [], stale: [] };
  const unreached: string[] = [];
  // An entry from before the file kept last_seen was confirmed by the build that published it.
  const confirmed = isObj(previous) && utcTime(previous.generated_at) ? previous.generated_at : undefined;
  const lastOf = (id: string) => {
    const e = old.find((x) => x.id === id);
    const r = recipes.find((x) => x.id === id);
    if (!e || !r) return undefined;
    const last = e.last_seen ?? confirmed;
    return { ...e, ...(last !== undefined && { last_seen: last }) };
  };
  const toRead: { r: Recipe; entry: VersionEntry; h: Head }[] = [];
  // Asking the vendors is the slow part, so a few are asked at a time; what is decided from the answers is decided in
  // the order of the recipes, so the plan and its warnings do not depend on who answered first.
  // A vendor checked at most once a day (DAILY) whose entry was confirmed within that time is not asked at all.
  const daily = o.checksDaily ?? ((id: string) => ciOverride(ROOT, id)?.check === "daily");
  const waits: string[] = [];
  const listed = recipes
    .filter(isListed)
    .filter((r) => {
      const was = lastOf(r.id);
      const recent = was?.last_seen !== undefined && Date.parse(was.last_seen) <= now() && now() - Date.parse(was.last_seen) < DAILY;
      if (!recent || !daily(r.id)) return true;
      record("plan", r.id, "daily", 0, 0);
      waits.push(r.id);
      return false;
    })
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  const asked: ({ link: string; h: Head } | { error: Error })[] = new Array(listed.length);
  const took: number[] = new Array(listed.length).fill(0);
  let next = 0;
  const worker = async () => {
    while (next < listed.length) {
      const i = next++;
      const t0 = Date.now();
      try {
        const link = await linkFn(listed[i]!);
        asked[i] = { link, h: await headFn(link) };
      } catch (e) {
        asked[i] = { error: e instanceof Error ? e : new Error(String(e)) };
      }
      took[i] = Date.now() - t0;
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(o.parallel ?? PARALLEL, listed.length)) }, worker));
  // Apps of which nothing is published yet and whose version a Mac reads at the vendor itself: only so many per run.
  const fresh: string[] = [];
  for (const [i, r] of listed.entries()) {
    const a = asked[i]!;
    if ("error" in a) {
      const was = lastOf(r.id);
      // A source a Mac reads itself has a check of its own (tools/sources.ts), which warns that a Mac cannot update the
      // app. Here it only means the entry is not confirmed, which is something to know and not a second warning.
      record("plan", r.id, "unreached", 0, took[i]!);
      warn(`${r.id}: ${a.error.message}; ${was ? `the published version (${was.version}${was.last_seen ? `, last confirmed ${was.last_seen}` : ""}) stays` : "no version is published for it"}`, isExtract(r) ? undefined : "notice");
      unreached.push(r.id);
      continue;
    }
    const { link, h } = a;
    const entry = old.find((e) => e.id === r.id);
    const outcome = !entry && !isExtract(r) ? "new" : !entry ? "no-entry" : entry.download !== link ? "new-link" : sameFile(entry, h) ? "kept" : readFn && (entry.size === undefined || h.size === undefined || entry.size === h.size) ? "to-read" : "changed";
    // A recipe whose file is read below gets its line there.
    if (outcome !== "to-read") record("plan", r.id, outcome, 0, took[i]!);
    if (outcome === "new") fresh.push(r.id);
    // A kept entry from before the ETag was kept with a date gets it now, from a HEAD that showed the same file.
    else if (outcome === "kept") out.keep.push(entry!.etag === undefined && h.etag !== undefined && entry!.size !== undefined && entry!.size === h.size && entry!.last_modified === h.lastModified ? { ...entry!, etag: h.etag } : entry!);
    else if (outcome === "to-read") toRead.push({ r, entry: entry!, h });
    else out.todo.push(r.id);
  }
  // Every run starts reading at another recipe (by the run's six-hour slot), so a budget that runs out never leaves the
  // same recipes unconfirmed for ever.
  const start = toRead.length ? Math.floor(now() / (6 * 3600_000)) % toRead.length : 0;
  for (const { r, entry, h } of [...toRead.slice(start), ...toRead.slice(0, start)]) {
    const done = startApp("plan", r.id);
    const same = await sameVersion(r, entry, h, readFn!, readUntil, now, warn);
    done(same === true ? "read-same" : same === "no time" ? "no-time" : "read-other");
    // The same version: only what the server says of the file moves on, the dates of the app stay.
    if (same === true) out.keep.push({ id: entry.id, version: entry.version, download: entry.download, ...fileFields(h), ...appDates(entry) });
    else if (same === "no time" && !recognisable(h)) {
      warn(`${r.id}: no time left to read it on Linux; the published entry (${entry.version}) stays until a later run confirms it`, "notice");
      // Not confirmed, so not kept: it stays as a stale entry, with the last_seen it had.
      unreached.push(r.id);
    } else out.todo.push(r.id);
  }
  // Which of the new ones go this time starts at another one every run (by the run's six-hour slot), so one whose
  // download never passes the check cannot keep the others waiting.
  const newPerRun = o.newPerRun ?? NEW_PER_RUN;
  const first = fresh.length ? Math.floor(now() / (6 * 3600_000)) % fresh.length : 0;
  const turn = [...fresh.slice(first), ...fresh.slice(0, first)];
  out.todo.push(...turn.slice(0, newPerRun));
  if (turn.length > newPerRun) warn(`${turn.length - newPerRun} apps without a published version wait for a later run: at most ${newPerRun} of them are opened per run`, "notice");
  // Kept entries of versions the macOS step checked before it read signing times: a few per run go back to it, so the
  // site can show when the developer signed them. A different few every hour, so one whose signature names no time
  // does not hold up the others.
  const unsigned = out.keep.filter((e) => e.app_signed_at === undefined && (e.first_seen === undefined || e.first_seen < SIGNED_AT_SINCE));
  const signedAtPerRun = Math.min(o.signedAtPerRun ?? 0, unsigned.length);
  if (signedAtPerRun > 0) {
    const from = (Math.floor(now() / 3600_000) * signedAtPerRun) % unsigned.length;
    const again = new Set([...unsigned.slice(from), ...unsigned.slice(0, from)].slice(0, signedAtPerRun).map((e) => e.id));
    out.keep = out.keep.filter((e) => !again.has(e.id));
    out.todo.push(...again);
    warn(`${unsigned.length} kept versions have no signing time yet; ${again.size} of them are opened again this run to read it`, "notice");
  }
  out.keep.sort((a, b) => (a.id < b.id ? -1 : 1));
  out.todo.sort();
  // From the published file as it is, not from `old`: an entry that no longer fits its recipe (the recipe got another
  // download, say) still says which version was published and since when, and that is all that is taken from it.
  // And for a recipe that is not reached at all this run, or was not when that file was made (its remembered lines), so
  // that a version does not count as new only because its download was away for a build or two.
  const said = seenOf(isObj(previous) ? [...list(previous.versions), ...list(previous.seen)] : undefined);
  for (const id of [...out.todo, ...unreached, ...waits].sort()) {
    if (said.has(id)) out.seen.push(said.get(id)!);
    const was = lastOf(id);
    if (was) out.stale.push(was);
  }
  return out;
}

const list = (v: unknown): unknown[] => (Array.isArray(v) ? v.slice(0, MAX_ENTRIES) : []);

/** The fields of an entry that say something of the app and not of the file on the server. */
const appDates = (e: VersionEntry) => ({
  ...(e.app_signed_at !== undefined && { app_signed_at: e.app_signed_at }),
  ...(e.first_seen !== undefined && { first_seen: e.first_seen }),
  ...(e.last_seen !== undefined && { last_seen: e.last_seen }),
});

/** Whether a HEAD can tell this file from the next: a Last-Modified or a strong ETag. */
const recognisable = (h: Omit<Head, "finalUrl">) => h.lastModified !== undefined || h.etag !== undefined;

/** Whether the HEAD shows the very file the entry describes, without downloading it. */
function sameFile(entry: VersionEntry, h: Head): boolean {
  // A size, and the date or the ETag: two nodes of a CDN that disagree on the date of one file still give its ETag.
  if (entry.size !== undefined && entry.last_modified !== undefined) return entry.size === h.size && (entry.last_modified === h.lastModified || (entry.etag !== undefined && entry.etag === h.etag));
  return entry.etag !== undefined && entry.etag === h.etag && (entry.size === undefined || entry.size === h.size);
}

async function sameVersion(r: Recipe, entry: VersionEntry, h: Head, readFn: ReadFn, until: number, now: () => number, warn: Warn): Promise<boolean | "no time"> {
  if (now() >= until) {
    if (recognisable(h)) warn(`${r.id}: no time left to read it on Linux; the macOS step opens it again`);
    return "no time";
  }
  try {
    const got = await readFn(r, entry.download, h.size ?? entry.size);
    if (got.version === entry.version) return true;
    warn(`${r.id}: the file now holds ${got.version}, the published entry ${entry.version}; the macOS step opens it again`, "notice");
  } catch (e) {
    warn(`${r.id}: ${(e as Error).message}; the macOS step opens it again`);
  }
  return false;
}

/** The entries of a file published before entries lost their hash, without it; anything else as it is. */
function withoutHash(list: unknown): unknown {
  return Array.isArray(list) ? list.map((e) => (isObj(e) && Object.hasOwn(e, "sha256") ? Object.fromEntries(Object.entries(e).filter(([k]) => k !== "sha256")) : e)) : list;
}

/** What the macOS step needs of tools/verify.ts' result. */
interface Checked {
  failures: string[];
  appVersion: string | null;
  size: number | null;
  signedAt?: string | null;
}

/**
 * `ids` with the largest downloads first, as their HEAD says: the order the Linux extract step reads them in. A group
 * shares one budget of whole downloads that always fits the largest file, so the largest is read first and the smaller
 * ones fill what is left. In the order of the ids, a large file after other large ones could miss the budget in every
 * run (CLion after Adobe Acrobat). Only recipes with version_from extract get a HEAD here, of their fixed download link;
 * the rest, and any HEAD that fails or gives no size, count as 0 and keep their order.
 */
export async function largestFirst(ids: string[], recipes: Recipe[], headFn: HeadFn): Promise<string[]> {
  const sized = await Promise.all(
    [...new Set(ids)].map(async (id, i) => {
      const r = recipes.find((x) => x.id === id);
      const vf = r?.install.version_from;
      const size = r && typeof vf === "object" && vf.type === "extract" && r.install.download ? ((await headFn(r.install.download).catch(() => null))?.size ?? 0) : 0;
      return { id, i, size };
    }),
  );
  return sized.sort((a, b) => b.size - a.size || a.i - b.i).map((x) => x.id);
}

/**
 * Entries for `ids`, from the real downloads. An entry is only made when the check has no failures and the file did
 * not change underneath us, as far as the server tells: a HEAD before and after the download agree, and the download
 * had exactly the size it gives. The entry describes the file with what that HEAD gave, and nothing it did not.
 */
export async function extract(ids: string[], recipes: Recipe[], headFn: HeadFn, check: (r: Recipe, link: string) => Promise<Checked>, warn: (m: string) => void = () => {}, linkFn: LinkFn = async (r) => r.install.download!): Promise<VersionEntry[]> {
  const entries: VersionEntry[] = [];
  for (const id of [...new Set(ids)]) {
    const r = recipes.find((x) => x.id === id);
    if (!r || !isListed(r)) {
      warn(`${JSON.stringify(id.slice(0, 40))}: not a recipe that names a source for its version`);
      continue;
    }
    const done = startApp("extract", id);
    try {
      // The check downloads exactly this link, so the entry describes the file that was looked at.
      const link = await linkFn(r);
      const before = await headFn(link);
      const res = await check(r, link);
      const after = await headFn(link);
      // The check of a recipe whose source names the link reads that source itself. When the source names another link
      // by now, the check may have looked at another file than the one the HEADs describe.
      if (!isExtract(r) && (await linkFn(r)) !== link) throw new Error("the source named another download while it was checked; the next run takes it");
      if (res.failures.length) throw new Error(`the download does not pass the recipe check: ${res.failures.join("; ")}`);
      if (!res.appVersion) throw new Error("the check gave no version");
      if (!sameHead(before, after)) throw new Error("the download changed while it was checked; the next run takes it");
      if (before.size !== undefined && res.size !== before.size) throw new Error(`downloaded ${res.size} bytes where HEAD says ${before.size}`);
      // first_seen is not for this step to say: assemble sets it.
      entries.push(checkEntry({ id, version: res.appVersion, download: link, ...fileFields(before), ...(utcTime(res.signedAt) && { app_signed_at: res.signedAt }) }, recipes));
      done("read");
    } catch (e) {
      done(/budget/.test((e as Error).message) ? "no-budget" : "failed");
      warn(`${id}: ${(e as Error).message}; no new version is published for it`);
    }
  }
  return entries;
}

/**
 * The versions file of a build: the kept entries of the plan and the extracted ones (which win), both untrusted, cut
 * down to what passes the check and sorted by ID. `build` is the recipes.json of the same build, which gives the
 * recipes and the catalog name, sequence and time, so a reader can tell the two files belong together.
 *
 * first_seen and last_seen are decided here and nowhere else. An entry this build confirmed (kept by the plan, or read
 * by the macOS step) gets the build's time as last_seen; an entry of the plan's `stale` that nothing replaced keeps the
 * last_seen it had. `published` is the versions.json that is published now, when the caller has it and its signature
 * checks out: the same fallback and the same memory for first_seen, also when there is no plan at all. A kept entry keeps what the published file said. An extracted entry
 * never brings its own: when the published file named the same version (the plan's `seen`), it gets that first_seen,
 * or none when that file had none (the version was there before the catalog kept this date; when is not known).
 * Any other extracted entry is a version this build sees for the first time and gets the build's time. A date that
 * lies after the build (a clock that is off, or an input that is not what it should be) is left out, never published.
 */
export function assemble(build: { catalog: string; sequence: number; generated_at: string; recipes: Recipe[] }, planDoc: unknown, extractedDoc: unknown, warn: (m: string) => void = () => {}, published?: unknown): VersionsFile {
  const merged = new Map<string, VersionEntry>();
  const now = build.generated_at;
  const past = (e: VersionEntry): VersionEntry => {
    for (const k of DATE_KEYS) {
      if (e[k] !== undefined && e[k] > now) {
        warn(`${e.id}: ${k} ${e[k]} is later than this build; left out`);
        delete e[k];
      }
    }
    return e;
  };
  // Confirmed by this build: the plan saw the same file, or the macOS step read it.
  for (const e of validEntries(isObj(planDoc) ? planDoc.keep : undefined, build.recipes, warn, "plan")) merged.set(e.id, { ...past(e), last_seen: now });
  // What the published file itself says comes before what the plan says of it: the caller checked its signature, and
  // it is there also when the plan is not (its job failed), so a run without a plan forgets nothing.
  const before = isObj(published) ? published : undefined;
  const seen = seenOf([...list(before?.versions), ...list(before?.seen), ...list(isObj(planDoc) ? planDoc.seen : undefined)]);
  for (const e of validEntries(isObj(extractedDoc) ? extractedDoc.entries : undefined, build.recipes, warn, "extracted")) {
    const was = seen.get(e.id);
    delete e.first_seen;
    if (was?.version !== e.version) e.first_seen = now;
    else if (was.first_seen !== undefined) e.first_seen = was.first_seen;
    merged.set(e.id, { ...past(e), last_seen: now });
  }
  // Not confirmed by this build (the download was not reached, or did not pass the check): what the published file
  // said stays, with the last_seen it had, so a reader sees how old it is. For a page recipe too: its entry is bound
  // to one checked file by its SHA-256, and without an entry the app could not be installed at all.
  // An entry from before the file kept last_seen was confirmed by the build that published it. What does not fit the
  // recipes of this build (a recipe changed) is not an entry any more; the plan already says so, so not again here.
  const confirmed = before && utcTime(before.generated_at) ? before.generated_at : undefined;
  const last = validEntries(withoutHash(before?.versions), build.recipes, () => {}, "published").map((e) => ({ ...e, ...((e.last_seen ?? confirmed) !== undefined && { last_seen: e.last_seen ?? confirmed }) }));
  for (const e of [...last, ...validEntries(isObj(planDoc) ? planDoc.stale : undefined, build.recipes, warn, "plan")]) {
    if (!merged.has(e.id)) merged.set(e.id, past(e));
  }
  const versions = [...merged.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
  // What the published file said of a recipe that gets no entry this time (not reached, or its download did not pass
  // the check) is remembered, so the same version keeps its first_seen when the entry comes back.
  const remembered: Seen[] = [];
  for (const s of [...seen.values()].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const r = build.recipes.find((x) => x.id === s.id);
    if (merged.has(s.id) || !r || !isListed(r)) continue;
    remembered.push({ id: s.id, version: s.version, ...(s.first_seen !== undefined && s.first_seen <= now && { first_seen: s.first_seen }) });
  }
  return checkVersions({ schema: "oar.versions.v1", catalog: build.catalog, sequence: build.sequence, generated_at: build.generated_at, versions, ...(remembered.length && { seen: remembered }) }, build.recipes);
}

/**
 * Which version a list names per recipe ID and since when (the first line of an ID wins): of a plan's `seen`, which is
 * an input like any other, or of the entries of the published file. A line whose version or date is not in the right
 * form says nothing.
 */
function seenOf(list: unknown): Map<string, Seen> {
  const out = new Map<string, Seen>();
  if (!Array.isArray(list)) return out;
  for (const s of list.slice(0, MAX_ENTRIES)) {
    if (!isObj(s) || typeof s.id !== "string" || out.has(s.id) || typeof s.version !== "string" || !VERSION_RE.test(s.version)) continue;
    if (Object.hasOwn(s, "first_seen") && !utcTime(s.first_seen)) continue;
    out.set(s.id, { id: s.id, version: s.version, ...(utcTime(s.first_seen) && { first_seen: s.first_seen }) });
  }
  return out;
}

/** A JSON file that may be missing, too large or broken: then undefined, with a warning unless it is just not there. */
function readUntrusted(file: string | null, warn: (m: string) => void): unknown {
  if (!file || !existsSync(file)) return undefined;
  try {
    if (statSync(file).size > MAX_INPUT) throw new Error("too large");
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    warn(`${file}: ignored (${(e as Error).message.slice(0, 100)})`);
    return undefined;
  }
}

/**
 * What the extract jobs made: one file, or a directory with one file per group (publish.yml runs extract in groups and
 * downloads each group's artifact into a folder of its own). Every file is read as untrusted on its own; a group that
 * failed simply has no file. The entries of all files together, as one document for assemble.
 */
export function readExtracted(path: string | null, warn: (m: string) => void): unknown {
  if (!path || !existsSync(path)) return undefined;
  if (!statSync(path).isDirectory()) return readUntrusted(path, warn);
  const files = readdirSync(path, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => join(path, f))
    .filter((f) => statSync(f).isFile());
  const entries: unknown[] = [];
  for (const f of files) {
    const doc = readUntrusted(f, warn);
    if (isObj(doc) && Array.isArray(doc.entries)) entries.push(...doc.entries);
    else if (doc !== undefined) warn(`${f}: ignored (no list of entries)`);
  }
  return { entries };
}

function loadRecipes(): Recipe[] {
  return readdirSync(join(ROOT, "recipes"))
    .filter((f) => f.endsWith(".yaml"))
    .sort()
    .map((f) => checkRecipe(f, parse(readFileSync(join(ROOT, "recipes", f), "utf8"))));
}

async function main(): Promise<void> {
  const [cmd, ...argv] = process.argv.slice(2);
  const opts: Record<string, string> = {};
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (["--previous", "--previous-sig", "--out", "--plan", "--extracted", "--dist"].includes(a)) opts[a.slice(2)] = argv[++i] ?? "";
    else rest.push(a);
  }
  // In a workflow log a warning stands out; it never fails the run.
  // A notice is shown too, but the issues job of publish.yml opens no issue for it.
  const warn: Warn = (m, level) => console.log(`${process.env.GITHUB_ACTIONS ? (level === "notice" ? "::notice::" : "::warning::") : level === "notice" ? "notice: " : "warning: "}${m.replace(/[\r\n]+/g, " ")}`);
  const write = (file: string, doc: unknown) => writeFileSync(file, JSON.stringify(doc, null, 2) + "\n");

  /** The published file, or null when there is none or its signature does not check out with this repository's keys. */
  const published = async (): Promise<unknown> => {
    const previous = readUntrusted(opts.previous ?? null, warn);
    if (previous === null) return previous;
    const { loadKeys, signatureFailures } = await import("./signature.ts");
    let why: string[];
    try {
      why = signatureFailures(readFileSync(opts.previous!), readFileSync(opts["previous-sig"] ?? `${opts.previous}.sig`, "utf8"), loadKeys());
    } catch (e) {
      why = [(e as Error).message];
    }
    if (!why.length) return previous;
    warn(`the published ${VERSIONS_FILE} is not used: ${why.join("; ")}`);
    return null;
  };

  if (cmd === "plan" && opts.out) {
    // The published file is only reused when its signature checks out with the public catalog keys in this
    // repository: where the file came from is not where trust comes from. Without that, every download is looked at again.
    const previous = await published();
    const { readVersion } = await import("./measure.ts");
    // For the test that the version reader loads while this file runs as a command (tools/measure.test.ts).
    if (process.env.OAR_PLAN_LOAD_ONLY === "1") return;
    const out = await plan(loadRecipes(), previous, (url) => head(url), warn, (r) => sourceLink(r), readVersion, undefined, undefined, { signedAtPerRun: SIGNED_AT_PER_RUN });
    write(opts.out, out);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `todo=${out.todo.join(" ")}\n`);
    console.log(`kept: ${out.keep.map((e) => `${e.id} ${e.version}`).join(", ") || "none"}`);
    console.log(`todo: ${out.todo.join(" ") || "none"}`);
  } else if (cmd === "extract" && opts.out) {
    // On Linux (--linux, as the publish workflow runs it) the version is read from the file itself: a few kilobytes of a
    // zip or pkg by range, a dmg whole with 7-Zip, nothing run. The developer's signature is what a reader checks; an
    // entry is a version and a link. Without --linux, on macOS: tools/verify.ts checks the download as a Mac would.
    const linux = rest.includes("--linux");
    const ids = rest.filter((a) => a !== "--linux");
    const check: Parameters<typeof extract>[3] = linux
      ? await (async () => {
          const { readVersion } = await import("./measure.ts");
          return async (r, link) => {
            const h = await head(link);
            const got = await readVersion(r, link, h.size);
            return { failures: [], appVersion: got.version, size: got.bytes ?? h.size ?? null };
          };
        })()
      : await (async () => {
          const { verifyRecipe } = await import("./verify.ts");
          return (r, link) => verifyRecipe(r, { base: null, install: false, link });
        })();
    const recipes = loadRecipes();
    // On Linux the group's budget of whole downloads is shared: the largest file first, so it always gets read.
    const order = linux ? await largestFirst(ids, recipes, (url) => head(url)) : ids;
    const entries = await extract(order, recipes, (url) => head(url), check, warn, (r) => sourceLink(r));
    write(opts.out, { entries });
    for (const e of entries) console.log(`${e.id}: ${e.version} (${e.size ?? "?"} bytes, ${e.last_modified ?? "no date"}${e.etag ? `, ETag ${e.etag}` : ""}, ${e.app_signed_at ? `signed ${e.app_signed_at}` : "no signing time"})`);
    console.log(`${entries.length} of ${new Set(ids).size} extracted`);
  } else if (cmd === "assemble") {
    const dist = resolve(opts.dist ?? join(ROOT, "dist"));
    // recipes.json is this build's own output, not an input from elsewhere: without it there is nothing to assemble for.
    const recipes = JSON.parse(readFileSync(join(dist, "recipes.json"), "utf8")) as Parameters<typeof assemble>[0];
    // With --previous: the published file, used only when its signature checks out, as for plan.
    const doc = assemble(recipes, readUntrusted(opts.plan ?? null, warn), readExtracted(opts.extracted ?? null, warn), warn, opts.previous ? await published() : undefined);
    // A file the app would refuse is not written: better no versions than a signed file no Mac reads.
    const bytes = Buffer.byteLength(JSON.stringify(doc, null, 2) + "\n");
    if (bytes > MAX_VERSIONS_BYTES) throw new VersionsError(`${VERSIONS_FILE} would be ${bytes} bytes; the app reads at most ${MAX_VERSIONS_BYTES}`);
    write(join(dist, VERSIONS_FILE), doc);
    console.log(`dist/${VERSIONS_FILE}: ${doc.versions.length} versions (${doc.versions.map((e) => `${e.id} ${e.version}`).join(", ") || "none"}), sequence ${doc.sequence}`);
  } else {
    console.error("usage: node tools/versions.ts plan --previous <versions.json> [--previous-sig <versions.json.sig>] --out <plan.json>\n       node tools/versions.ts extract --out <extracted.json> <recipe id>...\n       node tools/versions.ts assemble [--plan <plan.json>] [--extracted <extracted.json or a directory of them>] [--previous <versions.json> [--previous-sig <versions.json.sig>]] [--dist dist]");
    process.exit(2);
  }
}

if (import.meta.main) await main();
