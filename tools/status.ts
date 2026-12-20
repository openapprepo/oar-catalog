// status.json (oar.status.v1): what the checks of this repository know about the state of each app, beyond its version.
// Built and signed in every run of publish.yml, next to versions.json and with the same sequence, and published with it
// on Pages. Rules: docs/reference.md, "How the catalog keeps itself current".
//
// An app gets an entry only when there is something to say:
//   deprecated            the app is deprecated: since when, why, and from when its recipe may be gone (90 days later).
//                         Reason "no-update": the version its source gives has not changed for longer than the
//                         recipe's min_update_frequency (default 180 days), counted from first_seen of its entry in
//                         versions.json (or of its line in `seen`). An app without a first_seen is not deprecated for
//                         this reason. A newer version (a later first_seen) ends the mark.
//                         Reason "maintainer": a maintainer decided it in deprecated/<id>.yaml (tools/deprecated.ts),
//                         with the recipe that replaces the app as `successor` when there is one. It comes before
//                         "no-update"; taking the file away ends the mark.
//   install_failing_since since when the install test of the current version fails. Nothing sets it yet; it is kept
//                         from the published status.json so the file already has its final form.
//   held                  one version of the app that a reader must not install: its signature, Apple's notarisation,
//                         its Team ID or its bundle ID did not check out on macOS (`reason`), since when, and where it
//                         is explained (`reference_url`, an issue of this repository). Only the check sets it; nothing
//                         does yet, so it is kept from the published status.json. A person makes an exception in
//                         accepted/<id>.yaml for that finding and version (tools/accepted.ts), which ends the mark.
//
// `since` is kept from the published status.json, which is used only when its signature checks out with this
// repository's keys. Without it (the first run, or Pages cannot be read) every mark starts again at this build's time,
// which can only make a date later, never earlier.
//
//   node tools/status.ts build [--previous <status.json> [--previous-sig <status.json.sig>]] [--dist dist]
//       After versions.ts assemble: reads dist/recipes.json and dist/versions.json, writes dist/status.json.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { MIN_UPDATE_FREQUENCY, type Recipe } from "./recipe.ts";
import { VERSIONS_FILE } from "./versions.ts";
import { loadDeprecations, type Deprecation } from "./deprecated.ts";
import { acceptedHolds, HELD_FINDINGS, httpsUrl, VERSION_RE, type HeldFinding } from "./accepted.ts";

const ROOT = resolve(import.meta.dirname, "..");
export const STATUS_FILE = "status.json";
const MAX_ENTRIES = 5000;
const DAY = 86_400_000;
/** How long a deprecated app keeps its recipe. */
export const REMOVED_AFTER_DAYS = 90;
export const REASONS = ["no-update", "install-failing", "maintainer"] as const;
export const FILE_KEYS = ["schema", "catalog", "sequence", "generated_at", "apps"] as const;
export const APP_KEYS = ["id"] as const;
export const OPTIONAL_APP_KEYS = ["install_failing_since", "deprecated", "held"] as const;
export const HELD_KEYS = ["version", "since", "reason"] as const;
export const OPTIONAL_HELD_KEYS = ["note", "reference_url"] as const;
/** Why a version is held: which check of the new version failed. The same names as the findings in accepted/. */
export const HELD_REASONS = HELD_FINDINGS;
const NOTE_RE = /^[^\x00-\x1f\x7f]{1,300}$/;
export const DEPRECATED_KEYS = ["since", "reason", "removed_after"] as const;
export const OPTIONAL_DEPRECATED_KEYS = ["successor"] as const;

export type Reason = (typeof REASONS)[number];
export interface StatusEntry {
  id: string;
  install_failing_since?: string;
  deprecated?: { since: string; reason: Reason; removed_after: string; successor?: string };
  held?: Held;
}
export interface Held {
  version: string;
  since: string;
  reason: HeldFinding;
  note?: string;
  reference_url?: string;
}
export interface StatusFile {
  schema: "oar.status.v1";
  catalog: string;
  sequence: number;
  generated_at: string;
  apps: StatusEntry[];
}

export class StatusError extends Error {}

const TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const CATALOG_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const utcTime = (v: unknown): v is string => typeof v === "string" && TIME_RE.test(v) && !Number.isNaN(Date.parse(v)) && iso(Date.parse(v)) === v;
const exactKeys = (o: Record<string, unknown>, keys: readonly string[], optional: readonly string[] = []) =>
  keys.every((k) => Object.hasOwn(o, k)) && Object.keys(o).every((k) => keys.includes(k) || optional.includes(k));

/** Throws a StatusError when `doc` is not exactly a status file for these recipes; returns it, rebuilt, otherwise. */
export function checkStatus(doc: unknown, recipes: Recipe[]): StatusFile {
  if (!isObj(doc) || doc.schema !== "oar.status.v1") throw new StatusError("not an oar.status.v1 file");
  if (!exactKeys(doc, FILE_KEYS)) throw new StatusError(`must have ${FILE_KEYS.join(", ")} and nothing else`);
  if (typeof doc.catalog !== "string" || !CATALOG_RE.test(doc.catalog)) throw new StatusError("catalog is not a catalog name");
  if (typeof doc.sequence !== "number" || !Number.isSafeInteger(doc.sequence) || doc.sequence <= 0) throw new StatusError("sequence is not a positive whole number");
  if (!utcTime(doc.generated_at)) throw new StatusError("generated_at is not YYYY-MM-DDTHH:MM:SSZ");
  const at = doc.generated_at;
  if (!Array.isArray(doc.apps) || doc.apps.length > MAX_ENTRIES) throw new StatusError(`apps is not a list of at most ${MAX_ENTRIES} entries`);
  const ids = new Set(recipes.map((r) => r.id));
  const seen = new Set<string>();
  const apps = doc.apps.map((e): StatusEntry => {
    if (!isObj(e) || typeof e.id !== "string") throw new StatusError("an entry without an id");
    const bad = (why: string) => new StatusError(`"${e.id.slice(0, 40)}": ${why}`);
    if (!ids.has(e.id)) throw bad("not a recipe");
    if (seen.has(e.id)) throw bad("more than one entry");
    seen.add(e.id);
    if (!exactKeys(e, APP_KEYS, OPTIONAL_APP_KEYS)) throw bad(`must have id, may have ${OPTIONAL_APP_KEYS.join(", ")}, and nothing else`);
    if (!OPTIONAL_APP_KEYS.some((k) => Object.hasOwn(e, k))) throw bad("an entry with nothing to say");
    const out: StatusEntry = { id: e.id };
    if (Object.hasOwn(e, "install_failing_since")) {
      if (!utcTime(e.install_failing_since) || e.install_failing_since > at) throw bad("install_failing_since is not a time before generated_at");
      out.install_failing_since = e.install_failing_since;
    }
    if (Object.hasOwn(e, "deprecated")) {
      const d = e.deprecated;
      if (!isObj(d) || !exactKeys(d, DEPRECATED_KEYS, OPTIONAL_DEPRECATED_KEYS)) throw bad(`deprecated must have ${DEPRECATED_KEYS.join(", ")}, may have ${OPTIONAL_DEPRECATED_KEYS.join(", ")}, and nothing else`);
      if (!utcTime(d.since) || d.since > at) throw bad("deprecated.since is not a time before generated_at");
      if (!REASONS.includes(d.reason as Reason)) throw bad(`deprecated.reason is not one of ${REASONS.join(", ")}`);
      if (d.removed_after !== iso(Date.parse(d.since) + REMOVED_AFTER_DAYS * DAY)) throw bad(`deprecated.removed_after is not ${REMOVED_AFTER_DAYS} days after since`);
      out.deprecated = { since: d.since, reason: d.reason as Reason, removed_after: d.removed_after };
      if (Object.hasOwn(d, "successor")) {
        if (d.reason !== "maintainer") throw bad("deprecated.successor only comes with reason maintainer");
        if (typeof d.successor !== "string" || !ids.has(d.successor) || d.successor === e.id) throw bad("deprecated.successor is not another recipe");
        out.deprecated.successor = d.successor;
      }
    }
    if (Object.hasOwn(e, "held")) {
      const h = e.held;
      if (!isObj(h) || !exactKeys(h, HELD_KEYS, OPTIONAL_HELD_KEYS)) throw bad(`held must have ${HELD_KEYS.join(", ")}, may have ${OPTIONAL_HELD_KEYS.join(", ")}, and nothing else`);
      if (typeof h.version !== "string" || !VERSION_RE.test(h.version)) throw bad("held.version is not a version of at most 60 characters");
      if (!utcTime(h.since) || h.since > at) throw bad("held.since is not a time before generated_at");
      if (!HELD_REASONS.includes(h.reason as HeldFinding)) throw bad(`held.reason is not one of ${HELD_REASONS.join(", ")}`);
      out.held = { version: h.version, since: h.since, reason: h.reason as HeldFinding };
      if (Object.hasOwn(h, "note")) {
        if (typeof h.note !== "string" || !NOTE_RE.test(h.note)) throw bad("held.note is not one line of at most 300 characters");
        out.held.note = h.note;
      }
      if (Object.hasOwn(h, "reference_url")) {
        if (!httpsUrl(h.reference_url)) throw bad("held.reference_url is not an https link of at most 300 characters");
        out.held.reference_url = h.reference_url;
      }
    }
    return out;
  });
  return { schema: "oar.status.v1", catalog: doc.catalog, sequence: doc.sequence, generated_at: at, apps };
}

