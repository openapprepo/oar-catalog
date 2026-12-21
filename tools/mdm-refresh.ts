// Re-analysis of the MDM facts on every app update (.github/workflows/mdm.yml, every hour): an app with a new
// version is read again, and mdm/<id>.json is only rewritten when its facts change: straight on the default branch, in one
// commit per run, so the catalog publishes what it detected. The history on the site (tools/history.ts) shows per app
// what changed and from which version, so an administrator sees when a profile has to change.
//
// Why only then: mdm.json shares its sequence with recipes.json, so every change in mdm/ makes a new catalog release and
// every Mac fetches recipes.json again. A new version whose facts are the same changes nothing in mdm/. `analysed` in an
// entry therefore says at which version and file the facts were last read with this result, not when they were last
// checked. What was last checked is kept in the check state (CheckState below), an artifact this workflow hands from
// one run to the next; without it (the first run, or it was lost) `analysed` stands in.
//
// Whether an app has something new is decided on Linux, without opening a vendor file, against the check state:
//   version_from extract, page   the signed versions.json names the SHA-256 of the file CI last checked; another one is
//                                a new file. versions.json is only used when its signature checks out with
//                                keys/catalog-keys.json; otherwise these apps wait for the next run.
//   every other source           the version the source gives, read as a Mac reads it (resolveDownload), when it is
//                                newer (compareVersions, so 25.2 is 25.2.0 and 1+204 is 1-204). An older one (a feed
//                                that lags behind) is not new.
//   no version to compare        a source that gives none, or an extract or page app versions.json does not list: a HEAD
//                                first (the same size and Last-Modified, or the same strong ETag, as last time is the
//                                same file), otherwise the download is hashed here (never opened or parsed), within a
//                                time budget.
// A source that does not answer waits for the next run. Recipes without analysed facts (no file, "pending", "failed")
// are always taken, first. An analysis that failed is tried again after a week, or at once for a newer version.
//
// Three steps, each its own job:
//   plan     Linux, read-only token: the list above, at most MAX_APPS apps (the ones checked longest ago first), one
//            macOS job each, and the check state brought up to date for what it confirmed.
//   analyse  macOS, a read-only token for the checkout only and none in the step that opens vendor files, no secrets:
//            node tools/verify.ts --install --mdm per group, the same check and install test as for a new recipe.
//   open-pr  Linux, the only step that may write: every file from analyse goes through checkMdmEntry against the recipe
//            on the default branch. Facts equal to the current ones (order of lists ignored) only count as checked.
//            Other facts are written again from the checked entry and committed straight on the default branch, all
//            apps of the run in one commit, with the token of the catalog's GitHub App (PUSH_TOKEN), the one actor the
//            rules of that branch let past them. Without that token, when the push is refused, or while the batch pull
//            request is open, they go to the batch pull request (BATCH_BRANCH) instead. Then the check state for the
//            next run. Without --direct or --batch each app gets a pull request of its own on mdm/<id>, as before.
//
// Usage: node tools/mdm-refresh.ts find-state --repo <owner/name>          (prints the artifact id of the check state)
//        node tools/mdm-refresh.ts plan --out plan.json [--state <mdm-checked.json>] [--versions <versions.json>] [--ids "a b"]
//        node tools/mdm-refresh.ts plan --backfill --out plan.json [--state <mdm-checked.json>] [--max 24 | --linux]
//        node tools/mdm-refresh.ts open-pr --plan plan.json --dir <analyse output> --state-out <mdm-checked.json> [--direct | --batch] [--repo <owner/name> --base main | --dry-run]
//
// Withholding (open-pr --direct only): when a new version of an app whose facts were analysed before fails its signature
// or notarisation check, the analyse step also writes <id>.withhold.json (tools/verify.ts). open-pr then withholds that
// version: it opens the issue "Withheld: <id> <version>" (or finds the open one) and commits withheld/<id>.yaml with
// withheld_by CI_BY and that issue, straight on the default branch, so status.json marks the version for every reader
// (tools/withheld.ts). Not when a withheld/<id>.yaml is there already, when a person accepted that version in
// accepted/<id>.yaml (tools/accepted.ts), or when the check state already saw that version fail: a hold a person lifted
// by removing the file does not come back an hour later. Once a later analysis of the app passes at another version,
// open-pr removes its own file and closes the issue; a file a maintainer wrote stays.
//
// The backfill (plan --backfill, open-pr --batch): when the detection gets better (mdm.ts DETECTOR), the apps whose facts
// were read with an older one are read again, MAX_BY_HAND per run, the ones read longest ago first, and every app whose
// facts changed goes into one pull request (BATCH_BRANCH) instead of one per app. The workflow starts the next run until
// none is left. The hourly runs leave these apps to it; an app with a new version is read with the current detection
// there anyway, and its check then counts for the backfill too.
//
// The privacy re-read (plan --backfill --linux): when a detection only changed the privacy part (mdm.ts FULL_DETECTOR stays),
// the apps whose other facts were read with FULL_DETECTOR or later get their privacy read again on Linux
// (tools/mdm-reread.ts), all in one run, from the very file macOS read; the rest of their facts stays. Their files say so
// in analysed.privacy_reread. Apps it leaves out (the vendor serves a newer file, 7-Zip cannot open it) are read with the
// current detection by the hourly runs at their next version, or by a macOS backfill.
import { appendFileSync, existsSync, lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse } from "yaml";
import { checkMdmEntry, DETECTOR, effectiveDetector, readEntry, rereadable, type MdmEntry } from "./mdm.ts";
import { checkRecipe, compareVersions, type Recipe } from "./recipe.ts";
import { checkBotPrs, type Pushed } from "./bot-pr.ts";
import { CI_BY, CI_REASONS, loadWithholdings, type Withholding } from "./withheld.ts";
import { acceptedVersions } from "./accepted.ts";

const ROOT = resolve(import.meta.dirname, "..");
/**
 * The daily macOS budget: the workflow runs every hour and takes at most this many apps, one macOS job each, so at most
 * about 48 a day and never more than 2 macOS runners for background work. The rest waits for the next run, the longest
 * waiting first. By hand (--max) up to MAX_BY_HAND.
 */
export const MAX_APPS = 2;
export const MAX_BY_HAND = 24;
export const GROUP_SIZE = 1;
/**
 * A privacy re-read on Linux (plan --backfill --linux) takes every app it can in one run: it needs no Mac, about five
 * seconds an app, so LINUX_GROUP_SIZE apps per job.
 */
export const LINUX_MAX = 2000;
export const LINUX_GROUP_SIZE = 40;
/** A failed analysis of the same version is tried again after this long. */
export const RETRY_FAILED = 7 * 86400_000;
export const STATE_ARTIFACT = "mdm-checked";
export const WORKFLOW_FILE = "mdm.yml";
export const branchOf = (id: string) => `mdm/${id}`;
/** The one branch of a batch run (--batch): no recipe id has an underscore, so it is never an app's branch. */
export const BATCH_BRANCH = "mdm/_backfill";
/** How long plan may spend hashing downloads in all. */
const HASH_BUDGET = 15 * 60_000;
const PARALLEL = 8;
const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+() -]{0,59}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const ETAG_RE = /^(?!W\/)[\x21-\x7e]{1,200}$/;
const MAX_FILE = 200_000;
const MAX_STATE = 2 * 1024 * 1024;
const PR_BODY_MAX = 60_000;

// ---------------------------------------------------------------------------------------------------------------
// The check state: per app what was last checked, and with what result.

