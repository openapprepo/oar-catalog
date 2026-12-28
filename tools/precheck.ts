// Linux precheck for an app request (issue form). Cheap, and nothing is installed: it decides whether the macOS
// runner may start on its own.
//
//   reject  the request cannot work (form incomplete, app already in the catalog, download not reachable or not an
//           installer); the issue gets the reasons and is closed;
//   review  it may work, but something does not add up (download domain unknown, Installomator label with another
//           Team ID, an app Homebrew marks as stopped, too many requests); the issue waits for a maintainer to add
//           the label "accepted";
//   auto    everything adds up; the macOS runner starts.
//
// The download itself is not fetched here: one HEAD request (or a 1-byte range request) for status, type and size.
//
// Usage: node tools/precheck.ts --labels <Installomator>/fragments/labels --body-file body.md --out decision.json
//          --comment comment.md [--recent-author N] [--recent-auto N] [--self-test]
import { declinedNote, loadDeclined, type Declined } from "./declined.ts";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { findCask, readLabels, recipeId, type LabelInfo } from "./import-local.ts";
import { stopMark, stopText, type CaskMark } from "./homebrew.ts";
import { tarCompression } from "./tar.ts";
import { siteOf } from "./verify.ts";

const ROOT = resolve(import.meta.dirname, "..");
type Json = Record<string, unknown>;

/** Limits that keep anyone from using up the macOS minutes; above them a maintainer decides. */
export const LIMITS = { perAuthorPerDay: 3, autoPerDay: 20 };
const MIN_SIZE = 100 * 1024;
const MAX_SIZE = 4 * 1024 * 1024 * 1024;

export interface AppRequest {
  name: string;
  homepage: string;
  download: string;
  team: string | null;
}

export class RequestError extends Error {
  readonly reasons: string[];
  constructor(reasons: string[]) {
    super(reasons.join("; "));
    this.reasons = reasons;
  }
}

const https = (v: string): boolean => {
  try {
    const u = new URL(v);
    return u.protocol === "https:" && !u.username && !u.password && v.length <= 500;
  } catch {
    return false;
  }
};

/** Reads the fields of the issue form ("### Label\n\nvalue"). Throws a RequestError with every problem found. */
export function parseRequest(body: string): AppRequest {
  const field = (label: string): string => {
    const m = new RegExp(`^###\\s+${label.replace(/[()]/g, "\\$&")}\\s*\\n+([\\s\\S]*?)(?=\\n###\\s|$)`, "m").exec(body);
    const v = (m?.[1] ?? "").trim();
    return v === "_No response_" ? "" : v;
  };
  const name = field("App name").replace(/\.app$/i, "");
  const homepage = field("Homepage");
  const download = field("Download URL");
  const team = field("Team ID (optional)");
  const reasons: string[] = [];
  if (!/^[\p{L}\p{N}][\p{L}\p{N} ._+&()-]{0,59}$/u.test(name) || !recipeId(name)) reasons.push("App name: letters, digits, spaces and . _ + & ( ) - only, at most 60 characters");
  if (!https(homepage)) reasons.push("Homepage: an https URL");
  if (!https(download)) reasons.push("Download URL: an https URL without a user name or password");
  if (team && !/^[A-Z0-9]{10}$/.test(team)) reasons.push("Team ID: 10 capitals or digits, or empty");
  if (reasons.length) throw new RequestError(reasons);
  return { name, homepage, download, team: team || null };
}

export interface Probe {
  ok: boolean;
  status: number;
  finalUrl: string;
  contentType: string;
  size: number | null;
  /** pkg, zip or tar from the first bytes, when the server sent them; bzip2 and xz can be a dmg too, so they say nothing. */
  format: "dmg" | "pkg" | "zip" | "tar" | null;
}

/** Status, type, size and the first bytes of the download, without fetching it. */
export async function probe(url: string): Promise<Probe> {
  const headers = { "User-Agent": "oar-catalog-precheck", Range: "bytes=0-7" };
  const res = await fetch(url, { headers, redirect: "follow", signal: AbortSignal.timeout(30_000) });
  let first = new Uint8Array();
  if (res.body) {
    const reader = res.body.getReader();
    const chunk = await reader.read();
    first = chunk.value ?? first;
    await reader.cancel();
  }
  const range = /\/(\d+)$/.exec(res.headers.get("content-range") ?? "")?.[1];
  const length = res.status === 200 ? res.headers.get("content-length") : null;
  const magic = new TextDecoder("latin1").decode(first.slice(0, 4));
  return {
    ok: res.status === 200 || res.status === 206,
    status: res.status,
    finalUrl: res.url,
    contentType: (res.headers.get("content-type") ?? "").toLowerCase(),
    size: range ? Number(range) : length ? Number(length) : null,
    format: magic === "PK\u0003\u0004" ? "zip" : magic === "xar!" ? "pkg" : tarCompression(first) === "gzip" ? "tar" : null,
  };
}

