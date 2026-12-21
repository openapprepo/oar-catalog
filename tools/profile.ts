// Configuration profiles per app, from the two halves: what the app may need (mdm/<id>.json, its checked MDM facts)
// and what a profile can manage on the newest macOS (mdm-capabilities/capabilities.json, read from Apple's schemas).
// Only the newest macOS is supported, so every profile is made for the release Apple's schemas are at.
//
// The facts are what the analysis found in the app, not what an organization needs, so they can ask for more than is
// wanted. Each app therefore gets up to three .mobileconfigs that an administrator deploys separately:
//
//   <App>_Permissions_v<n>         grants no access to anyone's data, only takes away friction:
//            system extensions, kernel extensions          allowed by Team ID and bundle ID, with their types.
//            managed login items (com.apple.servicemanagement)  a rule per background item something showed exists,
//                     by bundle ID or launchd label, limited to the Team ID that signed it. Never a rule for a whole
//                     Team ID: that would also allow every other item that vendor signs. Labels only the recipe names
//                     are left out: nothing showed they exist.
//            privacy (com.apple.TCC.configuration-profile-policy)  only AllowStandardUserToSetSystemService (Screen
//                     Recording, Input Monitoring): a standard user may turn it on, nothing is turned on.
//   <App>_Privacy-REVIEW_v<n>      opt-in, to review before deploying: privacy services turned on without asking,
//            for every service the app's code requests or uses (a service its code only possibly uses is left out),
//            or that a person confirmed in the facts' advice. A usage description in the Info.plist alone grants
//            nothing: it only says what the app might ask for. A service that has one needs both: the code that asks
//            for it, and the usage description without which macOS ends the app when it does. Full Disk Access only
//            when a person confirmed it.
//            Left out: services a profile can only deny (Camera, Microphone), and AppleEvents, which needs the
//            receiving app. The description names the evidence of each service.
//   <App>_Notifications_v<n>       opt-in: notifications on, as banners, for every bundle that posts them, but not
//            on the lock screen. Every key of this payload is enforced, so the user can change none of them.
//
// Next to them, for an MDM that sends declarations, <App>_Privacy-REVIEW_v<n>.app-settings.json: the app settings
// declaration (com.apple.configuration.app.settings, macOS 27 and later, supervised Macs only) with the privacy
// permission defaults, on the same evidence. The user sees one consent prompt and can decline it.
//
// The profiles are the same, byte for byte, for the same facts and capabilities: no time, and every PayloadUUID derived
// from the app, the part and the profile version. The `hash` covers what all parts grant, not their version or date,
// so the publish step can tell when an app's profiles changed, whether through the app or through Apple's schemas.
//
//   node tools/profile.ts <id> [--version <n>] [--date YYYY-MM-DD] [--out <dir>]
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { availableOn, type Capabilities, type Capability } from "./mdm-capabilities.ts";
import { checkMdmEntry, type MdmEntry } from "./mdm.ts";
import { checkRecipe, type Recipe } from "./recipe.ts";

const ROOT = resolve(import.meta.dirname, "..");
export const ORGANIZATION = "OpenAppRepo";
export const IDENTIFIER_PREFIX = "com.openapprepo.profile";

/** A value in a property list: what the profile is built from before it is written as XML. */
export type Plist = string | number | boolean | Plist[] | { [k: string]: Plist };

/** The three .mobileconfigs of an app, in the order a page shows them. */
export const PARTS = ["permissions", "privacy", "notifications"] as const;
export type Part = (typeof PARTS)[number];
/** The word in the file name of each part: an MDM shows it, so the privacy part says it needs a review. */
export const PART_NAME: Readonly<Record<Part, string>> = { permissions: "Permissions", privacy: "Privacy-REVIEW", notifications: "Notifications" };

export interface Grant {
  /** The capability in mdm-capabilities/capabilities.json. */
  capability: string;
  value: string;
  /** The fact that asked for it, for a person reading the change. */
  because: string;
  /** Which profile it is in; "declaration" for the app settings declaration. */
  part: Part | "declaration";
}

export interface ProfileFile {
  /** <App-Name>_<Part>_v<n>.mobileconfig */
  file: string;
  display_name: string;
  identifier: string;
  /** The .mobileconfig, an XML property list. */
  mobileconfig: string;
}