export interface Checked {
  /** The version that was checked: the app's own after an analysis, the source's after a failed one. */
  version: string | null;
  sha256: string | null;
  at: string;
  result: "analysed" | "failed";
  /** What a HEAD said about that file, for an app without a version to compare. */
  size?: number;
  last_modified?: string;
  etag?: string;
  /** The detection an analysis read the facts with (mdm.ts DETECTOR); absent: 1, the Info.plist only. */
  detector?: number;
  /**
   * After an analysis: `same` when the facts were equal to the ones in mdm/ (nothing written), `new` when they were
   * written (on the default branch or in a pull request). Absent in a state from before this field. The catalog site
   * reads it to say whether an app's configuration profile still holds for the version that was checked.
   */
  facts?: "same" | "new";
}
export type CheckState = Map<string, Checked>;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** One entry of the state, rebuilt from known fields only; null when anything does not fit. */
export function checkChecked(v: unknown): Checked | null {
  if (!isObj(v)) return null;
  if (Object.keys(v).some((k) => !["version", "sha256", "at", "result", "size", "last_modified", "etag", "detector", "facts"].includes(k))) return null;
  if (!(v.version === null || (typeof v.version === "string" && VERSION_RE.test(v.version)))) return null;
  if (!(v.sha256 === null || (typeof v.sha256 === "string" && SHA_RE.test(v.sha256)))) return null;
  if (typeof v.at !== "string" || !TIME_RE.test(v.at) || Number.isNaN(Date.parse(v.at))) return null;
  if (v.result !== "analysed" && v.result !== "failed") return null;
  const c: Checked = { version: v.version, sha256: v.sha256, at: v.at, result: v.result };
  if (v.size !== undefined) {
    if (!Number.isSafeInteger(v.size) || (v.size as number) < 1) return null;
    c.size = v.size as number;
  }
  if (v.last_modified !== undefined) {
    if (typeof v.last_modified !== "string" || !TIME_RE.test(v.last_modified)) return null;
    c.last_modified = v.last_modified;
  }
  if (v.etag !== undefined) {
    if (typeof v.etag !== "string" || !ETAG_RE.test(v.etag)) return null;
    c.etag = v.etag;
  }
  if (v.detector !== undefined) {
    if (!Number.isInteger(v.detector) || (v.detector as number) < 1 || (v.detector as number) > 1000) return null;
    c.detector = v.detector as number;
  }
  if (v.facts !== undefined) {
    if (v.result !== "analysed" || (v.facts !== "same" && v.facts !== "new")) return null;
    c.facts = v.facts;
  }
  return c;
}

/** The state from an artifact (untrusted): entries that do not fit, or of no recipe, are dropped one by one. */
export function readState(raw: unknown, recipes: Map<string, Recipe>): CheckState {
  const out: CheckState = new Map();
  if (!isObj(raw)) return out;
  for (const [id, v] of Object.entries(raw)) {
    const c = ID_RE.test(id) && recipes.has(id) ? checkChecked(v) : null;
    if (c) out.set(id, c);
  }
  return out;
}

export const stateJson = (s: CheckState): string => JSON.stringify(Object.fromEntries([...s].sort(([a], [b]) => (a < b ? -1 : 1))), null, 2) + "\n";

// ---------------------------------------------------------------------------------------------------------------
// plan

export type Resolve = (r: Recipe) => Promise<{ url: string; version: string | null }>;
export interface HeadInfo {
  size?: number;
  lastModified?: string;
  etag?: string;
}
export type HeadFn = (url: string) => Promise<HeadInfo>;
export type Hash = (url: string) => Promise<string>;

export interface Todo {
  id: string;
  /** Why it is analysed again, for the run summary: from checked values and fixed text only. */
  why: string;
  /** What the sources say will be analysed; recorded as checked when the analysis fails. */
  version: string | null;
  sha256: string | null;
}
export interface RefreshPlan {
  todo: Todo[];
  waiting: { id: string; why: string }[];
  /** How many apps were found unchanged since their last check. */
  current: number;
  /** The check state brought up to date with what plan confirmed. */
  state: Record<string, Checked>;
}

export interface PlanOptions {
  resolve: Resolve;
  head: HeadFn;
  hash: Hash;
  /** The signed versions.json by id (its version), or null when it could not be used. */
  versions: Map<string, { version: string }> | null;
  state?: CheckState;
  /** Only these recipes, each analysed again whatever its sources say. */
  ids?: string[];
  max?: number;
  hashBudget?: number;
  now?: () => number;
  warn?: (m: string) => void;
}

const isExtractOrPage = (r: Recipe) => typeof r.install.version_from === "object" && (r.install.version_from.type === "extract" || r.install.version_from.type === "page");
const oneLine = (s: string) => s.replace(/[\r\n]+/g, " ").slice(0, 300);

/** The checked entry of a recipe from a reader, or why there is none that counts as analysed. */
function analysedEntry(r: Recipe, read: (id: string) => unknown): { entry: MdmEntry } | { why: string } {
  let raw: unknown;
  try {
    raw = read(r.id);
  } catch {
    return { why: "its mdm file cannot be read" };
  }
  if (raw === undefined) return { why: "it has no MDM facts yet" };
  try {
    const entry = checkMdmEntry(raw, r);
    if (entry.status === "pending") return { why: "its MDM facts are pending" };
    if (entry.status === "failed") return { why: `its last analysis failed (${entry.reason})` };
    return { entry };
  } catch {
    return { why: "its mdm file does not pass the check" };
  }
}

/** Whether a HEAD shows the very file that was checked: the same size and Last-Modified, or else the same strong ETag. */
function sameHead(c: Checked, h: HeadInfo): boolean {
  if (c.size !== undefined && c.last_modified !== undefined) return c.size === h.size && c.last_modified === h.lastModified;
  return c.etag !== undefined && c.etag === h.etag;
}
const headFields = (h: HeadInfo) => ({
  ...(h.size !== undefined && { size: h.size }),
  ...(h.lastModified !== undefined && { last_modified: h.lastModified }),
  ...(h.etag !== undefined && !(h.size !== undefined && h.lastModified !== undefined) && { etag: h.etag }),
});

/**
 * Which apps to analyse again. Never throws over one app: a source that fails is a warning and the app waits for the
 * next run. Each source is asked once; downloads are only hashed, one at a time, until the budget is spent.
 */