/** A version number in the path of a download link ("…/v2.8.0/App-2.8.0.zip" -> "2.8.0"), or null. */
export function fixedVersion(url: string): string | null {
  return /(?:^|[/_-]|[A-Za-z])v?(\d+\.\d+(?:\.\d+){0,2})(?=[/._-]|$)/.exec(new URL(url).pathname)?.[1] ?? null;
}

/** "owner/repo" for a github.com release or archive URL. */
const githubRepo = (u: string): string | null => /^https:\/\/github\.com\/([^/]+\/[^/]+)\//.exec(u)?.[1]?.toLowerCase() ?? null;

/** Does a source the catalog trusts know this download location? */
export function knownDownload(download: string, homepage: string, caskUrl: string | null): string | null {
  const host = new URL(download).hostname;
  if (siteOf(host) === siteOf(new URL(homepage).hostname)) return "same site as the homepage";
  if (caskUrl) {
    const repo = githubRepo(download);
    if (repo && repo === githubRepo(caskUrl)) return `same GitHub repository as the Homebrew cask (${repo})`;
    if (!repo && siteOf(host) === siteOf(new URL(caskUrl).hostname)) return "same site as the Homebrew cask's download";
  }
  return null;
}

export interface Decision {
  decision: "auto" | "review" | "reject";
  id: string | null;
  name: string | null;
  reasons: string[];
  passed: string[];
  /** Things worth knowing that do not change the decision. */
  notes: string[];
  label: string | null;
  cask: string | null;
}

export interface Context {
  labels: Map<string, LabelInfo[]>;
  casks: Json[] | null;
  recipes: { id: string; name: string; homepage: string }[];
  /** Apps a maintainer declined before (declined/<id>.yaml); a request for one waits for a maintainer. */
  declined?: Declined[];
  recentByAuthor: number;
  recentAuto: number;
  probe: (url: string) => Promise<Probe>;
}

export async function precheck(body: string, ctx: Context): Promise<Decision> {
  let req: AppRequest;
  try {
    req = parseRequest(body);
  } catch (e) {
    return { decision: "reject", id: null, name: null, reasons: e instanceof RequestError ? e.reasons : [(e as Error).message], passed: [], notes: [], label: null, cask: null };
  }
  const id = recipeId(req.name);
  const hard: string[] = [];
  const soft: string[] = [];
  const passed: string[] = [];
  const notes: string[] = [];
  const pinned = fixedVersion(req.download);
  if (pinned) notes.push(`the download link contains a version (${pinned}), so it only serves that version; the draft takes new versions from a feed that Homebrew or Installomator knows, or asks a person to find one`);

  const same = ctx.recipes.find((r) => r.id === id || r.name.toLowerCase() === req.name.toLowerCase() || siteOf(new URL(r.homepage).hostname) + new URL(r.homepage).pathname === siteOf(new URL(req.homepage).hostname) + new URL(req.homepage).pathname);
  if (same) hard.push(`already in the catalog as \`${same.id}\`; to change it, open a pull request`);
  const page = (url: string) => siteOf(new URL(url).hostname) + new URL(url).pathname;
  const before = (ctx.declined ?? []).find((d) => d.id === id || d.name.toLowerCase() === req.name.toLowerCase() || page(d.homepage) === page(req.homepage));
  if (before) soft.push(declinedNote(before));

  let p: Probe | null = null;
  try {
    p = await ctx.probe(req.download);
  } catch (e) {
    hard.push(`download not reachable: ${(e as Error).message}`);
  }
  if (p) {
    if (!p.ok) hard.push(`download answers HTTP ${p.status}`);
    else if (!p.finalUrl.startsWith("https://")) hard.push("download redirects to a non-https address");
    else if (p.contentType.startsWith("text/html")) hard.push("the download URL serves a web page, not an installer; use the direct link to the dmg, pkg, zip or tar archive");
    else if (p.size !== null && (p.size < MIN_SIZE || p.size > MAX_SIZE)) hard.push(`download size ${p.size} bytes is not plausible for an app (100 KB to 4 GB)`);
    else passed.push(`download reachable${p.format ? ` (${p.format})` : ""}${p.size ? `, ${Math.round(p.size / 1024 / 1024)} MB` : ""}, served from ${new URL(p.finalUrl).hostname}`);
  }

  const cask = findCask(ctx.casks, id, `${req.name}.app`);
  const caskUrl = typeof cask?.url === "string" ? cask.url : null;
  const known = knownDownload(req.download, req.homepage, caskUrl);
  if (known) passed.push(`download location: ${known}`);
  else soft.push(`the download host ${new URL(req.download).hostname} does not belong to the homepage or to a known source`);
  if (cask) passed.push(`Homebrew cask \`${cask.token}\``);
  const stop = cask ? stopMark(cask as unknown as CaskMark) : null;
  if (stop) soft.push(`${stopText(stop)}; an app that is no longer maintained is not added, so check with the vendor first`);

  const blocks = [...ctx.labels.entries()].filter(([k]) => k.split("\u0000")[0]!.toLowerCase() === req.name.toLowerCase());
  const label = blocks.find(([k]) => !req.team || k.endsWith(`\u0000${req.team}`)) ?? null;
  if (label) passed.push(`Installomator label \`${label[1][0]!.names[0]}\` (Team ID ${label[0].split("\u0000")[1]})`);
  else if (blocks.length) soft.push(`the Installomator label for ${req.name} expects Team ID ${blocks[0]![0].split("\u0000")[1]}, the request says ${req.team}`);
  else notes.push(`no Installomator label for ${req.name}; the recipe does without one`);

  if (ctx.recentByAuthor >= LIMITS.perAuthorPerDay) soft.push(`more than ${LIMITS.perAuthorPerDay} requests from this account in 24 hours`);
  if (ctx.recentAuto >= LIMITS.autoPerDay) soft.push(`the daily limit of ${LIMITS.autoPerDay} automatic drafts is reached`);

  return {
    decision: hard.length ? "reject" : soft.length ? "review" : "auto",
    id,
    name: req.name,
    reasons: [...hard, ...soft],
    passed,
    notes,
    label: label?.[1][0]?.names[0] ?? null,
    cask: typeof cask?.token === "string" ? cask.token : null,
  };
}

