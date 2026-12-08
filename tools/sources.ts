// The sources a Mac reads itself (version_from github, sparkle, json, electron, redirect, download): do they still give a version
// and a download that exists? Run every 6 hours in the plan job of publish.yml, so a vendor that renames its release
// files (balenaEtcher became Etcher) or moves its feed is seen within hours, not when a Mac fails to update.
//
// Per recipe it resolves version_from exactly as the recipe check does (resolveDownload in tools/verify.ts) and then asks
// for the download with one HEAD request, following redirects itself so every hop is https. Nothing is downloaded: a
// server that refuses HEAD gets a GET whose body is cancelled at once. Whether the app itself still passes (Team ID,
// notarisation) needs the file and is the recipe check's job, not this one.
//
// A problem is a warning "<id>: <what>" (in Actions an annotation, which the issues job of publish.yml turns into an
// issue) and never fails the run. version_from extract and page are left out: tools/versions.ts checks those.
//
// Usage: node tools/sources.ts [<recipe id>...]
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { checkRecipe, type Recipe } from "./recipe.ts";

const ROOT = resolve(import.meta.dirname, "..");
const USER_AGENT = "oar-catalog-sources";
/** At most this many vendors are asked at the same time. */
const PARALLEL = 8;

export type Resolve = (r: Recipe) => Promise<{ url: string; version: string | null }>;
export type Exists = (url: string) => Promise<void>;

/** The recipes whose source a Mac reads itself. */
export const readOnMac = (r: Recipe): boolean => {
  const vf = r.install.version_from;
  return vf === "download" || (vf.type !== "extract" && vf.type !== "page");
};

/**
 * Throws unless `url` answers a HEAD (or, when HEAD is refused, a GET whose body is never read) with 2xx, over https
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
    // Some CDNs refuse HEAD (403, 405) but serve the file: then once more with GET.
    if (method === "HEAD" && (status === 403 || status === 405 || status === 501)) continue;
    throw new Error(`download: HTTP ${status}`);
  }
}

/**
 * Checks every recipe in `recipes` that a Mac reads itself and calls `warn` once per recipe with a problem. Returns how
 * many were checked and how many had a problem.
 */
export async function checkSources(recipes: Recipe[], resolveFn: Resolve, existsFn: Exists, warn: (m: string) => void): Promise<{ checked: number; failed: number }> {
  const todo = recipes.filter(readOnMac);
  let failed = 0;
  let next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const r = todo[next++]!;
      try {
        // resolveDownload has no time limit of its own for a feed; a vendor that hangs must not hold up the run.
        const { url, version } = await Promise.race([resolveFn(r), new Promise<never>((_, no) => setTimeout(() => no(new Error("the source did not answer in 60 seconds")), 60_000).unref())]);
        if (version === null && r.install.version_from !== "download") throw new Error("the source gives no version");
        await existsFn(url);
      } catch (e) {
        failed++;
        warn(`${r.id}: ${(e as Error).message.slice(0, 300)}; a Mac cannot update it`);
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