export async function planRefresh(recipes: Recipe[], read: (id: string) => unknown, o: PlanOptions): Promise<RefreshPlan> {
  const now = o.now ?? Date.now;
  const warn = o.warn ?? (() => {});
  const max = o.max ?? MAX_APPS;
  const state: CheckState = new Map(o.state ?? []);
  const out: RefreshPlan = { todo: [], waiting: [], current: 0, state: {} };
  const due: (Todo & { at: string })[] = [];
  const toHash: { r: Recipe; last: Checked | null; url: string; version: string | null; why: string }[] = [];

  const wanted = o.ids ? new Set(o.ids) : null;
  if (wanted) for (const id of wanted) if (!recipes.some((r) => r.id === id)) warn(`${id}: no such recipe`);
  const list = [...recipes].filter((r) => !wanted || wanted.has(r.id)).sort((a, b) => (a.id < b.id ? -1 : 1));

  /** Something new (or never checked) goes on the list; nothing new after a failure only once a week. */
  const decide = (r: Recipe, last: Checked | null, isNew: boolean, why: string, version: string | null, sha256: string | null) => {
    if (isNew || last === null) return void due.push({ id: r.id, why, version, sha256, at: last?.at ?? "" });
    if (last.result === "failed") {
      if (now() - Date.parse(last.at) >= RETRY_FAILED) due.push({ id: r.id, why: `its analysis of ${last.version ?? "this file"} failed a week ago or longer`, version, sha256, at: last.at });
      else out.waiting.push({ id: r.id, why: "its last analysis failed less than a week ago" });
      return;
    }
    // Nothing new. Facts read with an older detection are read again by the backfill (planBackfill), all in one pull
    // request, not here one pull request per app.
    out.current++;
  };

  const checkOne = async (r: Recipe) => {
    const a = analysedEntry(r, read);
    if (wanted) return void due.push({ id: r.id, why: "asked for by hand", version: null, sha256: null, at: "" });
    const fromFile: Checked | null = "entry" in a ? { version: a.entry.analysed!.version, sha256: a.entry.analysed!.source_sha256, at: a.entry.analysed!.at, result: "analysed", ...(a.entry.analysed!.detector !== undefined && { detector: effectiveDetector(a.entry.analysed) }) } : null;
    const last = state.get(r.id) ?? fromFile;
    // Never analysed and never tried: first in line.
    if (!last) return void due.push({ id: r.id, why: "why" in a ? a.why : "never checked", version: null, sha256: null, at: "" });
    if (isExtractOrPage(r)) {
      if (o.versions === null) return void out.waiting.push({ id: r.id, why: "versions.json could not be used" });
      const v = o.versions.get(r.id);
      // versions.json describes no bytes: the version decides.
      if (v) return decide(r, last, v.version !== last.version, `versions.json names another version (${v.version}) than the one checked for ${last.version ?? "?"}`, v.version, null);
    }
    let found: { url: string; version: string | null };
    try {
      found = await Promise.race([o.resolve(r), new Promise<never>((_, no) => setTimeout(() => no(new Error("the source did not answer in 60 seconds")), 60_000).unref())]);
    } catch (e) {
      warn(`${r.id}: ${oneLine((e as Error).message)}; its MDM facts are checked again in the next run`);
      return void out.waiting.push({ id: r.id, why: "its source did not answer" });
    }
    if (found.version !== null && !isExtractOrPage(r)) {
      if (!VERSION_RE.test(found.version)) return void out.waiting.push({ id: r.id, why: "its source gives a version that is not valid" });
      if (last.version !== null) return decide(r, last, compareVersions(found.version, last.version) > 0, `version ${found.version}, checked was ${last.version}`, found.version, null);
    }
    toHash.push({ r, last, url: found.url, version: found.version, why: isExtractOrPage(r) ? "versions.json does not list it" : "its source gives no version to compare" });
  };

  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(PARALLEL, list.length) }, async () => {
      while (next < list.length) await checkOne(list[next++]!);
    }),
  );

  const until = now() + (o.hashBudget ?? HASH_BUDGET);
  // Every run starts hashing at another app (by its six-hour slot), so a budget spent on slow servers never leaves the
  // same apps unchecked for ever.
  toHash.sort((a, b) => (a.r.id < b.r.id ? -1 : 1));
  const start = toHash.length ? Math.floor(now() / (6 * 3600_000)) % toHash.length : 0;
  for (const { r, last, url, version, why } of [...toHash.slice(start), ...toHash.slice(0, start)]) {
    try {
      // A HEAD is only a shortcut: a server that refuses it (403, 405) still gets its file hashed.
      const h = await o.head(url).catch((): HeadInfo => ({}));
      if (last && sameHead(last, h)) {
        decide(r, last, false, "", version, last.sha256);
        continue;
      }
      if (now() >= until) {
        out.waiting.push({ id: r.id, why: `${why}, and there was no time left to hash its download` });
        continue;
      }
      const sha = await o.hash(url);
      if (!SHA_RE.test(sha)) throw new Error("not a SHA-256");
      if (last && sha === last.sha256) {
        // The same file: remember what the HEAD says now, so next time no hash is needed.
        state.set(r.id, { version: last.version, sha256: last.sha256, at: last.at, result: last.result, ...headFields(h), ...(last.detector !== undefined && { detector: last.detector }), ...(last.facts !== undefined && { facts: last.facts }) });
        decide(r, last, false, "", version, sha);
      } else decide(r, last, true, `${why}; the download is another file than the one checked for ${last?.version ?? "?"}`, version, sha);
    } catch (e) {
      warn(`${r.id}: ${oneLine((e as Error).message)}; its MDM facts are checked again in the next run`);
      out.waiting.push({ id: r.id, why: "its download could not be hashed" });
    }
  }

  // Never checked first (at ""), then the ones checked longest ago; ties by id, so the order is the same every run.
  due.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id < b.id ? -1 : 1));
  for (const { at: _at, ...d } of due) {
    if (out.todo.length < max) out.todo.push(d);
    else out.waiting.push({ id: d.id, why: `${d.why}; more than ${max} apps in this run` });
  }
  out.waiting.sort((a, b) => (a.id < b.id ? -1 : 1));
  out.state = Object.fromEntries([...state].sort(([a], [b]) => (a < b ? -1 : 1)));
  return out;
}

/**
 * The backfill: only apps whose facts were read with an older detection than DETECTOR (in the check state, or else in
 * their mdm file), the ones read longest ago first, at most `max`. No source is asked: the analysis reads whatever the
 * vendor serves now. Apps that are pending or failed are left to the hourly runs. The check state is handed on as it is.
 */
export function planBackfill(recipes: Recipe[], read: (id: string) => unknown, state: CheckState, max: number, o: { linux?: boolean } = {}): RefreshPlan & { more: number } {
  const due: { id: string; at: string; detector: number }[] = [];
  for (const r of recipes) {
    const a = analysedEntry(r, read);
    if (!("entry" in a)) continue;
    // On Linux only the privacy part is read again, from the file macOS read the rest from (tools/mdm-reread.ts).
    if (o.linux && !rereadable(a.entry.analysed)) continue;
    const last = state.get(r.id) ?? { result: "analysed", at: a.entry.analysed!.at, detector: effectiveDetector(a.entry.analysed) };
    if (last.result !== "analysed" || (last.detector ?? 1) >= DETECTOR) continue;
    due.push({ id: r.id, at: last.at, detector: last.detector ?? 1 });
  }
  due.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id < b.id ? -1 : 1));
  const why = (d: { detector: number }) => `its facts were read with an older detection (${d.detector}, now ${DETECTOR})`;
  return {
    todo: due.slice(0, max).map((d) => ({ id: d.id, why: why(d), version: null, sha256: null })),
    waiting: due.slice(max).map((d) => ({ id: d.id, why: `${why(d)}; more than ${max} apps in this run` })).sort((a, b) => (a.id < b.id ? -1 : 1)),
    current: recipes.length - due.length,
    state: Object.fromEntries([...state].sort(([a], [b]) => (a < b ? -1 : 1))),
    more: Math.max(0, due.length - max),
  };
}

/** The todo list in groups of GROUP_SIZE, as the workflow's matrix: [{group: 1, ids: "a b c"}, ...]. */
export function groups(todo: { id: string }[], size = GROUP_SIZE): { group: number; ids: string }[] {
  const out: { group: number; ids: string }[] = [];
  for (let i = 0; i < todo.length; i += size) out.push({ group: i / size + 1, ids: todo.slice(i, i + size).map((t) => t.id).join(" ") });
  return out;
}

/** The todo of a plan that crossed a job boundary: only existing recipes, each once, with checked values. */
export function planTodo(raw: unknown, recipes: Map<string, Recipe>): Todo[] {
  const todo = isObj(raw) && Array.isArray(raw.todo) ? raw.todo : [];
  const out: Todo[] = [];
  for (const t of todo) {
    if (!isObj(t) || typeof t.id !== "string" || !ID_RE.test(t.id) || !recipes.has(t.id) || out.some((x) => x.id === t.id)) continue;
    const version = typeof t.version === "string" && VERSION_RE.test(t.version) ? t.version : null;
    const sha256 = typeof t.sha256 === "string" && SHA_RE.test(t.sha256) ? t.sha256 : null;
    out.push({ id: t.id, why: "", version, sha256 });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// open-pr

/** The fields that say what an app needs, in the order a reviewer reads them. */
const FACTS = ["code", "helpers", "declared_privacy", "detected_privacy", "system_extensions", "app_extensions", "kernel_extensions", "background_items", "notifications", "notification_senders"] as const;

/**
 * A fact in a form where order does not count: lists sorted by their JSON. An app read twice may list its background
 * items or helpers in another order (the install part comes from a directory listing); that is not a change.
 */
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
  if (isObj(v)) return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])]));
  return v;
}
/**
 * A fact as it is compared. Privacy read from the code counts by service and level only: its evidence names paths
 * that change with every version (Versions/159.0.8154.60/...), and facts read before the code was read count as
 * nothing found, so a new detection that finds nothing opens no pull request. So do app extensions and notification
 * senders, which came with DETECTOR 4.
 */
const comparable = (e: MdmEntry, k: (typeof FACTS)[number]): unknown => {
  if (k === "detected_privacy") return (e.detected_privacy ?? []).map((d) => `${d.service} ${d.level}`);
  // Facts that came with a later detection: absent counts as nothing found, as for detected_privacy.
  if (k === "app_extensions" || k === "notification_senders") return e[k] ?? [];
  return e[k];
};
/** The facts that differ between two analysed entries, order of lists ignored. */
export const changedFacts = (a: MdmEntry, b: MdmEntry): string[] => FACTS.filter((k) => !isDeepStrictEqual(canonical(comparable(a, k)), canonical(comparable(b, k))));

export interface Change {
  id: string;
  from: string | null;
  to: string | null;
  /** The facts that differ; empty for a first analysis. */
  changed: string[];
  first: boolean;
  /** Read again with a newer detection than the facts it replaces (mdm.ts DETECTOR). */
  redetected?: boolean;
}
export interface Collected {
  /** mdm/<id>.json to write, per app, with what changed. Their check is recorded once the pull request is there. */
  writes: { id: string; data: Buffer; change: Change; checked: Checked }[];
  /** Apps whose facts stay as they are: checked now (equal facts, or a failed analysis), with why. */
  settled: { id: string; why: string; checked: Checked | null }[];
  unexpected: string[];
  /** Versions whose check failed on the signature or the notarisation (<id>.withhold.json), already checked. */
  holds: Hold[];
  /** Apps whose analysis passed, with the version it passed at (the source's where it gave one, and the app's). */
  passed: { id: string; versions: string[] }[];
}
export interface Hold {
  id: string;
  version: string;
  reason: (typeof CI_REASONS)[number];
}