export function comment(d: Decision): string {
  const head = {
    auto: "Everything adds up. A macOS runner now downloads the app, checks its signature and notarisation, installs and removes it, and opens a pull request with a draft recipe.",
    review: "This request needs a maintainer: add the label `accepted` to start the macOS runner anyway, or close the issue.",
    reject: "This request cannot be drafted as it is. Edit the issue to fix it; the check runs again.",
  }[d.decision];
  const lines = ["## App request check", "", head, ""];
  for (const r of d.reasons) lines.push(`- ${d.decision === "reject" ? "❌" : "⚠️"} ${r}`);
  for (const p of d.passed) lines.push(`- ✅ ${p}`);
  for (const n of d.notes) lines.push(`- ℹ️ ${n}`);
  return lines.join("\n") + "\n";
}

function catalogRecipes(): Context["recipes"] {
  return readdirSync(join(ROOT, "recipes"))
    .filter((f) => f.endsWith(".yaml"))
    .map((f) => parse(readFileSync(join(ROOT, "recipes", f), "utf8")) as { id: string; name: string; homepage: string });
}

async function main(): Promise<void> {
  const a = process.argv.slice(2);
  const arg = (k: string) => {
    const i = a.indexOf(k);
    return i >= 0 ? a[i + 1] : undefined;
  };
  const res = await fetch("https://formulae.brew.sh/api/cask.json", { signal: AbortSignal.timeout(60_000) }).catch(() => null);
  const d = await precheck(readFileSync(arg("--body-file")!, "utf8"), {
    labels: readLabels(arg("--labels")!),
    casks: res?.ok ? ((await res.json()) as Json[]) : null,
    // --self-test: the fixture app may be in the catalog by now; the self-test is about the flow, not about duplicates.
    recipes: a.includes("--self-test") ? [] : catalogRecipes(),
    declined: a.includes("--self-test") ? [] : loadDeclined(ROOT, catalogRecipes().map((r) => r.id)),
    recentByAuthor: Number(arg("--recent-author") ?? 0),
    recentAuto: Number(arg("--recent-auto") ?? 0),
    probe,
  });
  console.log(JSON.stringify(d, null, 2));
  writeFileSync(arg("--out")!, JSON.stringify(d, null, 2));
  writeFileSync(arg("--comment")!, comment(d));
}

if (import.meta.main) await main();
