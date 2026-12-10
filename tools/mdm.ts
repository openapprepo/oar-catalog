// MDM facts per app: what an administrator needs to allow an app through MDM profiles (privacy permissions, system
// extensions, background items, notifications), read from the vendor's signed app on a throwaway macOS runner.
//
// The facts are data an administrator can check against the app themselves. They say what an app may need at most,
// never what an organisation should grant: that stays the administrator's choice. A profile is never part of this.
//
// Two parts:
//   inspect()        macOS only. Reads one app (and, for a pkg recipe, the whole expanded payload) without running
//                    any of it: code signatures with codesign, property lists with plutil, linked frameworks with otool.
//   checkMdmEntry()  The one place that decides what an entry may say. Everything from a runner is untrusted input
//                    and goes through it, also the files in mdm/ that people edit by hand.
//
// mdm/<id>.json holds the facts of one recipe. mdm.json lists every recipe in the catalog: an app that was looked at
// and needs nothing has an entry with empty lists, an app that was not looked at yet is "pending". A missing or broken
// mdm/<id>.json never stops a build; its app is listed as "pending" or "failed".
//
// mdm.json is published and signed next to recipes.json: tools/build.ts writes it (assemble) with the same catalog,
// sequence, generated_at and expires_at, and tools/sign.ts signs it only after checkMdmIn, which tools/check-signature.ts
// runs again before anything is published.
//
// Usage:
//   node tools/mdm.ts check                    checks every file in mdm/ and lists what is pending
// The facts themselves are made by tools/verify.ts --mdm <dir>, which downloads and checks each app first. After every app
// update tools/mdm-refresh.ts reads them again and opens a pull request only when the facts changed, so `analysed` names
// the version and file the facts were last read from with this result, not the last version that was checked.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse } from "yaml";
import { checkRecipe, type Recipe } from "./recipe.ts";

const ROOT = resolve(import.meta.dirname, "..");
export const MDM_FILE = "mdm.json";
export const MDM_SCHEMA = "oar.mdm.v1";
/** No single mdm/<id>.json is read when larger than this. */
const MAX_ENTRY_BYTES = 256 * 1024;
const MAX_ITEMS = 100;
const MAX_TEXT = 2000;

// ---------------------------------------------------------------------------------------------------------------
// Privacy permissions an app declares through usage descriptions in its Info.plist, by the service name of the
// privacy profile (com.apple.TCC.configuration-profile-policy) or, from macOS 27, of the app settings declaration.
// A declared permission is what the app may ask for, not what it should get. Full Disk Access, Accessibility and
// Screen Recording have no usage description, so they never show up here.
export const USAGE_KEYS: Readonly<Record<string, string>> = {
  NSAppleEventsUsageDescription: "AppleEvents",
  NSBluetoothAlwaysUsageDescription: "Bluetooth",
  NSBluetoothPeripheralUsageDescription: "Bluetooth",
  NSCalendarsUsageDescription: "Calendar",
  NSCalendarsFullAccessUsageDescription: "Calendar",
  NSCalendarsWriteOnlyAccessUsageDescription: "Calendar",
  NSCameraUsageDescription: "Camera",
  NSContactsUsageDescription: "AddressBook",
  NSDesktopFolderUsageDescription: "SystemPolicyDesktopFolder",
  NSDocumentsFolderUsageDescription: "SystemPolicyDocumentsFolder",
  NSDownloadsFolderUsageDescription: "SystemPolicyDownloadsFolder",
  NSLocalNetworkUsageDescription: "LocalNetwork",
  NSLocationUsageDescription: "Location",
  NSLocationWhenInUseUsageDescription: "Location",
  NSLocationAlwaysAndWhenInUseUsageDescription: "Location",
  NSLocationAlwaysUsageDescription: "Location",
  NSMicrophoneUsageDescription: "Microphone",
  NSNetworkVolumesUsageDescription: "SystemPolicyNetworkVolumes",
  NSPhotoLibraryUsageDescription: "Photos",
  NSRemindersUsageDescription: "Reminders",
  NSRemovableVolumesUsageDescription: "SystemPolicyRemovableVolumes",
  NSSpeechRecognitionUsageDescription: "SpeechRecognition",
};
const SERVICES = new Set(Object.values(USAGE_KEYS));

/** The permissions the keys of an Info.plist declare, sorted and without repeats. */
export function declaredPrivacy(infoKeys: Iterable<string>): string[] {
  const out = new Set<string>();
  for (const k of infoKeys) if (Object.hasOwn(USAGE_KEYS, k)) out.add(USAGE_KEYS[k]!);
  return [...out].sort();
}

// ---------------------------------------------------------------------------------------------------------------
// Designated requirements. A privacy profile, the app settings declaration and a careful administrator all match
// an app by its designated requirement, so a wrong one would let other code through. Only the shapes Apple's tools
// make for a Developer ID app are accepted, and only for the Team ID and identifier the recipe names:
//
//   anchor apple generic
//   and identifier "<id>"                     (or a group "(identifier A or identifier B ...)" that holds <id>)
//   and certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */        Developer ID intermediate
//   and certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */    Developer ID Application leaf
//   and certificate leaf[subject.OU] = <Team ID>
//
// in any order, plus one variation: the three certificate terms inside "(certificate leaf[field.1.2.840.113635.100.6.1.9]
// /* exists */ or ...)", which also lets the Mac App Store build of the same identifier through (Apple signs those).
// Anything else, for example a term joined with "or" that drops the Team ID, is refused.

type Node = { t: "atom"; s: string } | { t: "and" | "or"; c: Node[] } | { t: "not"; c: Node };

const KEYWORDS = new Set(["and", "or", "!", "(", ")"]);