/** When the version of each app was first seen, from a versions file: its entries and its `seen` lines. */
function firstSeen(versions: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (!isObj(versions)) return out;
  for (const list of [versions.versions, versions.seen]) {
    if (!Array.isArray(list)) continue;
    for (const e of list) if (isObj(e) && typeof e.id === "string" && utcTime(e.first_seen)) out.set(e.id, e.first_seen);
  }
  return out;
}

/**
 * The status file of a build. `build` is the recipes.json of the same build; `versions` its versions.json (already
 * checked); `previous` the published status.json, only when its signature checks out, else null; `decisions` the
 * maintainers' decisions of deprecated/ (already checked against these recipes); `accepted` the versions a person
 * accepted in accepted/ despite a finding that holds them ("finding version" per id, tools/accepted.ts).
 */
export function buildStatus(
  build: { catalog: string; sequence: number; generated_at: string; recipes: Recipe[] },
  versions: unknown,
  previous: unknown,
  decisions: Map<string, Deprecation> = new Map(),
  accepted: Map<string, Set<string>> = new Map(),
): StatusFile {
  const now = Date.parse(build.generated_at);
  let prev = new Map<string, StatusEntry>();
  if (previous !== null && previous !== undefined) {
    try {
      prev = new Map(checkStatus(previous, build.recipes).apps.map((e) => [e.id, e]));
    } catch {
      // A published file that no longer fits these recipes (one was removed) is read entry by entry instead.
      if (isObj(previous) && Array.isArray(previous.apps)) {
        for (const e of previous.apps) {
          try {
            const one = checkStatus({ ...previous, apps: [e] }, build.recipes).apps[0];
            if (one) prev.set(one.id, one);
          } catch {
            // left out
          }
        }
      }
    }
  }
  const first = firstSeen(versions);
  const apps: StatusEntry[] = [];
  for (const r of [...build.recipes].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    const was = prev.get(r.id);
    const entry: StatusEntry = { id: r.id };
    if (was?.install_failing_since) entry.install_failing_since = was.install_failing_since;
    // Nothing sets a hold yet: one in the published file stays, until a person accepts that finding for that version.
    if (was?.held && !accepted.get(r.id)?.has(`${was.held.reason} ${was.held.version}`)) entry.held = was.held;
    const term = (r.min_update_frequency ?? MIN_UPDATE_FREQUENCY.default) * DAY;
    const seenAt = first.get(r.id);
    const decision = decisions.get(r.id);
    let reason: Reason | undefined;
    // A maintainer's decision is a file in deprecated/: it holds for as long as the file is there.
    if (decision) reason = "maintainer";
    else if (seenAt && now - Date.parse(seenAt) > term) reason = "no-update";
    // One from the install test stays until it is taken away; nothing sets it yet.
    else if (was?.deprecated && was.deprecated.reason === "install-failing") reason = was.deprecated.reason;
    if (reason) {
      const since = was?.deprecated?.reason === reason && was.deprecated.since <= build.generated_at ? was.deprecated.since : build.generated_at;
      entry.deprecated = { since, reason, removed_after: iso(Date.parse(since) + REMOVED_AFTER_DAYS * DAY) };
      if (decision?.successor) entry.deprecated.successor = decision.successor;
    }
    if (entry.install_failing_since || entry.deprecated || entry.held) apps.push(entry);
  }
  return { schema: "oar.status.v1", catalog: build.catalog, sequence: build.sequence, generated_at: build.generated_at, apps };
}