/** One <id>.withhold.json of the analyse step, untrusted: only an id, a version and a reason, each as it must be. */
export function checkHold(v: unknown, id: string): Hold | null {
  if (!isObj(v) || Object.keys(v).some((k) => !["id", "version", "reason"].includes(k))) return null;
  if (v.id !== id || typeof v.version !== "string" || !VERSION_RE.test(v.version)) return null;
  if (!(CI_REASONS as readonly unknown[]).includes(v.reason)) return null;
  return { id, version: v.version, reason: v.reason as Hold["reason"] };
}

/**
 * Reads the analyse output (one <id>.json per app, from any number of groups in one folder) for the planned apps.
 * Every file is untrusted: a regular file of limited size whose entry passes checkMdmEntry as "analysed" for the recipe
 * on the default branch. Compared with `base` (the entry the facts would replace: on the default branch, or on the app's
 * open pull request), order of lists ignored: equal facts only count as checked. Analysed facts are never replaced by a
 * failed analysis or by one whose install test did not finish. Advice a person added to the base entry is kept.
 */
export function collect(dir: string, todo: Todo[], recipes: Map<string, Recipe>, base: (id: string) => unknown, now: number): Collected {
  const out: Collected = { writes: [], settled: [], unexpected: [], holds: [], passed: [] };
  const at = iso(now);
  const names = existsSync(dir) ? readdirSync(dir) : [];
  out.unexpected = names.filter((n) => !todo.some((t) => n === `${t.id}.json` || n === `${t.id}.withhold.json`)).sort();
  for (const t of todo) {
    const r = recipes.get(t.id)!;
    const failed = (why: string) => void out.settled.push({ id: t.id, why, checked: { version: t.version, sha256: t.sha256, at, result: "failed" } });
    const file = join(dir, `${t.id}.json`);
    try {
      const st = lstatSync(file);
      if (!st.isFile() || st.size > MAX_FILE) throw new Error();
    } catch {
      // The runner stopped before this app: not a result, so it is planned again in the next run.
      out.settled.push({ id: t.id, why: "the run wrote no facts for it", checked: null });
      continue;
    }
    let entry: MdmEntry;
    try {
      entry = checkMdmEntry(JSON.parse(readFileSync(file, "utf8")), r);
    } catch {
      failed("the facts from the run do not pass the check");
      continue;
    }
    if (entry.status !== "analysed") {
      failed(entry.status === "failed" ? `the analysis failed (${entry.reason})` : "the run did not analyse it");
      if (entry.status === "failed") {
        const holdFile = join(dir, `${t.id}.withhold.json`);
        try {
          const st = lstatSync(holdFile);
          const hold = st.isFile() && st.size <= MAX_FILE ? checkHold(JSON.parse(readFileSync(holdFile, "utf8")), t.id) : null;
          // The source's version where it gave one: that is the version a reader compares with.
          if (hold) out.holds.push(t.version ? { ...hold, version: t.version } : hold);
        } catch {
          // no hold
        }
      }
      continue;
    }
    out.passed.push({ id: t.id, versions: [...new Set([t.version, entry.analysed!.version].filter((v): v is string => typeof v === "string"))] });
    const a = analysedEntry(r, base);
    const old = "entry" in a ? a.entry : null;
    if (old?.analysed!.method === "install" && entry.analysed!.method !== "install") {
      failed("the install test did not finish, and the facts it found before would be lost");
      continue;
    }
    // What plan compared with is what is recorded: the source's version where it gave one (a feed may number otherwise
    // than the app, and must then not look new every run), else the app's; the same for the file.
    const checked: Checked = { version: t.version ?? entry.analysed!.version, sha256: t.sha256 ?? entry.analysed!.source_sha256, at, result: "analysed", ...(entry.analysed!.detector !== undefined && { detector: effectiveDetector(entry.analysed) }) };
    if (old) {
      const changed = changedFacts(old, entry);
      const redetected = effectiveDetector(old.analysed) < effectiveDetector(entry.analysed);
      // Equal facts read with a newer detection are still written: the file then says which detection, on which
      // platform, read them (analysed.detector, analysed.privacy_reread), and a later backfill need not read them again.
      if (!changed.length && !redetected) {
        out.settled.push({ id: t.id, why: `facts unchanged at ${entry.analysed!.version ?? "?"}`, checked: { ...checked, facts: "same" } });
        continue;
      }
      // Advice is written by a person, never by inspect(): it stays.
      entry.advice = old.advice;
      out.writes.push({ id: t.id, data: Buffer.from(JSON.stringify(entry, null, 2) + "\n"), change: { id: t.id, from: old.analysed!.version, to: entry.analysed!.version, changed, first: false, ...(redetected && { redetected: true }) }, checked: { ...checked, facts: "new" } });
    } else {
      out.writes.push({ id: t.id, data: Buffer.from(JSON.stringify(entry, null, 2) + "\n"), change: { id: t.id, from: null, to: entry.analysed!.version, changed: [], first: true }, checked: { ...checked, facts: "new" } });
    }
  }
  return out;
}

/** What open-pr does with withheld/: the files it writes (each with its issue still to find) and the ones it removes. */
export interface HoldPlan {
  add: Withholding[];
  lift: Withholding[];
}

/**
 * Which versions to withhold and which of its own holds to lift, from what this run found. `withheld` is withheld/ on the
 * default branch, `accepted` the versions people accepted (acceptedVersions), `before` the check state before this run,
 * and `analysedBefore` whether an app has analysed facts on the default branch: only an app that passed before is
 * withheld, so a recipe that never passed does not get a hold but stays a failing check.
 */
export function decideHolds(c: Pick<Collected, "holds" | "passed">, o: { withheld: Map<string, Withholding>; accepted: Map<string, Set<string>>; before: CheckState; analysedBefore: (id: string) => boolean; today: string }): HoldPlan {
  const out: HoldPlan = { add: [], lift: [] };
  for (const h of c.holds) {
    if (o.withheld.has(h.id) || o.accepted.get(h.id)?.has(`${h.reason} ${h.version}`) || !o.analysedBefore(h.id)) continue;
    // Seen failing before: either the hold is there, or a person removed it. Either way, not again.
    const b = o.before.get(h.id);
    if (b?.result === "failed" && (b.version === h.version || b.version === null)) continue;
    const note = h.reason === "signature" ? "The MDM check found that this version is not signed by the recipe's Team ID, or that its signature does not verify." : "The MDM check found that this version is not notarised by Apple.";
    out.add.push({ id: h.id, version: h.version, reason: h.reason, note, withheld_by: CI_BY, withheld_on: o.today });
  }
  for (const p of c.passed) {
    const w = o.withheld.get(p.id);
    if (w?.withheld_by === CI_BY && !p.versions.includes(w.version)) out.lift.push(w);
  }
  return out;
}

/** withheld/<id>.yaml as the MDM check writes it; every text in double quotes (JSON's are YAML's). */
export function withholdingYaml(w: Withholding): string {
  const q = (v: string) => JSON.stringify(v);
  return [
    `# Set by the hourly MDM check (tools/mdm-refresh.ts). To lift it: remove this file and accept the version in accepted/${w.id}.yaml.`,
    `id: ${w.id}`,
    `version: ${q(w.version)}`,
    `reason: ${w.reason}`,
    ...(w.note ? [`note: ${q(w.note)}`] : []),
    `withheld_by: ${q(w.withheld_by)}`,
    `withheld_on: ${q(w.withheld_on)}`,
    ...(w.issue ? [`issue: ${w.issue}`] : []),
    "",
  ].join("\n");
}

/** The title of the issue of a hold the check set. */
export const holdTitle = (id: string, version: string) => `Withheld: ${id} ${version}`;

