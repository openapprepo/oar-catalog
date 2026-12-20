// A configuration profile per app, from the two halves: what the app may need (mdm/<id>.json, its checked MDM facts)
// and what a profile can manage on the newest macOS (mdm-capabilities/capabilities.json, read from Apple's schemas).
// Only the newest macOS is supported, so every profile is made for the release Apple's schemas are at.
//
// What goes in, per capability whose fact the app has and that exists on that release (also when deprecated: a
// deprecated key still works, and keeps working on a Mac that is not supervised):
//
//   privacy (com.apple.TCC.configuration-profile-policy)  every service the app declares, or its code requests or
//            uses, with the most a profile can give: Allow, or AllowStandardUserToSetSystemService where Apple only
//            allows that (Screen Recording, Input Monitoring). A service its code only possibly uses is left out, and
//            so is one a profile can only deny (Camera, Microphone), and AppleEvents, which needs the receiving app.
//   app settings declaration (com.apple.configuration.app.settings, macOS 27 and later, supervised Macs only)
//            the privacy permission defaults (Camera, Microphone, Location ...). A declaration is not part of a
//            .mobileconfig, so it is written next to it as JSON for an MDM that sends declarations.
//   system extensions, kernel extensions          allowed by Team ID and bundle ID, with their types.
//   managed login items (com.apple.servicemanagement)  a TeamIdentifier rule per Team ID that signed a background
//            item, and a Label rule for an item whose signer could not be read. Labels only the recipe names are left
//            out: nothing showed they exist.
//   notifications                                 turned on, as banners, for every bundle that posts them.
//
// The profile is the same, byte for byte, for the same facts and capabilities: no time, and every PayloadUUID derived
// from the app and the profile version. Its `hash` covers what it grants, not its version or date, so the publish
// step can tell when an app's profile changed, whether through the app or through Apple's schemas.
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

export interface Grant {
  /** The capability in mdm-capabilities/capabilities.json. */
  capability: string;
  value: string;
  /** The fact that asked for it, for a person reading the change. */
  because: string;
}

export interface Profile {
  /** The file name, which an MDM shows: <App-Name>_Permissions_v<n>.mobileconfig. */
  file: string;
  display_name: string;
  identifier: string;
  /** SHA-256 of what the profile grants (payloads without version, date or UUIDs). Changes exactly when that does. */
  hash: string;
  grants: Grant[];
  /** The .mobileconfig, an XML property list. Empty payloads are left out; null when nothing is granted. */
  mobileconfig: string | null;
  /** The app settings declaration, or null when it grants nothing or Apple's schemas have none. */
  declaration: Record<string, unknown> | null;
}