export interface Profile {
  /** The name of the Permissions profile, which an MDM shows: <App-Name>_Permissions_v<n>.mobileconfig. */
  file: string;
  display_name: string;
  identifier: string;
  /** SHA-256 of what all parts grant (payloads without version, date or UUIDs). Changes exactly when that does. */
  hash: string;
  grants: Grant[];
  /** The Permissions .mobileconfig; null when it grants nothing. */
  mobileconfig: string | null;
  /** The opt-in parts, null when they grant nothing. */
  privacy: ProfileFile | null;
  notifications: ProfileFile | null;
  /** The app settings declaration, or null when it grants nothing or Apple's schemas have none. */
  declaration: Record<string, unknown> | null;
  /** <App-Name>_Privacy-REVIEW_v<n>.app-settings.json */
  declaration_file: string;
}

/** Name parts an MDM and a file system both take: letters, digits and hyphens. */
export function fileName(name: string, version: number, part: Part = "permissions"): string {
  const safe = name.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "App";
  return `${safe}_${PART_NAME[part]}_v${version}.mobileconfig`;
}

/** A UUID derived from text (SHA-256, shaped as a version 5 style UUID), so a rebuild gives the same profile. */
export function uuidOf(text: string): string {
  const h = createHash("sha256").update(text).digest();
  h[6] = (h[6]! & 0x0f) | 0x50;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString("hex").toUpperCase();
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** An XML property list, keys of a dictionary in the order given. */
export function plistXml(v: Plist): string {
  const out: string[] = [];
  const write = (x: Plist, ind: string) => {
    if (typeof x === "string") out.push(`${ind}<string>${esc(x)}</string>`);
    else if (typeof x === "boolean") out.push(`${ind}<${x}/>`);
    else if (typeof x === "number") {
      if (!Number.isInteger(x)) throw new Error("plist: only whole numbers");
      out.push(`${ind}<integer>${x}</integer>`);
    } else if (Array.isArray(x)) {
      if (!x.length) out.push(`${ind}<array/>`);
      else {
        out.push(`${ind}<array>`);
        for (const y of x) write(y, ind + "\t");
        out.push(`${ind}</array>`);
      }
    } else {
      out.push(`${ind}<dict>`);
      for (const [k, y] of Object.entries(x)) {
        out.push(`${ind}\t<key>${esc(k)}</key>`);
        write(y, ind + "\t");
      }
      out.push(`${ind}</dict>`);
    }
  };
  write(v, "");
  return ['<?xml version="1.0" encoding="UTF-8"?>', '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">', '<plist version="1.0">', ...out, "</plist>", ""].join("\n");
}

/** Services a profile only turns on without asking when a person confirmed them in the facts' advice. */
const CONFIRMED_ONLY = new Set(["SystemPolicyAllFiles"]);

/**
 * Whether the facts show the app needs what a capability's `fact` names, and why; null when they do not.
 * `service` is the name of the service in the capability's key (Bluetooth for app-settings, BluetoothAlways for PPPC),
 * which is how a person names it in advice.
 */
function factHolds(fact: string, service: string, e: MdmEntry, r: Recipe): string | null {
  const [field, value] = fact.split(":") as [string, string | undefined];
  if (!value) return null;
  // A person confirmed it, for the app itself.
  const a = e.advice?.find((x) => x.target === "app" && (x.service === service || x.service === value));
  if (a) return `a person confirmed it: ${a.reason}`;
  if (CONFIRMED_ONLY.has(value)) return null;
  const d = e.detected_privacy?.find((x) => x.service === value);
  // A web engine lets a page ask to share the screen. Most apps that bundle one never let a page do that, so it is only
  // possible, except in a web browser (recipe category browsers): there pages do ask, and the browser passes it on.
  // A browser gets only what a standard user may turn on (AllowStandardUserToSetSystemService), never the screen itself.
  const engine = d?.level === "possible" && value === "ScreenCapture" && r.category === "browsers" ? d.evidence.find((x) => x.endsWith("(web engine)")) : undefined;
  if (engine && field === "detected_privacy") return `it is a web browser, whose pages ask to share the screen through its web engine (${engine})`;
  // A name only inside a bundled runtime, or an API that needs the permission only in some uses, is not enough to
  // grant anything.
  if (!d || d.level === "possible") return null;
  const code = `its code ${d.level === "requested" ? "requests" : "uses"} ${value}${d.evidence[0] ? ` (${d.evidence[0]})` : ""}`;
  if (field === "detected_privacy") return code;
  // A usage description in the Info.plist only says what the app might ask for: it grants nothing on its own. It is
  // still needed: without it macOS ends the app when it calls the API, so code alone grants nothing either.
  if (field === "declared_privacy") return e.declared_privacy?.includes(value) ? `${code}, and it declares a usage description for it` : null;
  return null;
}

/** The most a profile can give for a privacy capability: Allow, else letting the user decide; null when it can only deny. */
function grantable(c: Capability): string | null {
  if (c.values?.includes("Allow")) return "Allow";
  if (c.values?.includes("AllowStandardUserToSetSystemService")) return "AllowStandardUserToSetSystemService";
  if (c.values?.includes("Always")) return "Always";
  return null;
}

const SYSEXT_TYPES: Record<string, string> = { network: "NetworkExtension", endpoint_security: "EndpointSecurityExtension", driver: "DriverExtension" };

export interface BuildOptions {
  version: number;
  /** YYYY-MM-DD, shown in the name; not part of the hash. */
  date: string;
}

type Payload = { type: string; part: string; content: Record<string, Plist> };

/** The profiles of one app. `entry` must have passed checkMdmEntry against `r`. */
export function buildProfile(r: Recipe, e: MdmEntry, caps: Capabilities, o: BuildOptions): Profile {
  if (e.status !== "analysed" || !e.code) throw new Error(`${r.id}: no analysed MDM facts`);
  if (!Number.isInteger(o.version) || o.version < 1) throw new Error("version: a whole number from 1");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(o.date)) throw new Error("date: YYYY-MM-DD");
  const macos = caps.apple.version;
  const on = (id: string): Capability | null => {
    const c = caps.capabilities.find((x) => x.id === id);
    return c && availableOn(c, macos).available ? c : null;
  };
  const grants: Grant[] = [];
  const identifier = `${IDENTIFIER_PREFIX}.${r.id}`;
  const payloads: Record<Part, Payload[]> = { permissions: [], privacy: [], notifications: [] };

  // Privacy: "the user may set it" in Permissions, turned on in the privacy part, defaults in the declaration.
  const services: Record<"permissions" | "privacy", Record<string, Plist>> = { permissions: {}, privacy: {} };
  const defaults: Record<string, string> = {};
  for (const c of caps.capabilities) {
    if (!c.fact || !availableOn(c, macos).available) continue;
    const pppc = c.id.startsWith("pppc.");
    if (!pppc && !c.id.startsWith("app-settings.privacy.")) continue;
    const service = pppc ? c.key.split(".")[1]! : c.key.split(".").pop()!;
    if (service === "AppleEvents") continue;
    const why = factHolds(c.fact, service, e, r);
    const value = why && grantable(c);
    if (!why || !value) continue;
    if (pppc) {
      const part = value === "AllowStandardUserToSetSystemService" ? "permissions" : "privacy";
      services[part][service] = [{ Identifier: e.code.identifier, IdentifierType: "bundleID", CodeRequirement: e.code.designated_requirement, Authorization: value, StaticCode: false }];
      grants.push({ capability: c.id, value, because: why, part });
    } else {
      defaults[service] = value;
      grants.push({ capability: c.id, value, because: why, part: "declaration" });
    }
  }
  if (Object.keys(services.permissions).length) payloads.permissions.push({ type: "com.apple.TCC.configuration-profile-policy", part: "privacy", content: { Services: services.permissions } });
  if (Object.keys(services.privacy).length) payloads.privacy.push({ type: "com.apple.TCC.configuration-profile-policy", part: "privacy", content: { Services: services.privacy } });

  const sx = e.system_extensions ?? [];
  if (sx.length && on("system-extensions.allowed")) {
    const allowed: Record<string, Plist> = {};
    const types: Record<string, Plist> = {};
    for (const x of sx) {
      ((allowed[x.team_id] ??= []) as Plist[]).push(x.bundle_id);
      for (const t of x.types) if (SYSEXT_TYPES[t] && !(types[x.team_id] as string[] | undefined)?.includes(SYSEXT_TYPES[t]!)) ((types[x.team_id] ??= []) as Plist[]).push(SYSEXT_TYPES[t]!);
      grants.push({ capability: "system-extensions.allowed", value: `${x.team_id} ${x.bundle_id}`, because: `brings system extension ${x.bundle_id}`, part: "permissions" });
    }
    payloads.permissions.push({ type: "com.apple.system-extension-policy", part: "system-extensions", content: { AllowedSystemExtensions: allowed, ...(Object.keys(types).length && on("system-extensions.types") ? { AllowedSystemExtensionTypes: types } : {}) } });
  }

  const kx = e.kernel_extensions ?? [];
  if (kx.length && on("kernel-extensions.allowed")) {
    const allowed: Record<string, Plist> = {};
    for (const x of kx) {
      ((allowed[x.team_id] ??= []) as Plist[]).push(x.bundle_id);
      grants.push({ capability: "kernel-extensions.allowed", value: `${x.team_id} ${x.bundle_id}`, because: `brings kernel extension ${x.bundle_id}`, part: "permissions" });
    }
    payloads.permissions.push({ type: "com.apple.syspolicy.kernel-extension-policy", part: "kernel-extensions", content: { AllowedKernelExtensions: allowed } });
  }

  // Background items that something showed exist, one rule each, limited to the Team ID that signed it (or the app's,
  // when its signer could not be read). A managed item is turned on and cannot be turned off by the user.
  const items = (e.background_items ?? []).filter((b) => b.found_in !== "recipe");
  if (items.length && on("login-items.rules")) {
    const rules: Plist[] = [];
    const seen = new Set<string>();
    for (const b of items) {
      const type = b.kind === "login_item" && b.bundle_id ? "BundleIdentifier" : b.label ? "Label" : "BundleIdentifier";
      const value = type === "Label" ? b.label! : (b.bundle_id ?? b.label)!;
      const team = b.team_id ?? e.code.team_id;
      const key = `${type} ${value} ${team}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rules.push({ RuleType: type, RuleValue: value, TeamIdentifier: team, Comment: `${r.name}: ${b.kind.replace("_", " ")}` });
      grants.push({ capability: "login-items.rules", value: `${type} ${value} (${team})`, because: `has ${b.kind.replace("_", " ")} ${value}`, part: "permissions" });
    }
    payloads.permissions.push({ type: "com.apple.servicemanagement", part: "login-items", content: { Rules: rules } });
  }

  // Notifications per bundle that posts them; facts read before notification_senders existed name only the app.
  const senders = e.notification_senders ?? (e.notifications ? [e.code.identifier] : []);
  if (senders.length && on("notifications.settings")) {
    payloads.notifications.push({
      type: "com.apple.notificationsettings",
      part: "notifications",
      content: { NotificationSettings: senders.map((b) => ({ BundleIdentifier: b, NotificationsEnabled: true, ShowInNotificationCenter: true, ShowInLockScreen: false, AlertType: 1, BadgesEnabled: true, SoundsEnabled: true })) },
    });
    for (const b of senders) grants.push({ capability: "notifications.settings", value: b, because: `${b} can post notifications`, part: "notifications" });
  }

  const declaration_file = fileName(r.name, o.version, "privacy").replace(/\.mobileconfig$/, ".app-settings.json");
  const declaration = Object.keys(defaults).length
    ? {
        Type: "com.apple.configuration.app.settings",
        Identifier: `${IDENTIFIER_PREFIX}.privacy.${r.id}.app-settings`,
        ServerToken: "",
        Payload: { Privacy: { PermissionDefaults: { [`${e.code.identifier} {${e.code.designated_requirement}}`]: { OrganizationJustification: `Your organization allows ${r.name} to use these permissions.`, ...defaults } } } },
      }
    : null;

  // The hash covers what is granted, in the shape it is written, but no version, date or UUID.
  const hash = createHash("sha256").update(JSON.stringify({ app: r.id, payloads, declaration })).digest("hex");
  if (declaration) declaration.ServerToken = hash.slice(0, 32);

  const made = `from its facts read at version ${e.analysed?.version ?? "unknown"}, for Apple's MDM schemas of ${macos}. Made by the OpenAppRepo catalog: https://github.com/openapprepo/oar-catalog`;
  const evidence = grants.filter((g) => g.part === "privacy").map((g) => `${g.capability.replace(/^pppc\./, "")}: ${g.because}.`).join(" ");
  const DESCRIPTION: Record<Part, string> = {
    permissions: `Lets ${r.name} (${e.code.identifier}, Team ID ${e.code.team_id}) run what it brings: system extensions, kernel extensions and background items, and lets a standard user turn on what only the user may. Grants no access to data. ${made}`,
    privacy: `REVIEW BEFORE YOU DEPLOY. Turns on privacy services for ${r.name} (${e.code.identifier}, Team ID ${e.code.team_id}) without asking the user. These come from what an analysis found in the app, not from what your organization needs, and can be more than is wanted or necessary: remove what you do not want. ${evidence} ${made}`,
    notifications: `Turns on notifications of ${r.name} (${e.code.identifier}), as banners and not on the lock screen. The user cannot change these settings while the profile is installed. ${made}`,
  };
  const TOP: Record<Part, string> = { permissions: identifier, privacy: `${IDENTIFIER_PREFIX}.privacy.${r.id}`, notifications: `${IDENTIFIER_PREFIX}.notifications.${r.id}` };
  const write = (part: Part): ProfileFile | null => {
    if (!payloads[part].length) return null;
    const id = TOP[part];
    const display_name = `${r.name} – ${PART_NAME[part].replace("-", " ")} v${o.version} (schema ${macos}, ${o.date})`;
    const mobileconfig = plistXml({
      PayloadDisplayName: display_name,
      PayloadDescription: DESCRIPTION[part],
      PayloadIdentifier: id,
      PayloadOrganization: ORGANIZATION,
      PayloadScope: "System",
      PayloadType: "Configuration",
      PayloadUUID: uuidOf(`${id} ${o.version}`),
      PayloadVersion: 1,
      PayloadContent: payloads[part].map((p) => ({
        PayloadDisplayName: `${r.name}: ${p.part}`,
        PayloadIdentifier: `${id}.${p.part}`,
        PayloadType: p.type,
        PayloadUUID: uuidOf(`${id}.${p.part} ${o.version}`),
        PayloadVersion: 1,
        ...p.content,
      })),
    });
    return { file: fileName(r.name, o.version, part), display_name, identifier: id, mobileconfig };
  };
  const permissions = write("permissions");
  const display_name = `${r.name} – Permissions v${o.version} (schema ${macos}, ${o.date})`;
  return { file: fileName(r.name, o.version), display_name, identifier, hash, grants, mobileconfig: permissions?.mobileconfig ?? null, privacy: write("privacy"), notifications: write("notifications"), declaration, declaration_file };
}

// ---------------------------------------------------------------------------------------------------------------

function arg(a: string[], name: string): string {
  const i = a.indexOf(name);
  return i >= 0 && a[i + 1] !== undefined ? a[i + 1] : "";
}

function main(): void {
  const a = process.argv.slice(2);
  const id = a[0];
  if (!id || id.startsWith("-")) {
    console.error("usage: node tools/profile.ts <id> [--version <n>] [--date YYYY-MM-DD] [--out <dir>]");
    process.exitCode = 2;
    return;
  }
  const r = checkRecipe(`${id}.yaml`, parse(readFileSync(join(ROOT, "recipes", `${id}.yaml`), "utf8")));
  const file = join(ROOT, "mdm", `${id}.json`);
  if (!existsSync(file)) throw new Error(`${id}: no MDM facts (mdm/${id}.json)`);
  const e = checkMdmEntry(JSON.parse(readFileSync(file, "utf8")), r);
  const caps = JSON.parse(readFileSync(join(ROOT, "mdm-capabilities/capabilities.json"), "utf8")) as Capabilities;
  const p = buildProfile(r, e, caps, { version: Number(arg(a, "--version") || 1), date: arg(a, "--date") || new Date().toISOString().slice(0, 10) });
  const out = arg(a, "--out");
  if (out) {
    mkdirSync(out, { recursive: true });
    if (p.mobileconfig) writeFileSync(join(out, p.file), p.mobileconfig);
    for (const f of [p.privacy, p.notifications]) if (f) writeFileSync(join(out, f.file), f.mobileconfig);
    if (p.declaration) writeFileSync(join(out, p.declaration_file), JSON.stringify(p.declaration, null, 2) + "\n");
  }
  console.log(JSON.stringify({ file: p.file, display_name: p.display_name, hash: p.hash, grants: p.grants }, null, 2));
  if (!out && p.mobileconfig) console.log(p.mobileconfig);
}

if (import.meta.main) main();
