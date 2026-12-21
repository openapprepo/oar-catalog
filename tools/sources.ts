// The sources a Mac reads itself (version_from github, sparkle, json, electron, redirect, download): do they still give a version
// and a download that exists? Run every hour in the plan job of publish.yml, so a vendor that renames its release
// files (balenaEtcher became Etcher) or moves its feed is seen within hours, not when a Mac fails to update.
//
// Per recipe it resolves version_from exactly as the recipe check does (resolveDownload in tools/verify.ts) and then asks
// for the download with one HEAD request, following redirects itself so every hop is https. Nothing is downloaded: a
// server that refuses HEAD gets a GET whose body is cancelled at once. Whether the app itself still passes (Team ID,
// notarisation) needs the file and is the recipe check's job, not this one.
//
// A failure below HTTP (no connection, a reset, DNS, TLS, a timeout) is tried again from the start, twice, a few seconds
// apart: one dropped connection on a runner is not a vendor that moved. An HTTP status, a non-https hop or a feed without
// a version is a fact about the answer and is never tried again.
//
// A problem is a warning "<id>: <what>" (in Actions an annotation, which the issues job of publish.yml turns into an
// issue) and never fails the run. version_from extract and page are left out: tools/versions.ts checks those. That tool
// also reads these sources, to list every app in versions.json, but leaves the warning to this one.
//
// Usage: node tools/sources.ts [<recipe id>...]
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { checkRecipe, comparableVersion, notComparable, notReaderComparable, readerComparable, readerVersion, type Recipe } from "./recipe.ts";

const ROOT = resolve(import.meta.dirname, "..");
const USER_AGENT = "oar-catalog-sources";
/** At most this many vendors are asked at the same time. */
const PARALLEL = 8;
/** How often a recipe is tried again after a failure below HTTP, and the wait before the first retry (doubled after). */
const NET_RETRIES = 2;
const NET_RETRY_DELAY = 3_000;

export type Resolve = (r: Recipe) => Promise<{ url: string; version: string | null }>;
export type Exists = (url: string) => Promise<void>;

/** The recipes whose source a Mac reads itself. */
export const readOnMac = (r: Recipe): boolean => {
  const vf = r.install.version_from;
  return vf.type !== "extract" && vf.type !== "page";
};

/**
 * Throws unless `url` answers a HEAD (or, when HEAD is refused with 403, 404, 405 or 501, a GET whose body is never read) with 2xx, over https
 * on every hop and in at most 10 redirects.
 */
export async function exists(url: string, o: { fetch?: typeof fetch; timeout?: number } = {}): Promise<void> {
  const fetchFn = o.fetch ?? fetch;
  for (const method of ["HEAD", "GET"]) {
    let cur = url;
    let status = 0;
    for (let hop = 0; hop <= 10; hop++) {
      if (!cur.startsWith("https://")) throw new Error(hop ? "download redirected to a non-https URL" : "download: not an https URL");
      const res = await fetchFn(cur, { method, redirect: "manual", headers: { "User-Agent": USER_AGENT, "Accept-Encoding": "identity" }, signal: AbortSignal.timeout(o.timeout ?? 30_000) });
      await res.body?.cancel();
      status = res.status;
      const location = res.headers.get("location");
      if (status >= 300 && status <= 399 && location) {
        cur = new URL(location, cur).href;
        continue;
      }
      break;
    }
    if (status >= 200 && status <= 299) return;
    if (status >= 300 && status <= 399) throw new Error("download: more than 10 redirects");
    // Some servers refuse HEAD (403, 404, 405, 501) but serve the file all the same: then once more with GET, as
    // tools/versions.ts and tools/verify.ts do. Ubiquiti's redirector answers HEAD with 404 and GET with a redirect.
    if (method === "HEAD" && [403, 404, 405, 501].includes(status)) continue;
    throw new Error(`download: HTTP ${status}`);
  }
}

/** A failure below HTTP, which another try may not hit. */
class NetworkError extends Error {}