/** Name parts an MDM and a file system both take: letters, digits and hyphens. */
export function fileName(name: string, version: number): string {
  const safe = name.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "App";
  return `${safe}_Permissions_v${version}.mobileconfig`;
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

/** Whether the facts hold what a capability's `fact` names, and why. */
function factHolds(fact: string, e: MdmEntry): string | null {
  const [field, value] = fact.split(":") as [string, string | undefined];
  if (field === "declared_privacy" && value) return e.declared_privacy?.includes(value) ? `declares ${value}` : null;
  if (field === "detected_privacy" && value) {
    const d = e.detected_privacy?.find((x) => x.service === value);
    // A name only inside a bundled runtime, or an API that needs the permission only in some uses, is not enough to
    // grant anything.
    return d && d.level !== "possible" ? `its code ${d.level === "requested" ? "requests" : "uses"} ${value}` : null;
  }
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

/** The profile of one app. `entry` must have passed checkMdmEntry against `r`. */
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

  // Privacy, as profile and as declaration.
  const services: Plist = {};
  const defaults: Record<string, string> = {};
  for (const c of caps.capabilities) {
    if (!c.fact || !availableOn(c, macos).available) continue;
    const why = factHolds(c.fact, e);
    const value = why && grantable(c);
    if (!why || !value) continue;
    if (c.id.startsWith("pppc.")) {
      const service = c.key.split(".")[1]!;
      if (service === "AppleEvents") continue;
      (services as Record<string, Plist>)[service] = [{ Identifier: e.code.identifier, IdentifierType: "bundleID", CodeRequirement: e.code.designated_requirement, Authorization: value, StaticCode: false }];
      grants.push({ capability: c.id, value, because: why });
    } else if (c.id.startsWith("app-settings.privacy.")) {
      defaults[c.key.split(".").pop()!] = value;
      grants.push({ capability: c.id, value, because: why });
    }
  }

  const payloads: { type: string; part: string; content: Record<string, Plist> }[] = [];
  if (Object.keys(services).length) payloads.push({ type: "com.apple.TCC.configuration-profile-policy", part: "privacy", content: { Services: services } });

  const sx = e.system_extensions ?? [];
  if (sx.length && on("system-extensions.allowed")) {
    const allowed: Record<string, Plist> = {};
    const types: Record<string, Plist> = {};
    for (const x of sx) {
      ((allowed[x.team_id] ??= []) as Plist[]).push(x.bundle_id);
      for (const t of x.types) if (SYSEXT_TYPES[t] && !(types[x.team_id] as string[] | undefined)?.includes(SYSEXT_TYPES[t]!)) ((types[x.team_id] ??= []) as Plist[]).push(SYSEXT_TYPES[t]!);
      grants.push({ capability: "system-extensions.allowed", value: `${x.team_id} ${x.bundle_id}`, because: `brings system extension ${x.bundle_id}` });
    }
    payloads.push({ type: "com.apple.system-extension-policy", part: "system-extensions", content: { AllowedSystemExtensions: allowed, ...(Object.keys(types).length && on("system-extensions.types") ? { AllowedSystemExtensionTypes: types } : {}) } });
  }

  const kx = e.kernel_extensions ?? [];
  if (kx.length && on("kernel-extensions.allowed")) {
    const allowed: Record<string, Plist> = {};
    for (const x of kx) {
      ((allowed[x.team_id] ??= []) as Plist[]).push(x.bundle_id);
      grants.push({ capability: "kernel-extensions.allowed", value: `${x.team_id} ${x.bundle_id}`, because: `brings kernel extension ${x.bundle_id}` });
    }
    payloads.push({ type: "com.apple.syspolicy.kernel-extension-policy", part: "kernel-extensions", content: { AllowedKernelExtensions: allowed } });
  }

  // Background items that something showed exist; one rule per Team ID covers every item that team signs.
  const items = (e.background_items ?? []).filter((b) => b.found_in !== "recipe");
  if (items.length && on("login-items.rules")) {
    const rules: Plist[] = [];
    const teams = [...new Set(items.map((b) => b.team_id).filter((t): t is string => !!t))].sort();
    for (const t of teams) {
      rules.push({ RuleType: "TeamIdentifier", RuleValue: t, Comment: `${r.name}: background items signed by ${t}` });
      grants.push({ capability: "login-items.rules", value: `TeamIdentifier ${t}`, because: "has background items signed by this team" });
    }
    for (const b of items.filter((x) => !x.team_id)) {
      const label = b.label ?? b.bundle_id!;
      if (rules.some((x) => (x as Record<string, Plist>).RuleValue === label)) continue;
      const type = b.label ? "Label" : "BundleIdentifier";
      rules.push({ RuleType: type, RuleValue: label, TeamIdentifier: e.code.team_id, Comment: `${r.name}: ${b.kind}` });
      grants.push({ capability: "login-items.rules", value: `${type} ${label}`, because: `has ${b.kind} ${label}` });
    }
    payloads.push({ type: "com.apple.servicemanagement", part: "login-items", content: { Rules: rules } });
  }

  // Notifications per bundle that posts them; facts read before notification_senders existed name only the app.
  const senders = e.notification_senders ?? (e.notifications ? [e.code.identifier] : []);
  if (senders.length && on("notifications.settings")) {
    payloads.push({
      type: "com.apple.notificationsettings",
      part: "notifications",
      content: { NotificationSettings: senders.map((b) => ({ BundleIdentifier: b, NotificationsEnabled: true, ShowInNotificationCenter: true, ShowInLockScreen: true, AlertType: 1, BadgesEnabled: true, SoundsEnabled: true })) },
    });
    for (const b of senders) grants.push({ capability: "notifications.settings", value: b, because: `${b} can post notifications` });
  }

  const declaration = Object.keys(defaults).length
    ? {
        Type: "com.apple.configuration.app.settings",
        Identifier: `${identifier}.app-settings`,
        ServerToken: "",
        Payload: { Privacy: { PermissionDefaults: { [`${e.code.identifier} {${e.code.designated_requirement}}`]: { OrganizationJustification: `Your organization allows ${r.name} to use these permissions.`, ...defaults } } } },
      }
    : null;

  // The hash covers what is granted, in the shape it is written, but no version, date or UUID.
  const hash = createHash("sha256").update(JSON.stringify({ app: r.id, payloads, declaration })).digest("hex");
  if (declaration) declaration.ServerToken = hash.slice(0, 32);

  const display_name = `${r.name} – Permissions v${o.version} (schema ${macos}, ${o.date})`;
  const file = fileName(r.name, o.version);
  const mobileconfig = payloads.length
    ? plistXml({
        PayloadDisplayName: display_name,
        PayloadDescription: `What ${r.name} (${e.code.identifier}, Team ID ${e.code.team_id}) may need, from its facts read at version ${e.analysed?.version ?? "unknown"}, for Apple's MDM schemas of ${macos}. Made by the OpenAppRepo catalog: https://github.com/openapprepo/oar-catalog`,
        PayloadIdentifier: identifier,
        PayloadOrganization: ORGANIZATION,
        PayloadScope: "System",
        PayloadType: "Configuration",
        PayloadUUID: uuidOf(`${identifier} ${o.version}`),
        PayloadVersion: 1,
        PayloadContent: payloads.map((p) => ({
          PayloadDisplayName: `${r.name}: ${p.part}`,
          PayloadIdentifier: `${identifier}.${p.part}`,
          PayloadType: p.type,
          PayloadUUID: uuidOf(`${identifier}.${p.part} ${o.version}`),
          PayloadVersion: 1,
          ...p.content,
        })),
      })
    : null;
  return { file, display_name, identifier, hash, grants, mobileconfig, declaration };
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
    if (p.declaration) writeFileSync(join(out, p.file.replace(/\.mobileconfig$/, ".app-settings.json")), JSON.stringify(p.declaration, null, 2) + "\n");
  }
  console.log(JSON.stringify({ file: p.file, display_name: p.display_name, hash: p.hash, grants: p.grants }, null, 2));
  if (!out && p.mobileconfig) console.log(p.mobileconfig);
}

if (import.meta.main) main();