/** The status.json in `dist`, checked against the recipes.json and versions.json next to it (same build). */
export function checkStatusIn(dist: string, o: { sameBuild?: boolean } = {}): StatusFile {
  const recipes = JSON.parse(readFileSync(join(dist, "recipes.json"), "utf8")) as { catalog: string; sequence: number; generated_at: string; recipes: Recipe[] };
  const doc = checkStatus(JSON.parse(readFileSync(join(dist, STATUS_FILE), "utf8")), recipes.recipes);
  if (doc.catalog !== recipes.catalog) throw new StatusError("catalog differs from recipes.json");
  const versions = JSON.parse(readFileSync(join(dist, VERSIONS_FILE), "utf8")) as { sequence: number; generated_at: string };
  // Built with versions.json, always: the two share their sequence and time.
  for (const k of ["sequence", "generated_at"] as const) {
    if (doc[k] !== versions[k]) throw new StatusError(`${k} differs from versions.json`);
    if (o.sameBuild && doc[k] !== recipes[k]) throw new StatusError(`${k} differs from recipes.json`);
    if (doc[k] < recipes[k]) throw new StatusError(`${k} is older than that of recipes.json`);
  }
  return doc;
}

async function main(): Promise<void> {
  const [cmd, ...argv] = process.argv.slice(2);
  const opts: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) if (["--previous", "--previous-sig", "--dist"].includes(argv[i]!)) opts[argv[i]!.slice(2)] = argv[++i] ?? "";
  if (cmd !== "build") {
    console.error("usage: node tools/status.ts build [--previous <status.json> [--previous-sig <status.json.sig>]] [--dist dist]");
    process.exit(2);
  }
  const warn = (m: string) => console.log(`${process.env.GITHUB_ACTIONS ? "::warning::" : "warning: "}${m}`);
  const dist = resolve(opts.dist ?? join(ROOT, "dist"));
  const recipes = JSON.parse(readFileSync(join(dist, "recipes.json"), "utf8")) as Parameters<typeof buildStatus>[0];
  const versions = JSON.parse(readFileSync(join(dist, VERSIONS_FILE), "utf8")) as unknown;
  let previous: unknown = null;
  if (opts.previous && existsSync(opts.previous)) {
    const { loadKeys, signatureFailures } = await import("./signature.ts");
    try {
      const data = readFileSync(opts.previous);
      const why = signatureFailures(data, readFileSync(opts["previous-sig"] ?? `${opts.previous}.sig`, "utf8"), loadKeys());
      if (why.length) warn(`the published ${STATUS_FILE} is not used: ${why.join("; ")}`);
      else previous = JSON.parse(data.toString("utf8"));
    } catch (e) {
      warn(`the published ${STATUS_FILE} is not used: ${(e as Error).message}`);
    }
  }
  const doc = buildStatus(recipes, versions, previous, loadDeprecations(ROOT, recipes.recipes.map((r) => r.id)), acceptedHolds(ROOT));
  writeFileSync(join(dist, STATUS_FILE), JSON.stringify(doc, null, 2) + "\n");
  const dep = doc.apps.filter((e) => e.deprecated);
  const held = doc.apps.filter((e) => e.held);
  if (held.length) console.log(`held: ${held.map((e) => `${e.id} ${e.held!.version} (${e.held!.reason}) since ${e.held!.since}`).join(", ")}`);
  console.log(`dist/${STATUS_FILE}: ${doc.apps.length} entries, ${dep.length} deprecated${dep.length ? ` (${dep.map((e) => `${e.id} ${e.deprecated!.reason}${e.deprecated!.successor ? ` (successor ${e.deprecated!.successor})` : ""} since ${e.deprecated!.since}`).join(", ")})` : ""}`);
}

if (import.meta.main) await main();