function tokens(dr: string): string[] {
  const out: string[] = [];
  const re = /\s*(\(|\)|!|"(?:[^"\\]|\\.)*"|\/\*.*?\*\/|[^\s()!"]+)/gy;
  let m: RegExpExecArray | null;
  let at = 0;
  while ((m = re.exec(dr))) {
    out.push(m[1]!);
    at = re.lastIndex;
  }
  if (dr.slice(at).trim() !== "") throw new Error("requirement: cannot read it");
  return out;
}

/** Parses the requirement language far enough to judge its shape: and binds tighter than or, as in csreq(1). */
export function parseRequirement(dr: string): Node {
  const tk = tokens(dr);
  let i = 0;
  const peek = () => tk[i];
  const orExpr = (): Node => {
    const c = [andExpr()];
    while (peek() === "or") {
      i++;
      c.push(andExpr());
    }
    return c.length === 1 ? c[0]! : { t: "or", c };
  };
  const andExpr = (): Node => {
    const c = [unary()];
    while (peek() === "and") {
      i++;
      c.push(unary());
    }
    return c.length === 1 ? c[0]! : { t: "and", c };
  };
  const unary = (): Node => {
    const t = peek();
    if (t === "!") {
      i++;
      return { t: "not", c: unary() };
    }
    if (t === "(") {
      i++;
      const n = orExpr();
      if (tk[i++] !== ")") throw new Error("requirement: unbalanced brackets");
      return n;
    }
    const words: string[] = [];
    while (i < tk.length && !KEYWORDS.has(tk[i]!)) words.push(tk[i++]!);
    if (!words.length) throw new Error("requirement: empty term");
    // A quoted value means the same as the bare one: '= "ABC"' is '= ABC'.
    return { t: "atom", s: words.map((w) => (/^"[A-Za-z0-9._-]+"$/.test(w) ? w.slice(1, -1) : w)).join(" ") };
  };
  const n = orExpr();
  if (i !== tk.length) throw new Error("requirement: unexpected text after the end");
  return n;
}

const ANCHOR = "anchor apple generic";
const DEVID_INTERMEDIATE = "certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */";
const DEVID_LEAF = "certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */";
const MAS_LEAF = "certificate leaf[field.1.2.840.113635.100.6.1.9] /* exists */";
const ou = (team: string) => `certificate leaf[subject.OU] = ${team}`;
const IDENT_RE = /^identifier ([A-Za-z0-9][A-Za-z0-9._-]{0,254})$/;

/** The Developer ID terms joined with "and": both certificate markers and the Team ID. */
function devIdSet(nodes: Node[], team: string): boolean {
  const s = nodes.map((n) => (n.t === "atom" ? n.s : "")).sort();
  return s.length === 3 && JSON.stringify(s) === JSON.stringify([DEVID_INTERMEDIATE, DEVID_LEAF, ou(team)].sort());
}

/**
 * The identifiers a designated requirement allows when it has one of the accepted shapes for `team` and holds
 * `identifier`; otherwise an error that says why. Extra identifiers in a group must share the first part of
 * `identifier` up to its last dot (com.google.Chrome allows com.google.Chrome.beta, never com.example.Other).
 */
export function checkRequirement(dr: string, identifier: string, team: string): string[] {
  if (dr.length > MAX_TEXT) throw new Error("requirement: too long");
  const root = parseRequirement(dr);
  const terms = root.t === "and" ? root.c : [root];
  let anchor = false;
  let ids: string[] | null = null;
  const devid: Node[] = [];
  let mas = false;
  for (const n of terms) {
    if (n.t === "atom" && n.s === ANCHOR && !anchor) anchor = true;
    else if (n.t === "atom" && IDENT_RE.test(n.s) && !ids) ids = [IDENT_RE.exec(n.s)![1]!];
    else if (n.t === "or" && !ids && n.c.every((c) => c.t === "atom" && IDENT_RE.test(c.s))) ids = n.c.map((c) => IDENT_RE.exec((c as { s: string }).s)![1]!);
    else if (n.t === "atom" && [DEVID_INTERMEDIATE, DEVID_LEAF, ou(team)].includes(n.s)) devid.push(n);
    else if (n.t === "or" && !mas && n.c.length === 2 && n.c[0]!.t === "atom" && n.c[0]!.s === MAS_LEAF && n.c[1]!.t === "and" && devIdSet(n.c[1]!.c, team)) mas = true;
    else throw new Error(`requirement: a term that is not allowed: ${show(n)}`);
  }
  if (!anchor) throw new Error("requirement: no anchor apple generic");
  if (!ids || !ids.includes(identifier)) throw new Error(`requirement: does not name identifier ${identifier}`);
  const family = identifier.includes(".") ? identifier.slice(0, identifier.lastIndexOf(".") + 1) : `${identifier}.`;
  const stray = ids.filter((x) => x !== identifier && !x.startsWith(family) && !x.startsWith(`${identifier}.`));
  if (stray.length) throw new Error(`requirement: also allows unrelated identifiers ${stray.join(", ")}`);
  if (mas ? devid.length !== 0 : !devIdSet(devid, team)) throw new Error(`requirement: not the Developer ID shape for Team ID ${team}`);
  return ids;
}

/** The standard Developer ID requirement for one identifier and Team ID, in the shape checkRequirement accepts. */
export function standardRequirement(identifier: string, team: string): string {
  if (!BUNDLE_RE.test(identifier) || !TEAM_RE.test(team)) throw new Error("requirement: bad identifier or Team ID");
  return `identifier "${identifier}" and ${ANCHOR} and ${DEVID_INTERMEDIATE} and ${DEVID_LEAF} and certificate leaf[subject.OU] = "${team}"`;
}