/**
 * `e` as a NetworkError naming its cause and `where` it happened when it is a failure below HTTP (fetch's "fetch failed"
 * or "terminated", or a timeout); otherwise `e` as it is.
 */
export function netError(e: unknown, where: string): Error {
  const err = e as Error & { cause?: { code?: unknown; message?: unknown } };
  if (err?.name === "TimeoutError" || err?.message === "the source did not answer in 60 seconds") return new NetworkError(`no answer in time ${where}`);
  if (err instanceof TypeError && (err.message === "fetch failed" || err.message === "terminated")) {
    const c = err.cause;
    const why = typeof c?.code === "string" ? c.code : typeof c?.message === "string" ? c.message : "";
    return new NetworkError(`${err.message}${why ? ` (${why.slice(0, 80)})` : ""} ${where}`);
  }
  return err instanceof Error ? err : new Error(String(e));
}

export interface CheckOptions {
  retries?: number;
  /** Waits before the next try; injected so the tests do not sleep. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Checks every recipe in `recipes` that a Mac reads itself and calls `warn` once per recipe with a problem. Returns how
 * many were checked and how many had a problem.
 */
export async function checkSources(recipes: Recipe[], resolveFn: Resolve, existsFn: Exists, warn: (m: string) => void, o: CheckOptions = {}): Promise<{ checked: number; failed: number }> {
  const retries = o.retries ?? NET_RETRIES;
  // Not unref'd: when every worker waits for a retry, this timer is all that keeps Node running (otherwise exit code 13).
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const todo = recipes.filter(readOnMac);
  let failed = 0;
  let next = 0;
  const once = async (r: Recipe) => {
    let found: { url: string; version: string | null };
    try {
      // resolveDownload has no time limit of its own for a feed; a vendor that hangs must not hold up the run.
      found = await Promise.race([resolveFn(r), new Promise<never>((_, no) => setTimeout(() => no(new Error("the source did not answer in 60 seconds")), 60_000).unref())]);
    } catch (e) {
      throw netError(e, "reading the source");
    }
    if (found.version === null) throw new Error("the source gives no version");
    // A Mac compares this version with the installed app's, by numbers only (comparableVersion).
    // With version_number: leading only the number at its start counts (readerVersion), as on the Mac.
    if (!readerComparable(r, found.version)) throw new Error(`the source's version ${notReaderComparable(r, readerVersion(r, found.version))}`);
    try {
      await existsFn(found.url);
    } catch (e) {
      throw netError(e, "asking for the download");
    }
  };
  const worker = async () => {
    while (next < todo.length) {
      const r = todo[next++]!;
      for (let attempt = 0; ; attempt++) {
        try {
          await once(r);
          break;
        } catch (e) {
          if (e instanceof NetworkError && attempt < retries) {
            await sleep(NET_RETRY_DELAY * 2 ** attempt);
            continue;
          }
          failed++;
          warn(`${r.id}: ${(e as Error).message.slice(0, 300)}${e instanceof NetworkError ? `, ${attempt + 1} times` : ""}; a Mac cannot update it`);
          break;
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, todo.length) }, worker));
  return { checked: todo.length, failed };
}

async function main(): Promise<void> {
  const ids = process.argv.slice(2);
  const recipes = readdirSync(join(ROOT, "recipes"))
    .filter((f) => f.endsWith(".yaml") && (ids.length === 0 || ids.includes(f.slice(0, -5))))
    .sort()
    .map((f) => checkRecipe(f, parse(readFileSync(join(ROOT, "recipes", f), "utf8"))));
  const { resolveDownload } = await import("./verify.ts");
  const warn = (m: string) => console.log(`${process.env.GITHUB_ACTIONS ? "::warning::" : "warning: "}${m.replace(/[\r\n]+/g, " ")}`);
  const { checked, failed } = await checkSources(recipes, (r) => resolveDownload(r), (url) => exists(url), warn);
  console.log(`${checked} sources checked, ${failed} with a problem.`);
}

if (import.meta.main) await main();