/** The body of that issue: what was found, what a reader does, and how a person lifts it. */
export function holdBody(w: Withholding, runUrl: string): string {
  return [
    `The hourly MDM check withheld version \`${w.version}\` of \`${w.id}\`: ${w.note ?? w.reason}${runUrl ? ` ([run log](${runUrl}))` : ""}`,
    "",
    `\`withheld/${w.id}.yaml\` marks it in \`status.json\` (reason \`${w.reason}\`): a reader neither installs nor updates to this version and keeps the version that is installed. Another version is not withheld, so a fix from the vendor comes through on its own; the check then removes the file and closes this issue.`,
    "",
    `If this version is fine after all, a maintainer removes \`withheld/${w.id}.yaml\` and adds to \`accepted/${w.id}.yaml\`, in one pull request:`,
    "",
    "```yaml",
    `- finding: ${w.reason}`,
    `  version: ${JSON.stringify(w.version)}`,
    `  reason: <why this version is fine, as checked fact>`,
    `  accepted_by: <your GitHub login>`,
    `  accepted_on: "<YYYY-MM-DD>"`,
    `  reference_url: <the link of this issue>`,
    "```",
  ].join("\n");
}

const LABELS: Record<(typeof FACTS)[number], string> = {
  code: "designated requirement",
  helpers: "helpers",
  declared_privacy: "privacy permissions",
  detected_privacy: "privacy permissions read from the code",
  system_extensions: "system extensions",
  app_extensions: "app extensions",
  kernel_extensions: "kernel extensions",
  background_items: "background items",
  notifications: "notifications",
  notification_senders: "bundles that post notifications",
};

/** What changed for one app, in a line of a batch pull request or a commit message. */
const what = (c: Change): string =>
  c.first ? "first facts" : c.changed.length ? `${c.changed.map((k) => LABELS[k as keyof typeof LABELS]).join(", ")}${c.redetected ? " (newer detection)" : ""}` : "the same facts, read with a newer detection";

/** The pull request text of one app. Everything in it comes from a checked entry (id, versions) and fixed text. */
export function prBody(c: Change, runUrl: string): string {
  const v = (s: string | null) => (s === null ? "?" : `\`${s}\``);
  const lines = [
    c.first
      ? `First MDM facts for \`${c.id}\`, read at version ${v(c.to)}.`
      : c.redetected && !c.changed.length
      ? `The MDM facts of \`${c.id}\` were read again at version ${v(c.to)} with a newer detection, which found the same as before. Only the record of how they were read changed.`
      : c.redetected
      ? `The MDM facts of \`${c.id}\` were read again at version ${v(c.to)} with a newer detection, which found other facts than before: **${c.changed.map((k) => LABELS[k as keyof typeof LABELS]).join(", ")}**. The app did not necessarily change; the catalog now reads more of it. An administrator may have to change a profile for this app.`
      : `The MDM facts of \`${c.id}\` changed with version ${v(c.to)} (they were read at ${v(c.from)}): **${c.changed.map((k) => LABELS[k as keyof typeof LABELS]).join(", ")}**. An administrator may have to change a profile for this app.`,
    "",
    `Read on a throwaway macOS runner after the app was downloaded, checked and installed (\`tools/verify.ts --install --mdm\`)${runUrl ? `, [run log](${runUrl})` : ""}. The file passed \`checkMdmEntry\` against the recipe and was written again from the checked entry.`,
    "",
    "Merging this makes a new catalog release: `mdm.json` shares its sequence with `recipes.json`. A pull request opened by a workflow does not start the other workflows; close and reopen it to run the checks. A later run that finds other facts for this app adds a commit to this branch.",
  ];
  const body = lines.join("\n") + "\n";
  return body.length > PR_BODY_MAX ? body.slice(0, PR_BODY_MAX) : body;
}

/** The text of the one pull request of a batch run, or of a comment that adds a run to it. Only checked values. */
export function batchBody(changes: Change[], runUrl: string, more: boolean): string {
  const v = (s: string | null) => (s === null ? "?" : `\`${s}\``);
  const line = (c: Change) => `- \`${c.id}\` at ${v(c.to)}: ${what(c)}`;
  const head = more
    ? `${changes.length} more app${changes.length === 1 ? "" : "s"} read again${runUrl ? ` ([run log](${runUrl}))` : ""}:`
    : [
        "MDM facts read again, collected in one pull request instead of one per app: normally they are committed straight on the default branch, and they come here when that could not be done (no token of the catalog's GitHub App, or the push was refused) or during a backfill. A macOS run reads everything on a throwaway macOS runner (`tools/verify.ts --install --mdm`); a privacy re-read reads only the privacy again (what the code shows and the localized usage descriptions), on Linux, from the very file macOS checked (`tools/mdm-reread.ts`, recorded in `analysed.privacy_reread`). Every file passed `checkMdmEntry` against its recipe and was written again from the checked entry. Only apps whose facts changed, or that were read with a newer detection, are in it. While this pull request is open, later runs add their apps here instead of committing them.",
        "",
        "Where it says newer detection, the app did not necessarily change: the catalog now reads more of it (privacy permissions read from the code). An administrator may have to change a profile for these apps; the privacy profile only grants what the app's Info.plist declares as well.",
        "",
        "Merging this makes a new catalog release. A pull request opened by a workflow does not start the other workflows; close and reopen it to run the checks. Later runs add their apps to this branch until it is merged.",
        "",
        `${changes.length} app${changes.length === 1 ? "" : "s"}${runUrl ? ` ([run log](${runUrl}))` : ""}:`,
      ].join("\n");
  const body = `${head}\n\n${changes.map(line).join("\n")}\n`;
  return body.length > PR_BODY_MAX ? body.slice(0, PR_BODY_MAX) : body;
}

/** Most changed apps a direct commit names one by one; the rest are counted. */
const COMMIT_LIST_MAX = 60;

/**
 * The message of the one commit that puts a run's changed facts straight on the default branch. Only checked values.
 * The subject names the apps, the body one line per app with what changed, so `git log -- mdm/<id>.json` reads like
 * the app's history on the site.
 */
export function commitMessage(changes: Change[], runUrl: string): string {
  const v = (s: string | null) => s ?? "?";
  const ids = changes.map((c) => c.id);
  const subject = `MDM facts of ${changes.length} app${changes.length === 1 ? "" : "s"}: ${ids.slice(0, 5).join(", ")}${ids.length > 5 ? ", ..." : ""}`;
  const line = (c: Change) => `- ${c.id} at ${v(c.to)}: ${what(c)}`;
  const shown = changes.slice(0, COMMIT_LIST_MAX).map(line);
  if (changes.length > COMMIT_LIST_MAX) shown.push(`- and ${changes.length - COMMIT_LIST_MAX} more`);
  return [subject, "", "Read again (on a throwaway macOS runner, or the privacy alone on Linux: analysed.privacy_reread); every entry passed checkMdmEntry against its recipe.", "", ...shown, ...(runUrl ? ["", runUrl] : [])].join("\n");
}

// ---------------------------------------------------------------------------------------------------------------

