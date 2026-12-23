// A maintainer's decision to deprecate an app, written down: deprecated/<id>.yaml holds why, which recipe replaces it
// (when one does), who decided and when. tools/status.ts reads these files and marks each app `deprecated` in
// status.json with the reason `maintainer` and, when there is one, its `successor`. With a `last_day` (the vendor announced the end
// ahead) the mark starts after that day. Taking the file away ends it.
//
// The decision lives here and not in the recipe: recipes.json is read by tools on the Mac that leave out a recipe with
// a field they do not know, and a deprecated app must stay removable by its recipe for its last 90 days.
//
// Rules: docs/app-policy.md ("How an app is taken out") and docs/reference.md ("How the catalog keeps itself current").
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";

export const DEPRECATED_DIR = "deprecated";
const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const MAX_REASON = 300;
const KEYS = ["id", "reason", "successor", "last_day", "deprecated_by", "deprecated_on", "issue", "pull_request"] as const;
const REQUIRED = ["id", "reason", "deprecated_by", "deprecated_on"] as const;

export interface Deprecation {
  id: string;
  /** Why, in one or two sentences a person can be shown: which reason of the app policy applies. */
  reason: string;
  /** The recipe that replaces this app, when there is one: a later major version, or the vendor's new app. */
  successor?: string;
  /** YYYY-MM-DD, when the vendor announced the end ahead: through this day the app is offered and updated as before. */
  last_day?: string;
  /** The GitHub login of the maintainer who decided. */
  deprecated_by: string;
  /** YYYY-MM-DD. */
  deprecated_on: string;
  /** The "Removal: <app>" issue in this repository, when there was one. */
  issue?: number;
  /** The pull request in this repository that added this file. */
  pull_request?: number;
}

const bad = (file: string, what: string): Error => new Error(`${DEPRECATED_DIR}/${file}: ${what}`);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const realDate = (s: unknown): s is string => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
const number = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;

/** Whether the decision counts at this time: from the start (UTC) of the day after its last day, or at once without one. */
export const inForce = (d: Deprecation, at: string): boolean => d.last_day === undefined || at.slice(0, 10) > d.last_day;

/** Checks one deprecated/<id>.yaml on its own; throws with the reason when it does not fit. */
export function checkDeprecation(file: string, doc: unknown): Deprecation {
  if (!isObj(doc)) throw bad(file, "not a mapping");
  for (const k of Object.keys(doc)) if (!(KEYS as readonly string[]).includes(k)) throw bad(file, `unknown field ${k}`);
  for (const k of REQUIRED) if (!Object.hasOwn(doc, k)) throw bad(file, `${k} is missing`);
  if (typeof doc.id !== "string" || !ID_RE.test(doc.id) || `${doc.id}.yaml` !== file) throw bad(file, "id must be the file name without .yaml");
  if (typeof doc.reason !== "string" || doc.reason.trim() !== doc.reason || doc.reason.length === 0 || doc.reason.length > MAX_REASON || /[\n\r]/.test(doc.reason)) {
    throw bad(file, `reason must be one line of at most ${MAX_REASON} characters, without leading or trailing space`);
  }
  if (Object.hasOwn(doc, "successor") && (typeof doc.successor !== "string" || !ID_RE.test(doc.successor))) throw bad(file, "successor is not a recipe id");
  if (doc.successor === doc.id) throw bad(file, "an app is not its own successor");
  if (typeof doc.deprecated_by !== "string" || !LOGIN_RE.test(doc.deprecated_by)) throw bad(file, "deprecated_by is not a GitHub login");
  if (!realDate(doc.deprecated_on)) throw bad(file, "deprecated_on is not a date YYYY-MM-DD");
  if (Object.hasOwn(doc, "last_day") && (!realDate(doc.last_day) || doc.last_day < doc.deprecated_on)) throw bad(file, "last_day is not a date YYYY-MM-DD on or after deprecated_on");
  for (const k of ["issue", "pull_request"] as const) if (Object.hasOwn(doc, k) && !number(doc[k])) throw bad(file, `${k} is not a number`);
  const out: Deprecation = { id: doc.id, reason: doc.reason, deprecated_by: doc.deprecated_by, deprecated_on: doc.deprecated_on };
  if (typeof doc.successor === "string") out.successor = doc.successor;
  if (typeof doc.last_day === "string") out.last_day = doc.last_day;
  if (number(doc.issue)) out.issue = doc.issue;
  if (number(doc.pull_request)) out.pull_request = doc.pull_request;
  return out;
}

/**
 * Checks a set of decisions against the recipe ids of the catalog: every app and every successor is a recipe, and a
 * successor is not deprecated itself (it would send the user to an app that is on its way out as well).
 */
export function checkDeprecations(list: Deprecation[], recipeIds: Iterable<string>): Map<string, Deprecation> {
  const ids = new Set(recipeIds);
  const out = new Map<string, Deprecation>();
  for (const d of list) {
    if (!ids.has(d.id)) throw bad(`${d.id}.yaml`, "no recipe has this id");
    if (d.successor !== undefined && !ids.has(d.successor)) throw bad(`${d.id}.yaml`, `successor ${d.successor} is not a recipe`);
    out.set(d.id, d);
  }
  for (const d of out.values()) if (d.successor !== undefined && out.has(d.successor)) throw bad(`${d.id}.yaml`, `successor ${d.successor} is deprecated itself`);
  return out;
}

/** Reads and checks every deprecated/<id>.yaml under `root`. A missing folder is no decisions. */
export function loadDeprecations(root: string, recipeIds: Iterable<string>): Map<string, Deprecation> {
  const dir = join(root, DEPRECATED_DIR);
  if (!existsSync(dir)) return new Map();
  const list: Deprecation[] = [];
  for (const file of readdirSync(dir).sort()) {
    // A dotfile (.gitkeep, .DS_Store) is no decision.
    if (file.startsWith(".")) continue;
    if (!file.endsWith(".yaml")) throw bad(file, "only <id>.yaml files belong here");
    list.push(checkDeprecation(file, parse(readFileSync(join(dir, file), "utf8"))));
  }
  return checkDeprecations(list, recipeIds);
}
