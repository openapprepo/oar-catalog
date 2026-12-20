// ci-overrides/<id>.yaml: where this repository's CI handles one app differently from what its recipe alone says.
// Only CI reads these files; a reader of the catalog never sees them and needs no new field. They live here and not in
// the recipe for the same reason as deprecated/: recipes.json is read by tools on the Mac that leave out a recipe with a
// field they do not know.
//
// Every file has `id` (the recipe's ID, also the file name) and `reason` (one line: why this app needs it), and at least
// one override. Each override is a field of its own, so every difference is named, explained and checked on its own:
//
//   download_template  For a vendor that names its download nowhere: no page lists the link, only a version is
//                      published (Adobe Acrobat Reader's current_version.txt, Creative Cloud's ccdConfig.json). The
//                      recipe stays an ordinary `page` recipe whose `url` (and `version` mark) reads the version; the
//                      link is built from it with this template and must fit the recipe's `install.download` pattern,
//                      which is what a Mac checks. Readers take the link and version from versions.json as for every
//                      page recipe, after this CI checked the file (signature, notarisation, the app's own version).
//   check              `daily`: the vendor is asked at most once a day instead of every hourly run (DAILY in
//                      tools/versions.ts), to keep the requests to its servers down.
//
// Placeholders in `download_template`, from the version the page gives ("26.003.22210", "6.11.1.1.9"):
//   {version}     the version as it is            26.003.22210
//   {digits}      the digits only                 2600322210
//   {underscored} "." "_" "-" each made "_"       26_003_22210
//   {1} … {9}     its parts, split on "." "_" "-" {1} = 26, {2} = 003
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";

export const OVERRIDES_DIR = "ci-overrides";
const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const KEYS = ["id", "reason", "download_template", "check"] as const;
const REQUIRED = ["id", "reason"] as const;
const OVERRIDES = ["download_template", "check"] as const;
const CHECKS = ["daily"] as const;
const MAX_REASON = 300;
const PLACEHOLDER_RE = /\{([^{}]*)\}/g;
const PLACEHOLDERS = new Set(["version", "digits", "underscored", "1", "2", "3", "4", "5", "6", "7", "8", "9"]);

export interface CiOverride {
  id: string;
  /** Why this app is handled differently: one line a person can check. */
  reason: string;
  /** The download link with placeholders for the version; https, at most 500 characters. */
  download_template?: string;
  /** How often the vendor is asked: `daily` is at most once a day. */
  check?: (typeof CHECKS)[number];
}

const bad = (file: string, what: string): Error => new Error(`${OVERRIDES_DIR}/${file}: ${what}`);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Checks one ci-overrides/<id>.yaml on its own; throws with the reason when it does not fit. */
export function checkOverride(file: string, doc: unknown): CiOverride {
  if (!isObj(doc)) throw bad(file, "not a mapping");
  for (const k of Object.keys(doc)) if (!(KEYS as readonly string[]).includes(k)) throw bad(file, `unknown field ${k}`);
  for (const k of REQUIRED) if (!Object.hasOwn(doc, k)) throw bad(file, `${k} is missing`);
  if (!OVERRIDES.some((k) => Object.hasOwn(doc, k))) throw bad(file, `overrides nothing: give at least one of ${OVERRIDES.join(", ")}`);
  if (typeof doc.id !== "string" || !ID_RE.test(doc.id) || `${doc.id}.yaml` !== file) throw bad(file, "id must be the file name without .yaml");
  const out: CiOverride = { id: doc.id, reason: checkReason(file, doc.reason) };
  if (Object.hasOwn(doc, "download_template")) out.download_template = checkTemplate(file, doc.download_template);
  if (Object.hasOwn(doc, "check")) {
    if (!(CHECKS as readonly unknown[]).includes(doc.check)) throw bad(file, `check must be one of ${CHECKS.join(", ")}`);
    out.check = doc.check as CiOverride["check"];
  }
  return out;
}

function checkTemplate(file: string, link: unknown): string {
  if (typeof link !== "string" || link.length > 500 || !link.startsWith("https://") || /[\s*?#\\]/.test(link)) throw bad(file, "download_template must be an https URL of at most 500 characters, without white space, *, ?, # or \\");
  const names = [...link.matchAll(PLACEHOLDER_RE)].map((m) => m[1]!);
  if (!names.length) throw bad(file, "download_template has no placeholder for the version");
  for (const n of names) if (!PLACEHOLDERS.has(n)) throw bad(file, `unknown placeholder {${n}}`);
  const host = link.slice("https://".length).split("/")[0]!;
  if (PLACEHOLDER_RE.test(host) || /[{}]/.test(link.replace(PLACEHOLDER_RE, ""))) throw bad(file, "the host is fixed, and braces only stand around a placeholder");
  PLACEHOLDER_RE.lastIndex = 0;
  return link;
}

function checkReason(file: string, reason: unknown): string {
  if (typeof reason !== "string" || reason.trim() !== reason || !reason || reason.length > MAX_REASON || /[\n\r]/.test(reason)) {
    throw bad(file, `reason must be one line of at most ${MAX_REASON} characters, without leading or trailing space`);
  }
  return reason;
}

/** The link `link` (a download_template) makes of `version`, or null when the version lacks a part the link asks for. */
export function buildLink(link: string, version: string): string | null {
  const parts = version.split(/[._-]/);
  let missing = false;
  const out = link.replace(PLACEHOLDER_RE, (_, name: string) => {
    if (name === "version") return version;
    if (name === "digits") return parts.join("");
    if (name === "underscored") return parts.join("_");
    const part = parts[Number(name) - 1];
    if (part === undefined) missing = true;
    return part ?? "";
  });
  return missing ? null : out;
}

/** Reads and checks every ci-overrides/<id>.yaml under `root`. A missing folder is no overrides. */
export function loadOverrides(root: string): Map<string, CiOverride> {
  const dir = join(root, OVERRIDES_DIR);
  const out = new Map<string, CiOverride>();
  if (!existsSync(dir)) return out;
  for (const file of readdirSync(dir).sort()) {
    if (!file.endsWith(".yaml")) throw bad(file, "only <id>.yaml files belong here");
    const o = checkOverride(file, parse(readFileSync(join(dir, file), "utf8")));
    out.set(o.id, o);
  }
  return out;
}

/** The overrides of recipe `id`, or null. */
export function ciOverride(root: string, id: string): CiOverride | null {
  if (!ID_RE.test(id)) return null;
  const file = join(root, OVERRIDES_DIR, `${id}.yaml`);
  return existsSync(file) ? checkOverride(`${id}.yaml`, parse(readFileSync(file, "utf8"))) : null;
}