function loadRecipes(): Recipe[] {
  return readdirSync(join(ROOT, "recipes"))
    .filter((f) => f.endsWith(".yaml"))
    .sort()
    .map((f) => checkRecipe(f, parse(readFileSync(join(ROOT, "recipes", f), "utf8"))));
}
const arg = (a: string[], k: string): string => {
  const i = a.indexOf(k);
  return i >= 0 ? (a[i + 1] ?? "") : "";
};
const summary = (text: string) => {
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text + "\n");
};
const warnLine = (m: string) => console.log(`${process.env.GITHUB_ACTIONS ? "::warning::" : "warning: "}${oneLine(m)}`);
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;
const github = (repo: string, token: string) => async (method: string, path: string, body?: unknown, okStatus: number[] = []) => {
  const res = await fetch(`https://api.github.com/repos/${repo}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok && !okStatus.includes(res.status)) throw new Error(`${method} ${path}: HTTP ${res.status} ${await res.text()}`);
  return res.status === 204 || res.status === 404 ? null : ((await res.json().catch(() => null)) as any);
};
type Api = ReturnType<typeof github>;
const repoAndToken = (a: string[]) => {
  const repo = arg(a, "--repo");
  const token = process.env.GITHUB_TOKEN;
  if (!token || !REPO_RE.test(repo)) throw new Error("--repo needs owner/name and GITHUB_TOKEN");
  return { repo, api: github(repo, token) };
};

/** A JSON file of an artifact or another job, or undefined when it is missing, too large or not JSON. */
function readJson(file: string): unknown {
  try {
    if (!file || !lstatSync(file).isFile() || lstatSync(file).size > MAX_STATE) return undefined;
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

/**
 * The newest check state this workflow left: an artifact of a run of mdm.yml itself (by workflow id), started by the
 * schedule or by hand, on the default branch of this repository (not a fork's branch of the same name). Prints its id,
 * or nothing when there is none. Any error of the API throws, so the workflow stops instead of starting from no state
 * and handing that on.
 */
async function mainFindState(a: string[]): Promise<void> {
  const { api } = repoAndToken(a);
  const repoInfo = await api("GET", "");
  const workflow = await api("GET", `/actions/workflows/${WORKFLOW_FILE}`);
  const list = await api("GET", `/actions/artifacts?name=${STATE_ARTIFACT}&per_page=30`);
  const arts = (Array.isArray(list?.artifacts) ? list.artifacts : []).sort((x: { created_at?: string }, y: { created_at?: string }) => String(y.created_at ?? "").localeCompare(String(x.created_at ?? "")));
  for (const art of arts) {
    if (art.expired || String(art.workflow_run?.id) === process.env.GITHUB_RUN_ID) continue;
    const run = await api("GET", `/actions/runs/${Number(art.workflow_run?.id)}`, undefined, [404]);
    if (!run || run.workflow_id !== workflow.id || !["schedule", "workflow_dispatch"].includes(run.event) || run.head_branch !== repoInfo.default_branch || run.head_repository?.id !== repoInfo.id) continue;
    const id = Number(art.id);
    if (!Number.isSafeInteger(id)) continue;
    console.log(id);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `artifact=${id}\n`);
    return;
  }
  warnLine("no check state from an earlier run: what was last checked is taken from the analysed block of each mdm file");
}

/** The signed versions.json by id, or null when it is missing or its signature does not check out. */
/**
 * The SHA-256 of the file behind `url`, only to tell this repository's own MDM state which file was analysed: every
 * hop https, at most 4 GB, nothing written to disk or parsed.
 */
async function sha256Of(url: string): Promise<string> {
  const { createHash } = await import("node:crypto");
  let cur = url;
  for (let hop = 0; hop < 10; hop++) {
    if (!cur.startsWith("https://")) throw new Error(hop ? "hash: redirected to a non-https URL" : "hash: not an https URL");
    const res = await fetch(cur, { redirect: "manual", headers: { "User-Agent": "oar-catalog-mdm", "Accept-Encoding": "identity" }, signal: AbortSignal.timeout(5 * 60_000) });
    if (res.status >= 300 && res.status < 400) {
      const to = res.headers.get("location");
      await res.body?.cancel();
      if (!to) throw new Error(`hash: HTTP ${res.status} without a Location`);
      cur = new URL(to, cur).href;
      continue;
    }
    if (!res.ok) throw new Error(`hash: HTTP ${res.status}`);
    const hash = createHash("sha256");
    let got = 0;
    for await (const chunk of res.body ?? []) {
      got += chunk.length;
      if (got > 4 * 1024 ** 3) {
        await res.body?.cancel().catch(() => {});
        throw new Error("hash: the file is larger than 4 GB");
      }
      hash.update(chunk);
    }
    return hash.digest("hex");
  }
  throw new Error("hash: more than 10 redirects");
}

async function signedVersions(file: string): Promise<Map<string, { version: string }> | null> {
  if (!file || !existsSync(file) || !existsSync(`${file}.sig`)) return null;
  const { loadKeys, signatureFailures } = await import("./signature.ts");
  const data = readFileSync(file);
  const why = signatureFailures(data, readFileSync(`${file}.sig`, "utf8"), loadKeys());
  if (why.length) {
    warnLine(`versions.json is not used: ${why.join("; ")}`);
    return null;
  }
  const doc = JSON.parse(data.toString("utf8")) as { versions?: unknown };
  const map = new Map<string, { version: string }>();
  for (const e of Array.isArray(doc.versions) ? doc.versions : []) {
    if (isObj(e) && typeof e.id === "string" && ID_RE.test(e.id) && typeof e.version === "string" && VERSION_RE.test(e.version)) map.set(e.id, { version: e.version });
  }
  return map;
}

async function mainPlan(a: string[]): Promise<void> {
  const out = arg(a, "--out");
  if (!out) throw new Error("plan needs --out");
  const idsArg = arg(a, "--ids").trim();
  if (idsArg && !idsArg.split(/\s+/).every((id) => ID_RE.test(id))) throw new Error("--ids: recipe ids separated by spaces");
  const maxText = arg(a, "--max").trim();
  const maxArg = maxText ? Number(maxText) : 0;
  if (maxText && !(Number.isInteger(maxArg) && maxArg >= 1 && maxArg <= MAX_BY_HAND)) throw new Error(`--max: a number from 1 to ${MAX_BY_HAND}`);
  const recipes = loadRecipes();
  if (a.includes("--backfill")) {
    const linux = a.includes("--linux");
    const p = planBackfill(recipes, (id) => readEntry(join(ROOT, "mdm"), id), readState(readJson(arg(a, "--state")), new Map(recipes.map((r) => [r.id, r]))), linux ? LINUX_MAX : maxArg || MAX_BY_HAND, { linux });
    const { more, ...plan } = p;
    writeFileSync(out, JSON.stringify(plan, null, 2) + "\n");
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `groups=${JSON.stringify(groups(p.todo, linux ? LINUX_GROUP_SIZE : GROUP_SIZE))}\nmore=${more}\n`);
    summary(`## MDM facts ${linux ? "privacy re-read on Linux" : "backfill"} (detection ${DETECTOR})\n\n${p.todo.length} to read again now, ${more} after this run.\n`);
    for (const t of p.todo) summary(`- \`${t.id}\`: ${oneLine(t.why)}`);
    return;
  }
  const { resolveDownload } = await import("./verify.ts");
  const { head } = await import("./versions.ts");
  const p = await planRefresh(recipes, (id) => readEntry(join(ROOT, "mdm"), id), {
    // A failure below HTTP (fetch failed, a reset) is tried twice more a few seconds apart, as tools/sources.ts does.
    resolve: async (r) => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await resolveDownload(r);
        } catch (e) {
          if (attempt >= 2 || !(e instanceof TypeError)) throw e;
          await new Promise((done) => setTimeout(done, 3_000 * 2 ** attempt));
        }
      }
    },
    head: (url) => head(url),
    hash: (url) => sha256Of(url),
    versions: await signedVersions(arg(a, "--versions")),
    state: readState(readJson(arg(a, "--state")), new Map(recipes.map((r) => [r.id, r]))),
    ...(idsArg ? { ids: idsArg.split(/\s+/) } : {}),
    ...(maxArg ? { max: maxArg } : {}),
    warn: warnLine,
  });
  writeFileSync(out, JSON.stringify(p, null, 2) + "\n");
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `groups=${JSON.stringify(groups(p.todo))}\nmore=0\n`);
  summary(`## MDM facts\n\n${p.todo.length} to analyse again, ${p.current} unchanged since their last check, ${p.waiting.length} waiting.\n`);
  for (const t of p.todo) summary(`- \`${t.id}\`: ${oneLine(t.why)}`);
  const byWhy = new Map<string, string[]>();
  for (const w of p.waiting) {
    const why = w.why.replace(/^.*; more than/, "more than");
    byWhy.set(why, [...(byWhy.get(why) ?? []), w.id]);
  }
  for (const [why, ids] of byWhy) summary(`- Waiting, ${oneLine(why)}: ${ids.length} (${ids.slice(0, 20).join(", ")}${ids.length > 20 ? ", ..." : ""})`);
}

/** The open pull request from a branch, or null. */
async function openPrOf(api: Api, repo: string, branch: string): Promise<{ number: number; html_url: string } | null> {
  const prs = await api("GET", `/pulls?state=open&head=${encodeURIComponent(`${repo.split("/")[0]}:${branch}`)}`);
  return Array.isArray(prs) && prs[0] ? prs[0] : null;
}
/** The open pull request from an app's branch, or null. */
const openPr = (api: Api, repo: string, id: string) => openPrOf(api, repo, branchOf(id));

/** mdm/<id>.json on a branch, as the entry it holds (untrusted, checked by collect), or undefined. */
async function fileOn(api: Api, branch: string, id: string): Promise<unknown> {
  const f = await api("GET", `/contents/mdm/${id}.json?ref=${encodeURIComponent(branch)}`, undefined, [404]);
  if (!f || typeof f.content !== "string" || f.size > MAX_FILE) return undefined;
  try {
    return JSON.parse(Buffer.from(f.content, "base64").toString("utf8"));
  } catch {
    return undefined;
  }
}