function show(n: Node): string {
  if (n.t === "atom") return n.s;
  if (n.t === "not") return `! ${show(n.c)}`;
  return `(${n.c.map(show).join(` ${n.t} `)})`;
}

// ---------------------------------------------------------------------------------------------------------------
// The entry format.

export const STATUSES = ["analysed", "pending", "failed"] as const;
export const FAIL_REASONS = ["download-failed", "not-verified", "requirement-refused", "inspect-failed", "invalid-data"] as const;
/** "unknown": a launchd label only the recipe names, made by a package script or by the app at run time. */
export const BACKGROUND_KINDS = ["agent", "daemon", "login_item", "unknown"] as const;
export const FOUND_IN = ["app", "package", "install", "recipe"] as const;
export const EXTENSION_TYPES = ["network", "endpoint_security", "driver", "other"] as const;

export interface Code {
  /** As codesign says it: the bundle ID for an app, the signing identifier for a helper. */
  identifier: string;
  team_id: string;
  designated_requirement: string;
  /**
   * "app": the app's own designated requirement. "catalog": the app's own has a weaker shape (for example no Team
   * ID), so CI built the standard Developer ID requirement for its identifier and Team ID and checked that the app
   * satisfies it. Only on the app's own code.
   */
  requirement_from?: "app" | "catalog";
}
export interface Helper extends Code {
  /** Relative to the app bundle, or for a pkg recipe an absolute path where the package puts it. */
  path: string;
  identifier_type: "bundleID" | "path";
}
export interface BackgroundItem {
  kind: (typeof BACKGROUND_KINDS)[number];
  label?: string;
  bundle_id?: string;
  /** The program the item runs, as its property list names it. */
  program?: string;
  /** The Team ID that signed that program, when CI could read it. */
  team_id?: string;
  found_in: (typeof FOUND_IN)[number];
}
export interface SystemExtension {
  bundle_id: string;
  team_id: string;
  types: (typeof EXTENSION_TYPES)[number][];
}
export interface Advice {
  service: string;
  target: string;
  reason: string;
}
export interface MdmEntry {
  id: string;
  status: (typeof STATUSES)[number];
  reason?: (typeof FAIL_REASONS)[number];
  analysed?: { version: string | null; at: string; source_sha256: string | null; method: "static" | "install" };
  code?: Code;
  helpers?: Helper[];
  declared_privacy?: string[];
  system_extensions?: SystemExtension[];
  kernel_extensions?: { bundle_id: string; team_id: string }[];
  background_items?: BackgroundItem[];
  notifications?: boolean;
  advice?: Advice[];
}

const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const TEAM_RE = /^[A-Z0-9]{10}$/;
const BUNDLE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;
const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,254}$/;
const PATH_RE = /^[^\0\n]{1,1000}$/;
const TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+() -]{0,59}$/;
export const ANALYSED_KEYS = ["id", "status", "analysed", "code", "helpers", "declared_privacy", "system_extensions", "kernel_extensions", "background_items", "notifications", "advice"] as const;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
function keysOnly(o: Record<string, unknown>, allowed: readonly string[], where: string): void {
  const extra = Object.keys(o).filter((k) => !allowed.includes(k));
  if (extra.length) throw new Error(`${where}: unknown field ${extra.join(", ")}`);
}
function str(v: unknown, re: RegExp, where: string): string {
  if (typeof v !== "string" || !re.test(v)) throw new Error(`${where}: not valid`);
  return v;
}
function list<T>(v: unknown, where: string, each: (x: unknown, w: string) => T): T[] {
  if (!Array.isArray(v) || v.length > MAX_ITEMS) throw new Error(`${where}: must be a list of at most ${MAX_ITEMS}`);
  return v.map((x, i) => each(x, `${where}[${i}]`));
}

function checkCode(v: unknown, where: string, expect?: { identifier: string; team: string }): Code {
  if (!isObj(v)) throw new Error(`${where}: not an object`);
  keysOnly(v, ["identifier", "team_id", "designated_requirement", "requirement_from", "path", "identifier_type"], where);
  const identifier = str(v.identifier, BUNDLE_RE, `${where}.identifier`);
  const team_id = str(v.team_id, TEAM_RE, `${where}.team_id`);
  if (expect && (identifier !== expect.identifier || team_id !== expect.team)) throw new Error(`${where}: is not ${expect.identifier} of Team ID ${expect.team}`);
  if (typeof v.designated_requirement !== "string") throw new Error(`${where}.designated_requirement: missing`);
  checkRequirement(v.designated_requirement, identifier, team_id);
  const code: Code = { identifier, team_id, designated_requirement: v.designated_requirement };
  if (v.requirement_from !== undefined) {
    if (!expect || (v.requirement_from !== "app" && v.requirement_from !== "catalog")) throw new Error(`${where}.requirement_from: not valid`);
    code.requirement_from = v.requirement_from;
  }
  return code;
}

/**
 * Checks one entry against its recipe and returns it with only known fields. The app's own code must be the
 * recipe's bundle ID and Team ID; a helper, extension or background item may carry another Team ID (a bundled
 * component of another vendor), which is shown, never hidden.
 */
