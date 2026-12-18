// How the catalog's own CI builds a download link from a version, for a vendor that names its download nowhere: no
// page lists the link, only a version is published (Adobe Acrobat Reader's current_version.txt, Creative Cloud's
// ccdConfig.json). links/<id>.yaml holds the link as a template; the recipe stays an ordinary `page` recipe whose
// `version` mark reads the version from the vendor's own file, and whose `install.download` pattern the built link must
// fit. Readers never see this file: like every page recipe they take the link and version from versions.json, which
// this repository's CI checks (signature, notarisation, the app's own version) before it publishes them.
//
// The file lives here and not in the recipe for the same reason as deprecated/: recipes.json is read by tools on the Mac
// that leave out a recipe with a field they do not know.
//
// Placeholders in `link`, from the version the page gives ("26.003.22210", "6.11.1.1.9"):
//   {version}     the version as it is            26.003.22210
//   {digits}      the digits only                 2600322210
//   {underscored} "." "_" "-" each made "_"       26_003_22210
//   {1} … {9}     its parts, split on "." "_" "-" {1} = 26, {2} = 003
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";

export const LINKS_DIR = "links";
const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const KEYS = ["id", "link", "reason"] as const;
const MAX_REASON = 300;
const PLACEHOLDER_RE = /\{([^{}]*)\}/g;
const PLACEHOLDERS = new Set(["version", "digits", "underscored", "1", "2", "3", "4", "5", "6", "7", "8", "9"]);

export interface LinkRule {
  id: string;
  /** The download link with placeholders for the version; https, at most 500 characters. */
  link: string;
  /** Why the link cannot be read from a page: one line a person can check. */
  reason: string;
}

const bad = (file: string, what: string): Error => new Error(`${LINKS_DIR}/${file}: ${what}`);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Checks one links/<id>.yaml on its own; throws with the reason when it does not fit. */
export function checkLinkRule(file: string, doc: unknown): LinkRule {
  if (!isObj(doc)) throw bad(file, "not a mapping");
  for (const k of Object.keys(doc)) if (!(KEYS as readonly string[]).includes(k)) throw bad(file, `unknown field ${k}`);
  for (const k of KEYS) if (!Object.hasOwn(doc, k)) throw bad(file, `${k} is missing`);
  if (typeof doc.id !== "string" || !ID_RE.test(doc.id) || `${doc.id}.yaml` !== file) throw bad(file, "id must be the file name without .yaml");
  const link = doc.link;
  if (typeof link !== "string" || link.length > 500 || !link.startsWith("https://") || /[\s*?#\\]/.test(link)) throw bad(file, "link must be an https URL of at most 500 characters, without white space, *, ?, # or \\");
  const names = [...link.matchAll(PLACEHOLDER_RE)].map((m) => m[1]!);
  if (!names.length) throw bad(file, "link has no placeholder for the version");
  for (const n of names) if (!PLACEHOLDERS.has(n)) throw bad(file, `unknown placeholder {${n}}`);
  const host = link.slice("https://".length).split("/")[0]!;
  if (PLACEHOLDER_RE.test(host) || /[{}]/.test(link.replace(PLACEHOLDER_RE, ""))) throw bad(file, "the host is fixed, and braces only stand around a placeholder");
  PLACEHOLDER_RE.lastIndex = 0;
  if (typeof doc.reason !== "string" || doc.reason.trim() !== doc.reason || !doc.reason || doc.reason.length > MAX_REASON || /[\n\r]/.test(doc.reason)) {
    throw bad(file, `reason must be one line of at most ${MAX_REASON} characters, without leading or trailing space`);
  }
  return { id: doc.id, link, reason: doc.reason };
}

/** The link `rule` makes of `version`, or null when the version lacks a part the link asks for. */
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

/** Reads and checks every links/<id>.yaml under `root`. A missing folder is no rules. */
export function loadLinkRules(root: string): Map<string, LinkRule> {
  const dir = join(root, LINKS_DIR);
  const out = new Map<string, LinkRule>();
  if (!existsSync(dir)) return out;
  for (const file of readdirSync(dir).sort()) {
    if (!file.endsWith(".yaml")) throw bad(file, "only <id>.yaml files belong here");
    const rule = checkLinkRule(file, parse(readFileSync(join(dir, file), "utf8")));
    out.set(rule.id, rule);
  }
  return out;
}

/** The rule for recipe `id`, or null. */
export function linkRule(root: string, id: string): LinkRule | null {
  if (!ID_RE.test(id)) return null;
  const file = join(root, LINKS_DIR, `${id}.yaml`);
  return existsSync(file) ? checkLinkRule(`${id}.yaml`, parse(readFileSync(file, "utf8"))) : null;
}