/**
 * One app's facts on its branch: on top of its open pull request, or else a new commit on the default branch (a
 * branch left by a closed or merged pull request is moved). One commit through the API: GitHub signs it, and nothing
 * from the macOS run is checked out or run.
 */
async function writeApp(api: Api, repo: string, base: string, w: Collected["writes"][number], pr: { number: number; html_url: string } | null, runUrl: string): Promise<{ url: string; branch: string; sha: string }> {
  const branch = branchOf(w.id);
  const existing = (await api("GET", `/git/ref/heads/${encodeURIComponent(branch)}`, undefined, [404]))?.object?.sha as string | undefined;
  const parent = pr && existing ? existing : ((await api("GET", `/git/ref/heads/${encodeURIComponent(base)}`)).object.sha as string);
  const parentTree = (await api("GET", `/git/commits/${parent}`)).tree.sha as string;
  const blob = await api("POST", "/git/blobs", { content: w.data.toString("base64"), encoding: "base64" });
  const tree = await api("POST", "/git/trees", { base_tree: parentTree, tree: [{ path: `mdm/${w.id}.json`, mode: "100644", type: "blob", sha: blob.sha }] });
  const what = w.change.first ? "first facts" : w.change.changed.join(", ");
  const commit = await api("POST", "/git/commits", { message: `MDM facts of ${w.id}: ${what} at ${w.change.to ?? "?"}\n\nRead again after an app update by the MDM job; the entry passed checkMdmEntry.`, tree: tree.sha, parents: [parent] });
  if (existing) await api("PATCH", `/git/refs/heads/${branch}`, { sha: commit.sha, force: !pr });
  else await api("POST", "/git/refs", { ref: `refs/heads/${branch}`, sha: commit.sha });
  if (pr) {
    await api("POST", `/issues/${pr.number}/comments`, { body: prBody(w.change, runUrl) });
    return { url: pr.html_url, branch, sha: commit.sha };
  }
  const opened = await api("POST", "/pulls", { title: `MDM facts: ${w.id} ${w.change.first ? "first analysis" : `changed at ${w.change.to ?? "?"}`}`, head: branch, base, body: prBody(w.change, runUrl), maintainer_can_modify: true });
  return { url: opened.html_url, branch, sha: commit.sha };
}

/**
 * Every changed app of a batch run in one commit on BATCH_BRANCH: on top of its open pull request, or else on the
 * default branch (a branch left by a closed or merged pull request is moved), and one pull request for all of them.
 */
async function writeBatch(api: Api, repo: string, base: string, writes: Collected["writes"], pr: { number: number; html_url: string } | null, runUrl: string): Promise<{ url: string; branch: string; sha: string }> {
  const branch = BATCH_BRANCH;
  const existing = (await api("GET", `/git/ref/heads/${encodeURIComponent(branch)}`, undefined, [404]))?.object?.sha as string | undefined;
  const parent = pr && existing ? existing : ((await api("GET", `/git/ref/heads/${encodeURIComponent(base)}`)).object.sha as string);
  const parentTree = (await api("GET", `/git/commits/${parent}`)).tree.sha as string;
  const tree: { path: string; mode: string; type: string; sha: string }[] = [];
  for (const w of writes) {
    const blob = await api("POST", "/git/blobs", { content: w.data.toString("base64"), encoding: "base64" });
    tree.push({ path: `mdm/${w.id}.json`, mode: "100644", type: "blob", sha: blob.sha });
  }
  const t = await api("POST", "/git/trees", { base_tree: parentTree, tree });
  const ids = writes.map((w) => w.id);
  const commit = await api("POST", "/git/commits", { message: `MDM facts of ${writes.length} app${writes.length === 1 ? "" : "s"} read again: ${ids.slice(0, 10).join(", ")}${ids.length > 10 ? ", ..." : ""}\n\nRead again by the MDM job in one batch; every entry passed checkMdmEntry.`, tree: t.sha, parents: [parent] });
  if (existing) await api("PATCH", `/git/refs/heads/${branch}`, { sha: commit.sha, force: !pr });
  else await api("POST", "/git/refs", { ref: `refs/heads/${branch}`, sha: commit.sha });
  const changes = writes.map((w) => w.change);
  if (pr) {
    await api("POST", `/issues/${pr.number}/comments`, { body: batchBody(changes, runUrl, true) });
    return { url: pr.html_url, branch, sha: commit.sha };
  }
  const opened = await api("POST", "/pulls", { title: "MDM facts: changed facts to publish", head: branch, base, body: batchBody(changes, runUrl, false), maintainer_can_modify: true });
  return { url: opened.html_url, branch, sha: commit.sha };
}

/**
 * Every changed app of a run in one commit straight on the default branch, so the catalog publishes the facts without
 * a pull request. Made with the token of the catalog's own GitHub App, the one actor the rules of the default branch
 * let past them. One commit through the API (GitHub signs it): the tree of the branch as it is now with only these
 * files replaced, and the branch moved on without force, so a commit that landed in the meantime is never lost. When
 * the branch moved between reading and writing, it tries once more on the new head.
 */
async function writeDirect(api: Api, base: string, writes: Collected["writes"], runUrl: string): Promise<{ sha: string }> {
  return writeFiles(api, base, writes.map((w) => ({ path: `mdm/${w.id}.json`, data: w.data })), commitMessage(writes.map((w) => w.change), runUrl));
}

/** writeDirect for any files: each written, or removed when its data is null, in one commit on the default branch. */
async function writeFiles(api: Api, base: string, files: { path: string; data: Buffer | null }[], message: string): Promise<{ sha: string }> {
  const blobs: { path: string; mode: string; type: string; sha: string | null }[] = [];
  for (const f of files) {
    const blob = f.data ? await api("POST", "/git/blobs", { content: f.data.toString("base64"), encoding: "base64" }) : null;
    blobs.push({ path: f.path, mode: "100644", type: "blob", sha: blob ? blob.sha : null });
  }
  for (let attempt = 1; ; attempt++) {
    const parent = (await api("GET", `/git/ref/heads/${encodeURIComponent(base)}`)).object.sha as string;
    const parentTree = (await api("GET", `/git/commits/${parent}`)).tree.sha as string;
    const tree = await api("POST", "/git/trees", { base_tree: parentTree, tree: blobs });
    const commit = await api("POST", "/git/commits", { message, tree: tree.sha, parents: [parent] });
    try {
      await api("PATCH", `/git/refs/heads/${encodeURIComponent(base)}`, { sha: commit.sha, force: false });
      return { sha: commit.sha };
    } catch (e) {
      // 422 "Update is not a fast forward" is a branch that moved; a rule that refuses the push is final.
      if (attempt >= 2 || !/HTTP 422 .*fast forward/i.test((e as Error).message)) throw e;
    }
  }
}

/** An open issue of this repository with exactly this title, or null. Looked up, never searched for. */
async function openIssue(api: Api, title: string): Promise<number | null> {
  for (let page = 1; page <= 10; page++) {
    const list = (await api("GET", `/issues?state=open&per_page=100&page=${page}`)) as { number: number; title: string; pull_request?: unknown }[];
    const hit = list.find((i) => !i.pull_request && i.title === title);
    if (hit) return hit.number;
    if (list.length < 100) return null;
  }
  return null;
}

/**
 * Withholds the versions decideHolds names and lifts the check's own holds that a passing version ended, in one commit on
 * the default branch with the App's token (`push`), with the issue of each hold opened or closed with the workflow's
 * token (`api`). A problem is a warning: the hold then waits for a later run in which the app is checked again.
 */