export function checkMdmEntry(v: unknown, r: Recipe): MdmEntry {
  const where = `mdm/${r.id}.json`;
  if (!isObj(v)) throw new Error(`${where}: not an object`);
  if (v.id !== r.id) throw new Error(`${where}: id is not ${r.id}`);
  if (v.status === "pending") {
    keysOnly(v, ["id", "status"], where);
    return { id: r.id, status: "pending" };
  }
  if (v.status === "failed") {
    keysOnly(v, ["id", "status", "reason"], where);
    if (!FAIL_REASONS.includes(v.reason as never)) throw new Error(`${where}.reason: not valid`);
    return { id: r.id, status: "failed", reason: v.reason as MdmEntry["reason"] };
  }
  if (v.status !== "analysed") throw new Error(`${where}.status: not valid`);
  keysOnly(v, ANALYSED_KEYS, where);
  const missing = ANALYSED_KEYS.filter((k) => !(k in v));
  if (missing.length) throw new Error(`${where}: an analysed entry has every field, missing ${missing.join(", ")}`);

  const a = v.analysed;
  if (!isObj(a)) throw new Error(`${where}.analysed: not an object`);
  keysOnly(a, ["version", "at", "source_sha256", "method"], `${where}.analysed`);
  const analysed = {
    version: a.version === null ? null : str(a.version, VERSION_RE, `${where}.analysed.version`),
    at: str(a.at, TIME_RE, `${where}.analysed.at`),
    source_sha256: a.source_sha256 === null ? null : str(a.source_sha256, SHA_RE, `${where}.analysed.source_sha256`),
    method: (["static", "install"].includes(a.method as string) ? a.method : (() => { throw new Error(`${where}.analysed.method: not valid`); })()) as "static" | "install",
  };
  const code = checkCode(v.code, `${where}.code`, { identifier: r.bundle_id, team: r.team_id });

  const helpers = list(v.helpers, `${where}.helpers`, (x, w) => {
    const c = checkCode(x, w);
    const h = x as Record<string, unknown>;
    if (h.identifier_type !== "bundleID" && h.identifier_type !== "path") throw new Error(`${w}.identifier_type: not valid`);
    return { path: str(h.path, PATH_RE, `${w}.path`), identifier_type: h.identifier_type, identifier: c.identifier, team_id: c.team_id, designated_requirement: c.designated_requirement } as Helper;
  });

  const declared_privacy = list(v.declared_privacy, `${where}.declared_privacy`, (x, w) => {
    if (typeof x !== "string" || !SERVICES.has(x)) throw new Error(`${w}: unknown service`);
    return x;
  });

  const system_extensions = list(v.system_extensions, `${where}.system_extensions`, (x, w) => {
    if (!isObj(x)) throw new Error(`${w}: not an object`);
    keysOnly(x, ["bundle_id", "team_id", "types"], w);
    const types = list(x.types, `${w}.types`, (t, tw) => {
      if (!EXTENSION_TYPES.includes(t as never)) throw new Error(`${tw}: not valid`);
      return t as SystemExtension["types"][number];
    });
    if (!types.length) throw new Error(`${w}.types: empty`);
    return { bundle_id: str(x.bundle_id, BUNDLE_RE, `${w}.bundle_id`), team_id: str(x.team_id, TEAM_RE, `${w}.team_id`), types };
  });

  const kernel_extensions = list(v.kernel_extensions, `${where}.kernel_extensions`, (x, w) => {
    if (!isObj(x)) throw new Error(`${w}: not an object`);
    keysOnly(x, ["bundle_id", "team_id"], w);
    return { bundle_id: str(x.bundle_id, BUNDLE_RE, `${w}.bundle_id`), team_id: str(x.team_id, TEAM_RE, `${w}.team_id`) };
  });

  const background_items = list(v.background_items, `${where}.background_items`, (x, w) => {
    if (!isObj(x)) throw new Error(`${w}: not an object`);
    keysOnly(x, ["kind", "label", "bundle_id", "program", "team_id", "found_in"], w);
    if (!BACKGROUND_KINDS.includes(x.kind as never)) throw new Error(`${w}.kind: not valid`);
    if (!FOUND_IN.includes(x.found_in as never)) throw new Error(`${w}.found_in: not valid`);
    if (x.label === undefined && x.bundle_id === undefined) throw new Error(`${w}: needs a label or a bundle_id`);
    const item: BackgroundItem = { kind: x.kind as BackgroundItem["kind"], found_in: x.found_in as BackgroundItem["found_in"] };
    if (x.label !== undefined) item.label = str(x.label, LABEL_RE, `${w}.label`);
    if (x.bundle_id !== undefined) item.bundle_id = str(x.bundle_id, BUNDLE_RE, `${w}.bundle_id`);
    if (x.program !== undefined) item.program = str(x.program, PATH_RE, `${w}.program`);
    if (x.team_id !== undefined) item.team_id = str(x.team_id, TEAM_RE, `${w}.team_id`);
    return item;
  });

  if (typeof v.notifications !== "boolean") throw new Error(`${where}.notifications: not true or false`);

  const advice = list(v.advice, `${where}.advice`, (x, w) => {
    if (!isObj(x)) throw new Error(`${w}: not an object`);
    keysOnly(x, ["service", "target", "reason"], w);
    if (typeof x.service !== "string" || !/^[A-Za-z]{1,60}$/.test(x.service)) throw new Error(`${w}.service: not valid`);
    if (typeof x.reason !== "string" || x.reason.length < 10 || x.reason.length > 300 || /[\0\n<>]/.test(x.reason)) throw new Error(`${w}.reason: one sentence of 10 to 300 characters`);
    return { service: x.service, target: str(x.target, /^(app|[^\0\n]{1,1000})$/, `${w}.target`), reason: x.reason };
  });

  return { id: r.id, status: "analysed", analysed, code, helpers, declared_privacy, system_extensions, kernel_extensions, background_items, notifications: v.notifications, advice };
}

// ---------------------------------------------------------------------------------------------------------------
// mdm.json: one entry per recipe, always.

export interface MdmFile {
  schema: typeof MDM_SCHEMA;
  catalog: string;
  sequence: number;
  generated_at: string;
  expires_at: string;
  apps: MdmEntry[];
}