async function withhold(api: Api, push: Api, base: string, c: Collected, before: CheckState, recipes: Map<string, Recipe>, main: (id: string) => unknown, runUrl: string): Promise<void> {
  const plan = decideHolds(c, {
    withheld: loadWithholdings(ROOT, recipes.keys()),
    accepted: acceptedVersions(ROOT),
    before,
    analysedBefore: (id) => "entry" in analysedEntry(recipes.get(id)!, main),
    today: iso(Date.now()).slice(0, 10),
  });
  if (!plan.add.length && !plan.lift.length) return;
  const files: { path: string; data: Buffer | null }[] = [];
  for (const w of plan.add) {
    try {
      const title = holdTitle(w.id, w.version);
      w.issue = (await openIssue(api, title)) ?? ((await api("POST", "/issues", { title, body: holdBody(w, runUrl) })).number as number);
    } catch (e) {
      warnLine(`${w.id}: no issue for the withheld version ${w.version}: ${(e as Error).message}`);
    }
    files.push({ path: `withheld/${w.id}.yaml`, data: Buffer.from(withholdingYaml(w)) });
  }
  for (const w of plan.lift) files.push({ path: `withheld/${w.id}.yaml`, data: null });
  const what = [...plan.add.map((w) => `withhold ${w.id} ${w.version} (${w.reason})`), ...plan.lift.map((w) => `release ${w.id} ${w.version}`)];
  try {
    const { sha } = await writeFiles(push, base, files, `Withheld versions: ${what.join(", ")}\n\nSet and lifted by the hourly MDM check (tools/mdm-refresh.ts).${runUrl ? `\n\n${runUrl}` : ""}`);
    for (const line of what) summary(`- ${line}`);
    summary(`  committed on ${base}: ${sha}`);
  } catch (e) {
    warnLine(`withheld/ could not be committed on ${base}: ${(e as Error).message}`);
    // Not withheld after all: the state must not keep this run's failure, or the next check would not withhold it.
    const ids = new Set(plan.add.map((w) => w.id));
    for (let i = c.settled.length - 1; i >= 0; i--) if (ids.has(c.settled[i]!.id)) c.settled.splice(i, 1);
    for (const id of ids) c.settled.push({ id, why: "its version fails the check, but the hold could not be committed: checked again in a later run", checked: before.get(id) ?? null });
    return;
  }
  for (const w of plan.lift) {
    if (!w.issue) continue;
    try {
      await api("POST", `/issues/${w.issue}/comments`, { body: `A later version of \`${w.id}\` passed the MDM check, so \`withheld/${w.id}.yaml\` was removed${runUrl ? ` ([run log](${runUrl}))` : ""}. Version \`${w.version}\` is no longer marked.` });
      await api("PATCH", `/issues/${w.issue}`, { state: "closed" });
    } catch (e) {
      warnLine(`${w.id}: issue #${w.issue} could not be closed: ${(e as Error).message}`);
    }
  }
}

async function mainOpenPr(a: string[]): Promise<void> {
  const dry = a.includes("--dry-run");
  // --direct: straight on the default branch with PUSH_TOKEN (the catalog's GitHub App), else one batch pull request.
  const pushToken = process.env.PUSH_TOKEN ?? "";
  const wantDirect = a.includes("--direct");
  const batch = a.includes("--batch") || wantDirect;
  const base = arg(a, "--base") || "main";
  const stateOut = arg(a, "--state-out");
  const recipes = new Map(loadRecipes().map((r) => [r.id, r]));
  const planDoc = readJson(arg(a, "--plan"));
  // The state plan brought up to date, read again as untrusted: written first, so a failure below keeps it.
  const state = readState(isObj(planDoc) ? planDoc.state : undefined, recipes);
  if (stateOut) writeFileSync(stateOut, stateJson(state));
  const todo = planTodo(planDoc, recipes);
  const main = (id: string) => readEntry(join(ROOT, "mdm"), id);
  const ctx = dry ? null : repoAndToken(a);
  // The base of each app: its open pull request's file when there is one, else the default branch.
  const prs = new Map<string, { number: number; html_url: string } | null>();
  const onBranch = new Map<string, unknown>();
  // A batch compares with its own open pull request where it has one, never with an app's own pull request.
  const batchPr = ctx && batch ? await openPrOf(ctx.api, ctx.repo, BATCH_BRANCH) : null;
  if (ctx) {
    for (const t of todo) {
      if (batch) {
        if (batchPr) onBranch.set(t.id, (await fileOn(ctx.api, BATCH_BRANCH, t.id)) ?? main(t.id));
        continue;
      }
      const pr = await openPr(ctx.api, ctx.repo, t.id);
      prs.set(t.id, pr);
      if (pr) onBranch.set(t.id, await fileOn(ctx.api, branchOf(t.id), t.id));
    }
  }
  const c = collect(arg(a, "--dir"), todo, recipes, (id) => (onBranch.has(id) ? onBranch.get(id) : main(id)), Date.now());
  if (c.unexpected.length) warnLine(`ignored files in the macOS output: ${c.unexpected.slice(0, 10).join(", ")}`);
  // Before the state learns of this run's failures: a version it already saw fail is not withheld again.
  const before = new Map(state);
  if (wantDirect && !dry && (c.holds.length || c.passed.length)) {
    if (!pushToken) warnLine("no token of the catalog's GitHub App (PUSH_TOKEN): no version is withheld or released");
    else await withhold(ctx!.api, github(ctx!.repo, pushToken), base, c, before, recipes, main, process.env.RUN_URL ?? "");
  }
  for (const s of c.settled) {
    summary(`- \`${s.id}\`: ${s.why}`);
    if (s.checked) state.set(s.id, s.checked);
  }
  const pushed: Pushed[] = [];
  let progress = c.settled.filter((x) => x.checked).length;
  // Straight on the default branch, unless a batch pull request is still open: it would undo these facts when merged
  // later, so its apps keep going there until it is merged or closed.
  let written = false;
  if (wantDirect && !dry && c.writes.length && !batchPr) {
    for (const w of c.writes) summary(`- \`${w.id}\`: ${w.change.first ? "first facts" : `${w.change.from ?? "?"} → ${w.change.to ?? "?"}, changed: ${w.change.changed.join(", ")}`}`);
    if (!pushToken) warnLine("no token of the catalog's GitHub App (PUSH_TOKEN): the changed facts go to the batch pull request");
    else {
      try {
        const { sha } = await writeDirect(github(ctx!.repo, pushToken), base, c.writes, process.env.RUN_URL ?? "");
        for (const w of c.writes) state.set(w.id, w.checked);
        progress += c.writes.length;
        written = true;
        summary(`  committed on ${base}: ${sha}`);
      } catch (e) {
        warnLine(`the facts could not be committed on ${base}, so they go to the batch pull request: ${(e as Error).message}`);
      }
    }
  }
  if (batch && !dry && c.writes.length && !written) {
    if (!wantDirect || batchPr) for (const w of c.writes) summary(`- \`${w.id}\`: ${w.change.first ? "first facts" : `${w.change.from ?? "?"} → ${w.change.to ?? "?"}, changed: ${w.change.changed.join(", ")}`}`);
    try {
      const { url, branch, sha } = await writeBatch(ctx!.api, ctx!.repo, base, c.writes, batchPr, process.env.RUN_URL ?? "");
      for (const w of c.writes) state.set(w.id, w.checked);
      progress += c.writes.length;
      pushed.push({ branch, sha });
      summary(`  ${url}`);
    } catch (e) {
      // Not recorded as checked: the next run tries these apps again.
      warnLine(`the batch pull request could not be written: ${(e as Error).message}`);
    }
  }
  for (const w of batch && !dry ? [] : c.writes) {
    summary(`- \`${w.id}\`: ${w.change.first ? "first facts" : `${w.change.from ?? "?"} → ${w.change.to ?? "?"}, changed: ${w.change.changed.join(", ")}`}`);
    if (dry) {
      console.log(`mdm/${w.id}.json\n${prBody(w.change, "")}`);
      continue;
    }
    try {
      const { url, branch, sha } = await writeApp(ctx!.api, ctx!.repo, base, w, prs.get(w.id) ?? null, process.env.RUN_URL ?? "");
      state.set(w.id, w.checked);
      progress++;
      pushed.push({ branch, sha });
      summary(`  ${url}`);
    } catch (e) {
      // Not recorded as checked: the next run tries this app again.
      warnLine(`${w.id}: the pull request could not be opened: ${(e as Error).message}`);
    }
  }
  if (stateOut) writeFileSync(stateOut, stateJson(state));
  // How many apps this run recorded as checked: a backfill only starts its next run when this one got somewhere.
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `progress=${progress}\n`);
  // Pushed by the bot: its pull_request runs wait for approval and would fail at the merge (tools/bot-pr.ts).
  if (ctx) await checkBotPrs(ctx.api, pushed, { warn: warnLine });
}

if (import.meta.main) {
  const [step, ...a] = process.argv.slice(2);
  if (step === "find-state") await mainFindState(a);
  else if (step === "plan") await mainPlan(a);
  else if (step === "open-pr") await mainOpenPr(a);
  else throw new Error("usage: node tools/mdm-refresh.ts find-state | plan | open-pr");
}