/** The head every file of one build shares: mdm.json has exactly that of the recipes.json next to it. */
export interface MdmHead {
  catalog: string;
  sequence: number;
  generated_at: string;
  expires_at: string;
}

/** Readers may refuse an mdm.json larger than this, so none is built. */
export const MAX_MDM_BYTES = 10 * 1024 * 1024;

/**
 * Every recipe gets an entry: its mdm/<id>.json when that passes checkMdmEntry, "failed" (invalid-data) when it does
 * not, and "pending" when there is none. Entries without a recipe are left out. Never throws over one entry.
 */
export function assemble(head: MdmHead, recipes: Recipe[], read: (id: string) => unknown, warn: (m: string) => void = () => {}): MdmFile {
  const apps = [...recipes]
    .sort((a, b) => (a.id < b.id ? -1 : 1))
    .map((r): MdmEntry => {
      let raw: unknown;
      try {
        raw = read(r.id);
      } catch (e) {
        warn(`mdm/${r.id}.json: ${(e as Error).message}`);
        return { id: r.id, status: "failed", reason: "invalid-data" };
      }
      if (raw === undefined) return { id: r.id, status: "pending" };
      try {
        return checkMdmEntry(raw, r);
      } catch (e) {
        warn((e as Error).message);
        return { id: r.id, status: "failed", reason: "invalid-data" };
      }
    });
  return { schema: MDM_SCHEMA, catalog: head.catalog, sequence: head.sequence, generated_at: head.generated_at, expires_at: head.expires_at, apps };
}

/**
 * Checks an mdm.json against the recipes it was built with, the way a reader should: the fields of the head and
 * nothing else, one entry per recipe in the order of their ids (no more, no less), and every entry exactly as
 * checkMdmEntry returns it, so nothing unchecked rides along. Throws on the first problem.
 */
export function checkMdm(v: unknown, recipes: Recipe[]): MdmFile {
  if (!isObj(v)) throw new Error("not an object");
  keysOnly(v, ["schema", "catalog", "sequence", "generated_at", "expires_at", "apps"], "mdm.json");
  if (v.schema !== MDM_SCHEMA) throw new Error(`schema is not ${MDM_SCHEMA}`);
  if (typeof v.catalog !== "string" || !ID_RE.test(v.catalog)) throw new Error("catalog: not valid");
  if (!Number.isSafeInteger(v.sequence) || (v.sequence as number) < 1) throw new Error("sequence: not valid");
  str(v.generated_at, TIME_RE, "generated_at");
  str(v.expires_at, TIME_RE, "expires_at");
  if (!Array.isArray(v.apps)) throw new Error("apps: not a list");
  const ids = recipes.map((r) => r.id).sort();
  const listed = v.apps.map((a) => (isObj(a) ? a.id : undefined));
  if (listed.length !== ids.length || listed.some((id, i) => id !== ids[i])) {
    const missing = ids.filter((id) => !listed.includes(id));
    const extra = listed.filter((id) => typeof id !== "string" || !ids.includes(id));
    throw new Error(`apps: not one entry per recipe in order of id${missing.length ? `; missing ${missing.slice(0, 5).join(", ")}` : ""}${extra.length ? `; no recipe for ${extra.slice(0, 5).map(String).join(", ")}` : ""}`);
  }
  const byId = new Map(recipes.map((r) => [r.id, r]));
  for (const a of v.apps as { id: string }[]) {
    const r = byId.get(a.id)!;
    if (!isDeepStrictEqual(checkMdmEntry(a, r), a)) throw new Error(`apps: the entry of ${r.id} holds more than its check keeps`);
  }
  return v as unknown as MdmFile;
}

/** Checks dist/mdm.json against the recipes.json next to it: checkMdm, and the same head as that recipes.json. */
export function checkMdmIn(dist: string): MdmFile {
  const file = join(dist, MDM_FILE);
  if (statSync(file).size > MAX_MDM_BYTES) throw new Error(`larger than ${MAX_MDM_BYTES} bytes`);
  const recipes = JSON.parse(readFileSync(join(dist, "recipes.json"), "utf8")) as MdmHead & { recipes: Recipe[] };
  const doc = checkMdm(JSON.parse(readFileSync(file, "utf8")), recipes.recipes);
  for (const k of ["catalog", "sequence", "generated_at", "expires_at"] as const) {
    if (doc[k] !== recipes[k]) throw new Error(`${k} differs from recipes.json`);
  }
  return doc;
}

/** Reads mdm/<id>.json: undefined when there is none, an error when it cannot be read as JSON. */
export function readEntry(dir: string, id: string): unknown {
  if (!ID_RE.test(id)) throw new Error("bad id");
  const file = join(dir, `${id}.json`);
  if (!existsSync(file)) return undefined;
  if (statSync(file).size > MAX_ENTRY_BYTES) throw new Error("file too large");
  return JSON.parse(readFileSync(file, "utf8"));
}

// ---------------------------------------------------------------------------------------------------------------
// Reading an app on macOS. Nothing here runs code from the app.

const sh = (cmd: string, args: string[], input?: string): string => {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"], timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
  } catch (e) {
    return "";
  }
};
/** codesign writes its details to stderr, also on success. */
const sh2 = (cmd: string, args: string[]): string => {
  try {
    return execFileSync("/bin/sh", ["-c", '"$0" "$@" 2>&1', cmd, ...args], { encoding: "utf8", timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
  } catch (e) {
    return String((e as { stdout?: string }).stdout ?? "");
  }
};

/** A property list (XML or binary) as JSON, or null. Values JSON cannot hold (dates, data) make plutil refuse. */
export function readPlist(file: string): Record<string, unknown> | null {
  if (!existsSync(file)) return null;
  const out = sh("/usr/bin/plutil", ["-convert", "json", "-o", "-", file]);
  if (out) {
    try {
      const v = JSON.parse(out);
      return isObj(v) ? v : null;
    } catch {
      return null;
    }
  }
  // Fall back to reading single keys: an Info.plist with a date in it still has string keys worth reading.
  const keys = sh("/usr/bin/plutil", ["-p", file]);
  if (!keys) return null;
  const o: Record<string, unknown> = {};
  for (const m of keys.matchAll(/^ {2}"([^"]+)" => "([^"]*)"$/gm)) o[m[1]!] = m[2];
  return o;
}

interface Signing {
  identifier: string | null;
  team: string | null;
  requirement: string | null;
}
export function signing(path: string): Signing {
  const d = sh2("/usr/bin/codesign", ["-dv", "--verbose=2", path]);
  const r = sh2("/usr/bin/codesign", ["-d", "-r-", path]);
  return {
    identifier: /^Identifier=(.+)$/m.exec(d)?.[1]?.trim() ?? null,
    team: /^TeamIdentifier=([A-Z0-9]{10})$/m.exec(d)?.[1] ?? null,
    requirement: /^designated => (.+)$/m.exec(r)?.[1]?.trim() ?? null,
  };
}

/** Whether the code at `path` satisfies a requirement, as codesign checks it. */
function satisfies(path: string, requirement: string): boolean {
  try {
    execFileSync("/usr/bin/codesign", ["--verify", `-R=${requirement}`, path], { stdio: "ignore", timeout: 120_000 });
    return true;
  } catch {
    return false;
  }
}

function entitlements(path: string): Record<string, unknown> {
  const xml = sh2("/usr/bin/codesign", ["-d", "--entitlements", "-", "--xml", path]);
  const start = xml.indexOf("<?xml");
  if (start < 0) return {};
  const json = sh("/usr/bin/plutil", ["-convert", "json", "-o", "-", "-"], xml.slice(start));
  try {
    const v = JSON.parse(json);
    return isObj(v) ? v : {};
  } catch {
    return {};
  }
}

export function extensionTypes(ent: Record<string, unknown>, info: Record<string, unknown> | null): SystemExtension["types"] {
  const t = new Set<SystemExtension["types"][number]>();
  if (ent["com.apple.developer.networking.networkextension"] !== undefined) t.add("network");
  if (ent["com.apple.developer.endpoint-security.client"] === true) t.add("endpoint_security");
  if (Object.keys(ent).some((k) => k.startsWith("com.apple.developer.driverkit"))) t.add("driver");
  const ns = info && isObj(info.NetworkExtension) ? info.NetworkExtension : null;
  if (ns) t.add("network");
  if (!t.size) t.add("other");
  return [...t].sort();
}

const dirs = (d: string, ext: string) => (existsSync(d) ? readdirSync(d).filter((f) => f.endsWith(ext)).map((f) => join(d, f)).sort() : []);

/** The program a launchd property list runs, relative to the bundle when it is inside it. */
function launchdItem(plist: string, kind: "agent" | "daemon", foundIn: BackgroundItem["found_in"], resolveProgram: (p: string) => string | null): BackgroundItem | null {
  const p = readPlist(plist);
  if (!p) return null;
  const item: BackgroundItem = { kind, found_in: foundIn };
  if (typeof p.Label === "string" && LABEL_RE.test(p.Label)) item.label = p.Label;
  const assoc = Array.isArray(p.AssociatedBundleIdentifiers) ? p.AssociatedBundleIdentifiers : typeof p.AssociatedBundleIdentifiers === "string" ? [p.AssociatedBundleIdentifiers] : [];
  const bid = assoc.find((x) => typeof x === "string" && BUNDLE_RE.test(x));
  if (typeof bid === "string") item.bundle_id = bid;
  const program = typeof p.BundleProgram === "string" ? p.BundleProgram : typeof p.Program === "string" ? p.Program : Array.isArray(p.ProgramArguments) && typeof p.ProgramArguments[0] === "string" ? p.ProgramArguments[0] : null;
  if (program && PATH_RE.test(program)) {
    item.program = program;
    const onDisk = resolveProgram(program);
    if (onDisk) {
      const s = signing(onDisk);
      if (s.team) item.team_id = s.team;
    }
  }
  return item.label || item.bundle_id ? item : null;
}

/**
 * Everything one app may need, read from the bundle and, for a pkg recipe, from the whole expanded payload
 * (`payload`, the folder pkgutil --expand-full made). Never runs any of it. Throws when the app's own signature
 * cannot be read or its designated requirement has a shape that is not accepted.
 */
export function inspect(app: string, r: Recipe, o: { payload?: string; version: string | null; sha256: string | null; now?: Date }): MdmEntry {
  const own = signing(app);
  if (!own.requirement || own.identifier !== r.bundle_id || own.team !== r.team_id) throw new Error(`the app is ${own.identifier ?? "?"} of Team ID ${own.team ?? "?"}, the recipe says ${r.bundle_id} of ${r.team_id}`);
  let requirement = own.requirement;
  let requirementFrom: "app" | "catalog" = "app";
  try {
    checkRequirement(own.requirement, r.bundle_id, r.team_id);
  } catch {
    // A weaker requirement of the vendor's (Sonos: no Team ID) is never published; the standard one is, when the app
    // really satisfies it.
    requirement = standardRequirement(r.bundle_id, r.team_id);
    if (!satisfies(app, requirement)) throw new Error("requirement: the app's own has a shape that is not accepted, and the app does not satisfy the standard one");
    requirementFrom = "catalog";
  }
  const contents = join(app, "Contents");

  // Helpers that may need a permission of their own: privileged helpers (SMJobBless), login item apps, and the
  // programs of launchd property lists.
  const helpers: Helper[] = [];
  const addHelper = (path: string, shown: string) => {
    const s = signing(path);
    if (!s.identifier || !s.team || !s.requirement) return;
    try {
      checkRequirement(s.requirement, s.identifier, s.team);
    } catch {
      return;
    }
    if (helpers.some((h) => h.path === shown)) return;
    const isBundle = existsSync(join(path, "Contents/Info.plist"));
    helpers.push({ path: shown, identifier_type: isBundle ? "bundleID" : "path", identifier: s.identifier, team_id: s.team, designated_requirement: s.requirement });
  };
  const background: BackgroundItem[] = [];
  const addItem = (it: BackgroundItem) => {
    if (!background.some((b) => (it.label && b.label === it.label) || (!it.label && it.bundle_id && b.bundle_id === it.bundle_id))) background.push(it);
  };
  const system_extensions: SystemExtension[] = [];
  const kernel_extensions: { bundle_id: string; team_id: string }[] = [];
  const addKexts = (dir: string) => {
    for (const k of dirs(dir, ".kext")) {
      const info = readPlist(join(k, "Contents/Info.plist"));
      const s = signing(k);
      const bid = typeof info?.CFBundleIdentifier === "string" ? info.CFBundleIdentifier : null;
      if (bid && BUNDLE_RE.test(bid) && s.team && !kernel_extensions.some((e) => e.bundle_id === bid)) kernel_extensions.push({ bundle_id: bid, team_id: s.team });
    }
  };
  const declared = new Set<string>();

  const roots = o.payload ? payloadRoots(o.payload) : [];
  // Where a file of the payload ends up: its path below the payload root, from "/".
  const installedPath = (file: string): string => {
    const root = roots.find((r) => file.startsWith(r + "/"));
    return root ? `/${relative(root, file)}` : file;
  };
  const inPayload = (p: string): string | null => {
    if (!p.startsWith("/")) return null;
    for (const root of roots) if (existsSync(join(root, p))) return join(root, p);
    return null;
  };

  /**
   * One bundle: the app itself, or for a pkg every other app the package installs (Karabiner-Elements puts its
   * driver extension in a separate manager app). `show` turns a file into the path an admin sees.
   */
  const scanBundle = (bundle: string, foundIn: BackgroundItem["found_in"], show: (f: string) => string) => {
    const c = join(bundle, "Contents");
    const resolve = (p: string): string | null => {
      if (p.startsWith("/")) return inPayload(p);
      const full = join(bundle, p);
      return existsSync(full) ? full : null;
    };
    for (const f of dirs(join(c, "Library/LaunchServices"), "")) if (statSync(f).isFile()) addHelper(f, show(f));
    for (const [d, kind] of [["Library/LaunchAgents", "agent"], ["Library/LaunchDaemons", "daemon"]] as const) {
      for (const f of dirs(join(c, d), ".plist")) {
        const it = launchdItem(f, kind, foundIn, resolve);
        if (it) addItem(it);
        const prog = it?.program ? resolve(it.program) : null;
        if (prog) addHelper(prog, show(prog));
      }
    }
    for (const a of dirs(join(c, "Library/LoginItems"), ".app")) {
      addHelper(a, show(a));
      const info = readPlist(join(a, "Contents/Info.plist"));
      const s = signing(a);
      const bid = typeof info?.CFBundleIdentifier === "string" && BUNDLE_RE.test(info.CFBundleIdentifier) ? info.CFBundleIdentifier : null;
      if (bid) addItem({ kind: "login_item", label: bid, bundle_id: bid, program: show(a), ...(s.team ? { team_id: s.team } : {}), found_in: foundIn });
      for (const p of declaredPrivacy(Object.keys(info ?? {}))) declared.add(p);
    }
    // Network and endpoint security extensions end in .systemextension, DriverKit drivers in .dext.
    for (const x of [...dirs(join(c, "Library/SystemExtensions"), ".systemextension"), ...dirs(join(c, "Library/SystemExtensions"), ".dext")]) {
      const info = readPlist(join(x, "Contents/Info.plist"));
      const s = signing(x);
      const bid = typeof info?.CFBundleIdentifier === "string" ? info.CFBundleIdentifier : s.identifier;
      if (!bid || !BUNDLE_RE.test(bid) || !s.team || system_extensions.some((e) => e.bundle_id === bid)) continue;
      const types = extensionTypes(entitlements(x), info);
      system_extensions.push({ bundle_id: bid, team_id: s.team, types: x.endsWith(".dext") && types.includes("other") ? ["driver"] : types });
    }
    addKexts(join(c, "Library/Extensions"));
  };

  scanBundle(app, "app", (f) => relative(app, f));
  if (o.payload) {
    const own = realpathSync(app);
    for (const b of roots.flatMap((r) => bundlesIn(r))) {
      if (realpathSync(b) !== own) scanBundle(b, "package", installedPath);
    }
    // A pkg also puts launchd property lists, helpers and kexts in /Library itself.
    for (const root of roots) {
      for (const [d, kind] of [["Library/LaunchAgents", "agent"], ["Library/LaunchDaemons", "daemon"]] as const) {
        for (const f of dirs(join(root, d), ".plist")) {
          const it = launchdItem(f, kind, "package", inPayload);
          if (it) addItem(it);
          const prog = it?.program ? inPayload(it.program) : null;
          if (prog) addHelper(prog, installedPath(prog));
        }
      }
      for (const f of dirs(join(root, "Library/PrivilegedHelperTools"), "")) if (statSync(f).isFile()) addHelper(f, installedPath(f));
      addKexts(join(root, "Library/Extensions"));
    }
  }
  // Labels the reviewed recipe removes on uninstall, which neither the bundle nor the payload shows: a package's
  // script or the app itself makes them.
  // A draft may still say REVIEW here instead of a list.
  const named = Array.isArray(r.uninstall?.launchd) ? r.uninstall!.launchd : [];
  for (const label of named) {
    if (!background.some((b) => b.label === label || b.bundle_id === label) && LABEL_RE.test(label)) background.push({ kind: "unknown", label, found_in: "recipe" });
  }

  const info = readPlist(join(contents, "Info.plist")) ?? {};
  for (const p of declaredPrivacy(Object.keys(info))) declared.add(p);

  return {
    id: r.id,
    status: "analysed",
    analysed: { version: o.version, at: (o.now ?? new Date()).toISOString().replace(/\.\d{3}Z$/, "Z"), source_sha256: o.sha256, method: "static" },
    code: { identifier: r.bundle_id, team_id: r.team_id, designated_requirement: requirement, requirement_from: requirementFrom },
    helpers: helpers.sort((a, b) => (a.path < b.path ? -1 : 1)),
    declared_privacy: [...declared].sort(),
    system_extensions,
    kernel_extensions,
    background_items: background,
    notifications: postsNotifications(app, info),
    advice: [],
  };
}

/** Every .app a payload holds, also hidden ones and ones deep in /Library, but not apps inside another bundle. */
function bundlesIn(root: string, depth = 8): string[] {
  if (depth < 0 || !existsSync(root)) return [];
  const out: string[] = [];
  for (const e of readdirSync(root, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const p = join(root, e.name);
    if (e.name.endsWith(".app")) out.push(p);
    else if (!/\.(framework|bundle|plugin|kext|systemextension|dext|xpc|appex)$/.test(e.name)) out.push(...bundlesIn(p, depth - 1));
  }
  return out.sort();
}

/** The folders of an expanded package that stand for "/": each component package's Payload. */
function payloadRoots(expanded: string): string[] {
  const out: string[] = [];
  const walk = (d: string, depth: number) => {
    if (depth < 0 || !existsSync(d)) return;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      if (e.name === "Payload") out.push(join(d, e.name));
      else if (!e.name.endsWith(".app")) walk(join(d, e.name), depth - 1);
    }
  };
  walk(expanded, 3);
  return out;
}

/**
 * Whether the app can post notifications: it declares an alert style, links UserNotifications, or names one of
 * the notification classes in its own binaries or the frameworks it ships (Electron's, Firefox's XUL). A guess from
 * the binaries that errs towards true.
 */
function postsNotifications(app: string, info: Record<string, unknown>): boolean {
  if (typeof info.NSUserNotificationAlertStyle === "string") return true;
  const binaries = [...dirs(join(app, "Contents/MacOS"), ""), ...dirs(join(app, "Contents/Frameworks"), ".framework").map((f) => join(f, basename(f, ".framework")))].filter((b) => existsSync(b) && statSync(b).isFile());
  if (binaries.some((b) => /UserNotifications\.framework/.test(sh("/usr/bin/otool", ["-L", b])))) return true;
  return binaries.some((b) => {
    try {
      execFileSync("/usr/bin/grep", ["-q", "-a", "-E", "UNUserNotificationCenter|NSUserNotificationCenter", b], { stdio: "ignore", timeout: 120_000 });
      return true;
    } catch {
      return false;
    }
  });
}

/** Adds what an install test saw: launchd jobs that only exist after installing. */
export function addInstalled(entry: MdmEntry, items: BackgroundItem[]): void {
  if (entry.status !== "analysed") return;
  for (const it of items) {
    const known = entry.background_items!.find((b) => b.label && b.label === it.label);
    if (known) {
      if (known.found_in === "recipe") Object.assign(known, it);
    } else entry.background_items!.push(it);
  }
  entry.analysed!.method = "install";
}

/** The launchd jobs an install added, read from their property lists in /Library. */
export function installedItems(files: string[]): BackgroundItem[] {
  return files.flatMap((f) => {
    const kind = f.includes("/LaunchDaemons/") ? "daemon" : "agent";
    const it = launchdItem(f, kind, "install", (p) => (p.startsWith("/") && existsSync(p) ? p : null));
    return it ? [it] : [];
  });
}

// ---------------------------------------------------------------------------------------------------------------

function loadRecipes(): Recipe[] {
  return readdirSync(join(ROOT, "recipes"))
    .filter((f) => f.endsWith(".yaml"))
    .sort()
    .map((f) => checkRecipe(f, parse(readFileSync(join(ROOT, "recipes", f), "utf8"))));
}

function main(): void {
  const [cmd] = process.argv.slice(2);
  const recipes = loadRecipes();
  const dir = join(ROOT, "mdm");
  if (cmd === "check") {
    const stray = existsSync(dir) ? readdirSync(dir).filter((f) => !recipes.some((r) => `${r.id}.json` === f)) : [];
    const problems: string[] = stray.map((f) => `mdm/${f}: no recipe has this id`);
    const file = assemble({ catalog: "oar", sequence: 1, generated_at: "1970-01-01T00:00:00Z", expires_at: "1970-01-01T00:00:00Z" }, recipes, (id) => readEntry(dir, id), (m) => problems.push(m));
    const count = (s: string) => file.apps.filter((a) => a.status === s).length;
    console.log(`${file.apps.length} apps: ${count("analysed")} analysed, ${count("pending")} pending, ${count("failed")} failed`);
    // A warning, never a failure: these facts are optional help and never hold anything back.
    for (const p of problems) console.log(`::warning::${p}`);
    return;
  }
  console.error("usage: node tools/mdm.ts check   (dist/mdm.json is written by tools/build.ts)");
  process.exitCode = 2;
}

if (import.meta.main) main();
