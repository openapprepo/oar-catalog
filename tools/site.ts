// The catalog site on https://cdn.openapprepo.com/: a page that lists and searches every app, and one page per app with
// its version, how it installs, updates and is removed, and its MDM facts. For people only: not signed, and no reader
// acts on it (the signed recipes.json, mdm.json, versions.json and status.json are what count).
//
//   node tools/site.ts [--dist dist] [--root .] [--checked <mdm-checked.json>]
//
// Reads what the build and the version check made in dist/ (recipes.json and mdm.json always; versions.json and
// status.json when they are there, as on a pull request they may not be), the history and profiles this run made in
// dist/site/history/ and dist/site/profiles/ (when it made them), the check state of the MDM check (--checked, when the
// run could fetch it; a missing file says nothing) and deprecated/*.yaml, and writes
// dist/site/index.html, dist/site/apps/<id>/index.html and the static files of site/ next to them. Every page works
// without JavaScript; catalog.js only adds search and filters to the list, app.js only adds copy buttons. Every piece
// of text from the data goes through esc(), every link from the data is checked to be https.
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadDeprecations, type Deprecation } from "./deprecated.ts";
import type { Fact, History } from "./history.ts";
import { readState, type Checked } from "./mdm-refresh.ts";
import { parseApp, type AppProfiles, type ProfileVersion } from "./profiles.ts";
import { onlyPackage, UPDATE_MANAGER, type Recipe } from "./recipe.ts";

const ROOT = resolve(import.meta.dirname, "..");
const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** The static files of site/ that the catalog pages use. */
export const CATALOG_FILES = ["site.css", "catalog.js", "app.js"];
const REPO = "https://github.com/openapprepo/oar-catalog";

export const CATEGORY_LABELS: Readonly<Record<string, string>> = {
  browsers: "Browsers", communication: "Communication", development: "Development", design: "Design",
  productivity: "Productivity", security: "Security", utilities: "Utilities", media: "Media", other: "Other",
};
const PRIVACY_LABELS: Readonly<Record<string, string>> = {
  AddressBook: "Contacts", AppleEvents: "Automation (Apple Events)", Bluetooth: "Bluetooth", Calendar: "Calendars",
  Camera: "Camera", LocalNetwork: "Local network", Location: "Location", Microphone: "Microphone", Photos: "Photos",
  Reminders: "Reminders", SpeechRecognition: "Speech recognition", SystemPolicyDesktopFolder: "Desktop folder",
  SystemPolicyDocumentsFolder: "Documents folder", SystemPolicyDownloadsFolder: "Downloads folder",
  SystemPolicyNetworkVolumes: "Network volumes", SystemPolicyRemovableVolumes: "Removable volumes",
  Accessibility: "Accessibility", ListenEvent: "Input Monitoring", PostEvent: "Post events to other apps",
  ScreenCapture: "Screen Recording", SystemPolicyAllFiles: "Full Disk Access", SystemPolicyAppBundles: "App Management",
};
/** What each level of privacy read from the code says (tools/mdm.ts CODE_SIGNALS). */
const LEVEL_TEXT: Readonly<Record<string, string>> = {
  requested: "asks for it: its code checks for this permission or opens its pane in Privacy & Security",
  used: "uses it: its code calls an API that macOS only allows with this permission",
  possible: "possible: only in a bundled web engine or runtime, or an API that needs it only for some uses",
};
/** How each kind of background item reads (tools/mdm.ts BACKGROUND_KINDS). */
const BG_KIND: Readonly<Record<string, string>> = {
  agent: "agent", daemon: "daemon", login_item: "login item", unknown: "launchd job",
};
/** Where a background item was found (tools/mdm.ts FOUND_IN). */
const FOUND_TEXT: Readonly<Record<string, string>> = {
  app: "in the app", package: "in the installer package", template: "written by the app when it runs",
  install: "on a Mac after installing", recipe: "only in the uninstall recipe",
};
const VERSION_FROM: Readonly<Record<string, string>> = {
  github: "the vendor's GitHub releases", sparkle: "the vendor's Sparkle feed", json: "the vendor's JSON feed",
  electron: "the vendor's Electron update file", redirect: "the vendor's download link", extract: "the app in the download, by the catalog's own check",
  page: "the vendor's download page",
};
const DEPRECATED_REASON: Readonly<Record<string, string>> = {
  "no-update": "No new version for a long time.",
  "install-failing": "No version that installs on the current macOS.",
  maintainer: "Taken out by a maintainer.",
};

export interface VersionInfo { version: string; download?: string; last_modified?: string; app_signed_at?: string; first_seen?: string; last_seen?: string }

/**
 * When a version came out, as near as the catalog knows: when the developer signed the app (Apple's timestamp in its
 * signature), else the Last-Modified of the file on the vendor's server. Undefined when neither is known.
 */
export function released(v: { app_signed_at?: string; last_modified?: string } | undefined): { at: string; from: "signature" | "server" } | undefined {
  if (v?.app_signed_at && day(v.app_signed_at)) return { at: v.app_signed_at, from: "signature" };
  if (v?.last_modified && day(v.last_modified)) return { at: v.last_modified, from: "server" };
  return undefined;
}
const RELEASED_FROM = { signature: "signed by the developer", server: "date of the file on the vendor's server" } as const;
export interface StatusInfo { install_failing_since?: string; deprecated?: { since: string; reason: string; removed_after: string; successor?: string } }
export interface MdmInfo {
  status: string;
  reason?: string;
  analysed?: { version: string | null; at: string; method: string; source_sha256?: string | null; detector?: number; platform?: string; privacy_reread?: { at: string; detector: number; platform: string } };
  code?: { identifier: string; team_id: string; designated_requirement: string; requirement_from?: string };
  helpers?: { path: string; identifier_type: string; identifier: string; team_id?: string }[];
  declared_privacy?: string[];
  detected_privacy?: { service: string; level: string; evidence: string[] }[];
  system_extensions?: { bundle_id: string; team_id: string; types: string[] }[];
  kernel_extensions?: { bundle_id: string; team_id: string }[];
  background_items?: { kind: string; label?: string; bundle_id?: string; program?: string; team_id?: string; found_in: string }[];
  notifications?: boolean;
  advice?: { service: string; target: string; reason: string }[];
}
export interface SiteData {
  recipes: Recipe[];
  mdm: Map<string, MdmInfo>;
  versions: Map<string, VersionInfo>;
  status: Map<string, StatusInfo>;
  deprecations: Map<string, Deprecation>;
  /** The history of each app (tools/history.ts), when this run made it. */
  history?: Map<string, History>;
  /** The configuration profiles of each app (tools/profiles.ts), when this run made them. */
  profiles?: Map<string, AppProfiles>;
  /** What the MDM check (tools/mdm-refresh.ts) last checked per app, from its check state, when this run could read it; an app not in it was not checked since. */
  checked?: Map<string, Checked>;
  /** When these pages were made. */
  at: string;
}

/** Text for HTML, in an element or in a quoted attribute. */
export const esc = (v: unknown): string => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
/** An https link from the data, or undefined: no other scheme ever becomes a link. */
export function httpsLink(v: unknown): string | undefined {
  if (typeof v !== "string" || v.length > 2000) return undefined;
  try {
    const u = new URL(v);
    return u.protocol === "https:" && !u.username && !u.password ? u.href : undefined;
  } catch {
    return undefined;
  }
}
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "17 Dec 2026", or with the time "17 Dec 2026, 10:31 UTC". Pages are static, so always UTC. */
export function day(iso: string | undefined, time = false): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}${time ? `, ${p(d.getUTCHours())}:${p(d.getUTCMinutes())} UTC` : ""}`;
}
const timeEl = (iso: string | undefined, withTime = false): string => (iso && day(iso) ? `<time datetime="${esc(iso)}">${esc(day(iso, withTime))}</time>` : "");

function page(title: string, description: string, base: string, body: string, scripts: string[], at: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'">
<meta name="referrer" content="no-referrer">
<meta name="description" content="${esc(description)}">
<title>${esc(title)}</title>
<link rel="stylesheet" href="${base}site.css">
${scripts.map((s) => `<script src="${base}${s}" defer></script>`).join("\n")}
</head>
<body>
<header class="top">
  <a class="brand" href="${base}">OAR Catalog</a>
  <nav>
    <a href="${base}">Apps</a>
    <a href="${base}changes.html">Changes</a>
    <a href="${REPO}/blob/main/docs/reference.md">Docs</a>
    <a href="${REPO}">Repository</a>
    <a href="${REPO}/releases/latest">Signed files</a>
  </nav>
</header>
${body}
<footer>This site is for people and is not signed: software should use the signed <code>recipes.json</code>, <code>mdm.json</code>, <code>versions.json</code> and <code>status.json</code>. Pages made ${timeEl(at, true)}.</footer>
</body>
</html>
`;
}

/** An app whose main job is to install and update other software. */
const isUpdateManager = (r: Recipe): boolean => r.info?.role === UPDATE_MANAGER;

/** The facts an app has that the list can filter on. */
export function flags(r: Recipe, m: MdmInfo | undefined, s: StatusInfo | undefined): string[] {
  const f: string[] = [];
  if (m?.system_extensions?.length) f.push("sysext");
  if (m?.kernel_extensions?.length) f.push("kext");
  if (m?.background_items?.some((b) => b.found_in !== "recipe")) f.push("bg");
  if (r.install.format === "pkg") f.push("pkg");
  if (isUpdateManager(r)) f.push("manager");
  if (s?.deprecated) f.push("deprecated");
  return f;
}

/** Everything the search box matches against, lower case: name, vendor, id, aliases, bundle IDs and Team IDs. */
export function haystack(r: Recipe, m: MdmInfo | undefined): string {
  const words = [r.name, r.vendor, r.id, r.bundle_id, r.team_id, ...(r.aliases ?? []), r.sources?.homebrew, r.sources?.installomator,
    ...(m?.helpers ?? []).map((h) => h.identifier), ...(m?.helpers ?? []).map((h) => h.team_id),
    ...(m?.system_extensions ?? []).map((x) => x.bundle_id), ...(m?.background_items ?? []).map((b) => b.label)];
  return [...new Set(words.filter((w): w is string => typeof w === "string" && w.length > 0).map((w) => w.toLowerCase()))].join(" ");
}

export function homePage(d: SiteData): string {
  const counts = new Map<string, number>();
  for (const r of d.recipes) counts.set(r.category, (counts.get(r.category) ?? 0) + 1);
  const rows = [...d.recipes].sort((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" })).map((r) => {
    const m = d.mdm.get(r.id);
    const s = d.status.get(r.id);
    const v = d.versions.get(r.id);
    const f = flags(r, m, s);
    const rel = released(v);
    const badges = [
      f.includes("manager") ? `<span class="badge">Update manager</span>` : "",
      f.includes("sysext") ? `<span class="badge">System extension</span>` : "",
      f.includes("kext") ? `<span class="badge">Kernel extension</span>` : "",
      f.includes("pkg") ? `<span class="badge">pkg</span>` : "",
      s?.deprecated ? `<span class="badge warn">Deprecated</span>` : "",
      s?.install_failing_since && !s.deprecated ? `<span class="badge warn">Install failing</span>` : "",
    ].join("");
    return `<li class="app" data-c="${esc(r.category)}" data-f="${esc(f.join(" "))}" data-t="${esc(released(v)?.at ?? v?.first_seen ?? "")}" data-s="${esc(haystack(r, m))}">
<img class="icon" src="icons/${esc(r.id)}-128.avif" alt="" width="40" height="40" loading="lazy">
<div class="body"><div class="title"><a class="name" href="apps/${esc(r.id)}/">${esc(r.name)}</a><span class="vendor">${esc(r.vendor)}</span>${badges}</div><div class="desc">${esc(r.description)}</div></div>
<div class="ver">${v ? `<span class="mono">${esc(v.version)}</span>${rel ? `<span title="Released: ${esc(RELEASED_FROM[rel.from])}">${timeEl(rel.at)}</span>` : timeEl(v.first_seen)}` : ""}</div>
</li>`;
  }).join("\n");
  const cats = Object.keys(CATEGORY_LABELS).filter((c) => counts.has(c))
    .map((c) => `<button type="button" class="chip" data-cat="${esc(c)}" aria-pressed="false">${esc(CATEGORY_LABELS[c])} <span class="n">${counts.get(c)}</span></button>`).join("\n");
  const flagButtons = [["sysext", "System extension"], ["kext", "Kernel extension"], ["bg", "Runs in the background"], ["pkg", "Installs a pkg"], ["manager", "Update manager"], ["deprecated", "Deprecated"]]
    .map(([f, label]) => `<button type="button" class="chip flag" data-flag="${f}" aria-pressed="false">${label}</button>`).join("\n");
  const body = `<main>
<p class="lead">An open catalog of macOS apps: how to find, check, install, update and remove them, and what an MDM needs to allow them. ${d.recipes.length} apps.</p>
<form class="controls" role="search" action="./" hidden>
  <label for="q">Search by name, vendor, bundle ID or Team ID</label>
  <input id="q" name="q" type="search" autocomplete="off" spellcheck="false" placeholder="e.g. zoom, Microsoft, com.adobe, UBF8T346G9">
  <div class="chips" role="group" aria-label="Category">
${cats}
  </div>
  <div class="chips" role="group" aria-label="MDM">
${flagButtons}
  </div>
  <div class="listhead"><p id="count" aria-live="polite">${d.recipes.length} apps</p>
  <label class="sort">Sort <select id="sort"><option value="name">A to Z</option><option value="new">Newest version first</option></select></label></div>
</form>
<ol id="apps" class="apps">
${rows}
</ol>
<p id="none" class="note" hidden>No app matches. Missing an app? <a href="${REPO}/issues/new/choose">Ask for it</a>.</p>
<p class="note">Versions and dates are what the catalog's own check last read, at most an hour after the vendor published them. See <a href="changes.html">the latest changes</a>.</p>
</main>`;
  return page("OAR Catalog", "An open catalog of macOS apps: versions, install and uninstall data and MDM facts.", "", body, ["catalog.js"], d.at);
}

const dl = (rows: [string, string][]): string => `<dl class="facts">${rows.filter(([, v]) => v).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join("")}</dl>`;
const code = (v: unknown) => `<code>${esc(v)}</code>`;
const copyable = (label: string, v: string, extra = "") => `<div class="id"><div><div class="k">${esc(label)}</div><code>${esc(v)}</code></div><div class="actions">${extra}<button type="button" class="copy" data-copy="${esc(v)}" hidden>Copy</button></div></div>`;
const list = (items: string[]) => (items.length ? `<ul class="paths">${items.map((p) => `<li><code>${esc(p)}</code></li>`).join("")}</ul>` : "");

/** What a grant of a profile (tools/profiles.ts grants: "<capability> <value>") says to a person, and which part it is in. */
type RowPart = "permissions" | "privacy" | "declaration" | "notifications";
interface GrantText { part: RowPart; kind: "service" | "background" | "sysext" | "kext" | "sender" | "other"; label: string; service?: string }
export function readGrant(g: string): GrantText {
  const cut = g.indexOf(" ");
  const cap = cut < 0 ? g : g.slice(0, cut);
  const value = cut < 0 ? "" : g.slice(cut + 1);
  // "<team> <bundle id>" and "<rule type> <identifier> (<team>)": the identifier is what a person looks for.
  const second = value.split(" ")[1] ?? value;
  const service = cap.split(".").pop() ?? cap;
  const label = PRIVACY_LABELS[service] ?? PRIVACY_LABELS[service.replace(/Always$/, "")] ?? service;
  if (cap.startsWith("pppc.")) return { part: value === "AllowStandardUserToSetSystemService" ? "permissions" : "privacy", kind: "service", label, service };
  if (cap.startsWith("app-settings.")) return { part: "declaration", kind: "service", label, service };
  if (cap.startsWith("login-items.")) return { part: "permissions", kind: "background", label: second };
  if (cap.startsWith("system-extensions.")) return { part: "permissions", kind: "sysext", label: second };
  if (cap.startsWith("kernel-extensions.")) return { part: "permissions", kind: "kext", label: second };
  if (cap.startsWith("notifications.")) return { part: "notifications", kind: "sender", label: value };
  return { part: "permissions", kind: "other", label: g };
}

const words = (l: string[]) => (l.length < 2 ? l.join("") : `${l.slice(0, -1).join(", ")} and ${l.at(-1)}`);
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
const profileHref = (id: string, f: string) => `../../profiles/${esc(id)}/${esc(f)}`;

/** Download links of an older version, in one line: its parts, or the one .mobileconfig from before the parts were split. */
function profileLinks(id: string, v: ProfileVersion): string {
  const split = v.privacy_file !== undefined;
  return ([[v.file, split ? "Permissions" : ".mobileconfig"], [v.privacy_file, "Privacy"], [v.declaration, split ? "Privacy declaration" : ".app-settings.json"], [v.notifications_file, "Notifications"]] as const)
    .flatMap(([f, label]) => (f ? [`<a href="${profileHref(id, f)}" download="${esc(f)}">${label}</a>`] : [])).join(" ");
}

/** One file to download: what it does in a sentence, what is in it when opened, and the button. */
function profileRow(id: string, file: string, name: string, does: string, inside: string[], review = false): string {
  const type = file.endsWith(".json") ? ".app-settings.json" : ".mobileconfig";
  return `<li class="part"><div class="what"><h4>${name}${review ? ` <span class="badge warn">Review first</span>` : ""}</h4><p>${does}</p>${inside.length ? `<details><summary>What is in it (${inside.length})</summary><ul>${inside.join("")}</ul></details>` : ""}</div>
<a class="get" href="${profileHref(id, file)}" download="${esc(file)}" aria-label="Download ${name} (${type})"><strong>Download</strong><span>${type}</span></a></li>`;
}

/** The place of a file this app has none of, so every app shows the same four and nobody looks for one that was never made. */
const emptyRow = (name: string, why: string) => `<li class="part none"><div class="what"><h3>${name}</h3><p>${why}</p></div><span class="get">No file</span></li>`;

/** The files of the current version: always the same four rows, in the same order, also for a file it does not have. */
function profileRows(r: Recipe, v: Pick<ProfileVersion, "file" | "privacy_file" | "notifications_file" | "declaration" | "grants">, m: MdmInfo | undefined): string {
  const grants = v.grants.map(readGrant);
  const of = (part: RowPart) => grants.filter((g) => g.part === part);
  const li = (what: string, note = "") => `<li>${what}${note ? ` <span class="note">${note}</span>` : ""}</li>`;
  /** Why a service is in it, from the facts: how strong the finding is, and where. */
  const because = (g: GrantText) => {
    const f = m?.detected_privacy?.find((x) => x.service === g.service || x.service === g.service?.replace(/Always$/, ""));
    const said = m?.advice?.find((x) => x.target === "app" && x.service === g.service);
    if (said) return li(`<strong>${esc(g.label)}</strong>`, `confirmed by a person: ${esc(said.reason)}`);
    return li(`<strong>${esc(g.label)}</strong>`, f ? `${esc(LEVEL_SHORT[f.level] ?? f.level)}${f.evidence[0] ? `: <code>${esc(f.evidence[0])}</code>` : ""}` : "");
  };
  const KIND: Readonly<Record<string, string>> = { background: "background item", sysext: "system extension", kext: "kernel extension" };
  const line = (g: GrantText) => g.kind === "service" ? because(g) : li(`<code>${esc(g.label)}</code>`, KIND[g.kind] ?? "");
  const perm = of("permissions");
  const runs = Object.entries(KIND).map(([k, one]) => [perm.filter((g) => g.kind === k).length, one] as const).filter(([n]) => n).map(([n, one]) => plural(n, one));
  const may = perm.filter((g) => g.kind === "service").map((g) => g.label);
  const names = (part: RowPart) => esc(words(of(part).map((g) => g.label)));
  const split = v.privacy_file !== undefined;
  const senders = of("notifications");
  // What the Privacy profile turns on and the declaration does not: choosing the declaration leaves these out.
  const set = new Set(of("declaration").map((g) => (g.service === "Dictation" ? "SpeechRecognition" : g.service)));
  const notSet = of("privacy").filter((g) => !set.has(g.service?.replace(/Always$/, ""))).map((g) => g.label);
  // Found, but only the user can turn them on: say so, or a missing Privacy profile looks like an oversight.
  const denyOnly = ["Camera", "Microphone"].filter((x) => m?.declared_privacy?.includes(x) || m?.detected_privacy?.some((f) => f.service === x));
  if (!split) {
    return [
      v.file ? profileRow(r.id, v.file, "Everything in one profile", "From before the profiles were split: permissions, privacy and notifications together.", grants.filter((g) => g.part !== "declaration").map(line), true) : "",
      v.declaration ? profileRow(r.id, v.declaration, "Privacy declaration", "For supervised Macs on macOS 27 or later.", of("declaration").map(line), true) : "",
    ].filter(Boolean).join("\n");
  }
  return [
    v.file ? profileRow(r.id, v.file, "Permissions", [runs.length ? `Allows ${words(runs)}.` : "", may.length ? `Lets a standard user turn on ${esc(words(may))}.` : "", "Gives no access to data by itself."].filter(Boolean).join(" "), perm.map(line)) : emptyRow("Permissions", "The app brings no extensions or background items to allow, and nothing a standard user has to be let turn on."),
    v.privacy_file ? profileRow(r.id, v.privacy_file, "Privacy", `Turns on ${names("privacy")}, without asking the user.`, of("privacy").map(line), true) : emptyRow("Privacy", `The analysis found nothing a profile can turn on.${denyOnly.length ? ` ${words(denyOnly)}: Apple leaves that to the user.` : ""}`),
    v.declaration ? profileRow(r.id, v.declaration, "Privacy declaration", `Sets ${names("declaration")} for supervised Macs on macOS 27 or later; the user is asked once.${v.privacy_file ? ` Use this or the Privacy profile, not both.${notSet.length ? ` The declaration does not set ${esc(words(notSet))}.` : ""}` : ""}`, of("declaration").map(line), true) : emptyRow("Privacy declaration", "The analysis found nothing a declaration can set."),
    v.notifications_file ? profileRow(r.id, v.notifications_file, "Notifications", "Turns notifications on, but not on the lock screen. The user cannot change these settings.", senders.length > 1 ? senders.map(line) : []) : emptyRow("Notifications", "The analysis found no sign that the app posts notifications."),
  ].join("\n");
}

/** Who the profiles are for: the catalog is for individuals too, and they need none of this. */
export const PROFILE_AUDIENCE = `<p class="note paud">For system administrators and organizations that manage Macs with an MDM (mobile device management). You do not need anything below to use the app on your own Mac.</p>`;
/** Shown above every profile download: the facts are what the analysis found, not what an organization needs. */
export const PROFILE_WARNING = `<p class="pwarn"><strong>Review before you deploy.</strong> These profiles are made automatically from an analysis of the app. They can allow more than the app needs, or than your organization wants.</p>`;
const grantList = (v: ProfileVersion) => `<ul class="diff">${v.added.map((g) => `<li><span class="sign">+</span> <code>${esc(g)}</code></li>`).join("")}${v.removed.map((g) => `<li><span class="sign">−</span> <code>${esc(g)}</code></li>`).join("")}</ul>`;
const grantCount = (v: ProfileVersion) => v.added.length + v.removed.length;

const CAUSE_TEXT: Readonly<Record<string, string>> = {
  app: "the app's MDM facts changed", schema: "Apple's schemas changed", generator: "how the catalog makes profiles changed",
};
const LEVEL_SHORT: Readonly<Record<string, string>> = { requested: "the app asks for it", used: "the app uses it", possible: "the app may use it" };

/** Why a version came and what it grants differently from the one before: folded when there is a list to show. */
function changeOf(v: ProfileVersion): string {
  const n = grantCount(v);
  const why = v.version === 1 ? "First version" : `Why: ${esc(v.causes.map((c) => CAUSE_TEXT[c] ?? c).join(" and "))}`;
  return n ? `<details class="pchg"><summary>${why} (${plural(n, v.version === 1 ? "grant" : "change")})</summary>${grantList(v)}</details>` : `<p class="pchg">${why}</p>`;
}

/**
 * Whether the current profile holds for the app's latest version, from what the MDM check last checked: one line with
 * a sign, or "" when there is nothing to say. The check only rewrites mdm/<id>.json when the facts change, so a new
 * version with the same facts shows only here.
 */
export function profileCheck(cur: ProfileVersion, m: MdmInfo | undefined, c: Checked | null | undefined, latest: string | undefined): string {
  // No check state in this run: nothing to say about versions after the one the profile was made from.
  if (c === undefined) return "";
  const say = (state: "ok" | "wait" | "bad", text: string, note = "") => `<p class="pstate ${state}"><span>${text}${note ? ` <span class="note">${note}</span>` : ""}</span></p>`;
  const from = `This profile is from ${code(cur.app_version ?? "an earlier version")}.`;
  if (!c) return !latest ? "" : latest === cur.app_version ? say("ok", `Made from the latest version, ${code(latest)}.`) : say("wait", `Not checked yet against the latest version, ${code(latest)}.`);
  const v = c.version ?? latest ?? "unknown";
  if (latest && c.version && c.version !== latest) return say("wait", `Not checked yet against the latest version, ${code(latest)}.`, `Last checked: ${esc(c.version)}, ${timeEl(c.at)}.`);
  if (c.result === "failed") return say("bad", `The check of the latest version, ${code(v)}, failed ${timeEl(c.at)}.`, from);
  // The facts in this build are the ones that check read: the same file, else the same version.
  const inBuild = m?.status === "analysed" && (c.sha256 && m.analysed?.source_sha256 ? c.sha256 === m.analysed.source_sha256 : c.version !== null && c.version === m.analysed?.version);
  if (c.facts === "same" || inBuild) return say("ok", `Applies to the latest version, ${code(v)}.`, `Checked ${timeEl(c.at)}.`);
  if (c.facts === "new") return say("wait", `What the app needs changed in the latest version, ${code(v)}, and waits for review.`, from);
  return say("wait", `The latest version, ${code(v)}, was checked ${timeEl(c.at)}.`, from);
}

/** The configuration profiles of an app: the files of the current version first, what they are and the older ones folded. `made`: this run made profiles, so an app without any has none. */
function profileSection(r: Recipe, p: AppProfiles | undefined, made: boolean, m?: MdmInfo, c?: Checked | null, latest?: string): string {
  const cur = p?.versions[0];
  // Analysed, and never anything to grant: the same four rows, all without a file.
  if (!p || !cur) return made && m?.status === "analysed" ? `<section class="profiles" aria-labelledby="profile"><h3 id="profile">MDM configuration profiles</h3>
<ul class="parts">
${profileRows(r, { file: null, privacy_file: null, notifications_file: null, declaration: null, grants: [] }, m)}
</ul>
</section>` : "";
  const rows = profileRows(r, cur, m);
  const any = [cur.file, cur.privacy_file, cur.notifications_file, cur.declaration].some(Boolean);
  const history = p.versions.map((v, i) => `<li><div><strong>v${esc(v.version)}</strong> <span class="note">${esc(day(v.date))} · app ${code(v.app_version ?? "unknown")} · macOS ${esc(v.schema)}</span></div>${i ? `<div class="files">${profileLinks(r.id, v)}</div>` : ""}${changeOf(v)}</li>`).join("");
  return `<section class="profiles" aria-labelledby="profile"><h3 id="profile">MDM configuration profiles</h3>
${any ? `${profileCheck(cur, m, c, latest)}
${PROFILE_WARNING}` : ""}
<ul class="parts">
${rows}
</ul>
${any ? `<details class="more"><summary>How to use these profiles</summary><ul>
<li>Deploy the files separately. They are not signed: your MDM signs a profile when it sends it.</li>
<li><strong>Screen Recording and Input Monitoring:</strong> the most Apple lets a profile do is let a standard user turn them on.</li>
<li><strong>Camera and Microphone:</strong> Apple lets a profile only deny these, so they are never in the Privacy profile and the user decides. The declaration can set them.</li>
<li><strong>Privacy declaration:</strong> only works for apps built with AppKit. The user can decline it, or change the settings later.</li>
<li><strong>Permissions through declarative management:</strong> as of macOS 27.3 Apple has no declaration of its own for what is in Permissions. An MDM that supports it can send the same <code>.mobileconfig</code> to a supervised Mac in a <a href="https://github.com/apple/device-management/blob/release/declarative/declarations/configurations/legacy.yaml">legacy profile declaration</a>.</li>
<li><strong>Privacy</strong> has what was found in the app's code, also what the app only may use. A usage description in the Info.plist alone never puts a service in.</li>
</ul></details>` : ""}
<details class="more"><summary>Versions of these profiles (${p.versions.length})</summary><ol class="pv">${history}</ol></details>
<p class="note pmeta">Version ${esc(cur.version)}, made ${esc(day(cur.date))} from app version ${code(cur.app_version ?? "unknown")} for macOS ${esc(cur.schema)}. <a href="../../profiles/${esc(r.id)}/index.json">Data</a></p>
</section>`;
}

const PLATFORM_NAMES: Readonly<Record<string, string>> = { macos: "macOS", linux: "Linux" };

/**
 * Where and with which detection (tools/mdm.ts DETECTOR) the facts were read, and the re-read of their privacy if any.
 * Facts written before analysed.platform was recorded were read on macOS; before analysed.detector, with detection 1.
 */
export function readWith(an: MdmInfo["analysed"]): string {
  if (!an) return "";
  const platform = (p: string | undefined) => esc(PLATFORM_NAMES[p ?? "macos"] ?? p ?? "macOS");
  const own = `Read on ${platform(an.platform)} with detection ${an.detector ?? 1}.`;
  const re = an.privacy_reread;
  return re ? `${own} Its privacy was read again on ${platform(re.platform)} with detection ${re.detector}, from the same file, ${timeEl(re.at)}.` : own;
}

/** What an administrator copies into an MDM: the identifiers of the app, its helpers and its designated requirement. */
function identifierCard(r: Recipe, m: MdmInfo | undefined): string {
  const helpers = (m?.helpers ?? []).map((h) => copyable(`Helper (${h.identifier_type === "path" ? "executable" : "bundle"})${h.team_id && h.team_id !== r.team_id ? `, Team ID ${h.team_id}` : ""}`, h.identifier)).join("");
  const dr = m?.status === "analysed" ? m.code?.designated_requirement : undefined;
  return `<section class="card ids" aria-labelledby="ids"><h3 id="ids">Identifiers</h3>
${copyable("Bundle ID", r.bundle_id)}${copyable("Team ID", r.team_id, `<a class="small" href="../../?q=${esc(r.team_id)}">All apps</a>`)}${helpers}
${dr ? `${copyable("Designated requirement", dr)}${m?.code?.requirement_from === "catalog" ? `<p class="note">The app's own requirement is weaker; this is the standard Developer ID requirement, checked to hold.</p>` : ""}` : ""}
</section>`;
}

/** What the analysis found in the app, also what no profile can manage. */
function factsSection(r: Recipe, m: MdmInfo | undefined): string {
  if (!m || m.status !== "analysed") {
    const why = m?.status === "failed" ? `The analysis did not succeed (${esc(m.reason)}).` : "Not analysed yet.";
    return `<section id="asks"><h2>What the app can ask for</h2><p class="note">${why}</p></section>`;
  }
  const declared = m.declared_privacy?.length
    ? `<ul class="tags">${m.declared_privacy.map((p) => `<li title="${esc(p)}">${esc(PRIVACY_LABELS[p] ?? p)}</li>`).join("")}</ul>`
    : `<p class="note">None declared in its Info.plist.</p>`;
  const detected = m.detected_privacy === undefined
    ? `<p class="note">Screen Recording, Accessibility, Input Monitoring, Full Disk Access and App Management have no usage description; this app's code was not read for them yet.</p>`
    : m.detected_privacy.length
      ? `<ul class="detected">${m.detected_privacy.map((d) => `<li class="lvl-${esc(d.level)}"><div><strong title="${esc(d.service)}">${esc(PRIVACY_LABELS[d.service] ?? d.service)}</strong> <span class="lvl">${esc(LEVEL_TEXT[d.level] ?? d.level)}</span></div><details><summary>Where</summary><ul class="paths">${d.evidence.map((e) => `<li><code>${esc(e)}</code></li>`).join("")}</ul></details></li>`).join("")}</ul>`
      : `<p class="note">No sign in its code of ${(m.analysed?.detector ?? 1) >= 5 || m.analysed?.privacy_reread ? "any privacy permission the catalog looks for" : "Screen Recording, Accessibility, Input Monitoring, Full Disk Access or App Management"}.</p>`;
  const privacy = `${declared}${detected}`;
  const items = m.background_items ?? [];
  const seen = items.filter((b) => b.found_in !== "recipe");
  const named = items.filter((b) => b.found_in === "recipe");
  const bgList = (list: typeof items) => `<ul class="bg">${list.map((b) => `<li><span class="bk">${esc(BG_KIND[b.kind] ?? b.kind)}</span><code>${esc(b.label ?? b.bundle_id)}</code>${b.found_in === "recipe" ? "" : `<span class="found">${esc(FOUND_TEXT[b.found_in] ?? b.found_in)}</span>`}</li>`).join("")}</ul>`;
  const bg = (seen.length ? bgList(seen) : `<p class="note">Nothing found in the app, its package or after installing it.</p>`)
    + (named.length ? `<details class="named"><summary>${named.length} more ${named.length === 1 ? "label" : "labels"} the uninstall recipe removes</summary><p class="note">Not found in the app, its package or after installing it: made by the app later on, or left from an older version.</p>${bgList(named)}</details>` : "");
  const sx = m.system_extensions?.length ? `<h3>System extensions</h3><ul class="paths">${m.system_extensions.map((x) => `<li><code>${esc(x.bundle_id)}</code> ${esc(x.types.join(", "))}${x.team_id !== r.team_id ? `, Team ID ${esc(x.team_id)}` : ""}</li>`).join("")}</ul>` : "";
  const kx = m.kernel_extensions?.length ? `<h3>Kernel extensions</h3><ul class="paths">${m.kernel_extensions.map((x) => `<li><code>${esc(x.bundle_id)}</code></li>`).join("")}</ul>` : "";
  const advice = m.advice?.length ? `<h3>Notes</h3><ul class="advice">${m.advice.map((a) => `<li><strong>${esc(a.service)}</strong> (${esc(a.target)}): ${esc(a.reason)}</li>`).join("")}</ul>` : "";
  const an = m.analysed;
  // In plain words first, for someone who uses the app; the precise findings and where they were read are folded below.
  const label = (p: string) => esc(PRIVACY_LABELS[p] ?? p);
  const det = m.detected_privacy ?? [];
  const sure = [...new Set([...(m.declared_privacy ?? []), ...det.filter((x) => x.level !== "possible").map((x) => x.service)].map(label))];
  const maybe = [...new Set(det.filter((x) => x.level === "possible").map((x) => x.service).map(label))].filter((x) => !sure.includes(x));
  const plain = [
    sure.length ? `<li><strong>May ask you for access to</strong> ${words(sure)}.${maybe.length ? ` Some parts of it could also ask for ${words(maybe)}.` : ""}</li>`
      : maybe.length ? `<li><strong>Could ask you for access to</strong> ${words(maybe)}, but only some parts of it use that.</li>`
      : `<li><strong>Asks for no access</strong> to your camera, microphone, files or screen, as far as the catalog found.</li>`,
    seen.length ? `<li><strong>Keeps ${plural(seen.length, "item")} in the background</strong>, which can run while the app is closed.</li>` : `<li><strong>Runs nothing in the background</strong> while it is closed, as far as the catalog found.</li>`,
    m.system_extensions?.length || m.kernel_extensions?.length ? `<li><strong>Adds a system extension</strong>, which macOS asks you to allow in System Settings.</li>` : "",
    m.notifications ? `<li><strong>Can send you notifications.</strong></li>` : `<li><strong>Sends no notifications</strong>, as far as the catalog found.</li>`,
  ].join("");
  return `<section class="mdm" id="asks"><h2>What the app can ask for</h2>
<ul class="asks">${plain}</ul>
<p class="note">This is the most the app may need, not what you must allow: macOS asks you first, and the choice stays yours.</p>
<details class="more precise"><summary>The precise findings</summary>
<h3>Privacy the app may ask for</h3>${privacy}
<h3>Runs in the background</h3>${bg}
${sx}${kx}
<h3>Notifications</h3><p class="plain">${m.notifications ? "The app can post notifications." : "No sign that the app posts notifications."}</p>
${advice}
<p class="note">Read from version ${code(an?.version ?? "unknown")} ${an?.method === "install" ? "after installing it on a test Mac" : "from the download, without installing"}, ${timeEl(an?.at)}. ${readWith(an)} Data: <a href="${REPO}/blob/main/mdm/${esc(r.id)}.json">mdm/${esc(r.id)}.json</a>.</p>
</details>
</section>`;
}

const FACT_LABELS: Readonly<Record<string, string>> = {
  team_id: "Team ID", requirement: "Designated requirement", helper: "Helper", privacy: "Privacy", system_extension: "System extension",
  kernel_extension: "Kernel extension", background: "Background item", notifications: "Notifications",
};
const factText = (f: Fact) => `${FACT_LABELS[f.type] ?? f.type}: ${f.type === "privacy" ? PRIVACY_LABELS[f.value] ?? f.value : f.value}`;
const factList = (sign: string, list: Fact[]) => list.map((f) => `<li><span class="sign">${sign}</span> <code>${esc(factText(f))}</code></li>`).join("");

/** The lines of history/<id>.json, newest first: each version, and each change in what the app needs from an MDM. */
function historyTable(r: Recipe, h: History): string {
  const rows = h.entries.map((e) => {
    if (e.kind === "version") {
      const rel = released({ app_signed_at: e.signed_at, last_modified: e.file_date });
      const when = [rel ? `released ${timeEl(rel.at)} (${RELEASED_FROM[rel.from]})` : "", e.first_seen_unknown ? "already out when the catalog began keeping dates" : ""].filter(Boolean).join(", ");
      return `<tr class="hv" data-v="${esc(e.version.toLowerCase())}"><td>${e.first_seen_unknown ? "" : timeEl(e.at, true)}</td><td><span class="mono">${esc(e.version)}</span>${when ? ` <span class="note">${when}</span>` : ""}</td></tr>`;
    }
    const what = e.first
      ? `<details><summary>MDM facts first recorded${e.version ? ` from version <span class="mono">${esc(e.version)}</span>` : ""} (${e.added.length})</summary><ul class="diff">${factList("·", e.added)}</ul></details>`
      : `MDM facts changed${e.version ? ` in version <span class="mono">${esc(e.version)}</span>` : ""}<ul class="diff">${factList("+", e.added)}${factList("−", e.removed)}</ul>`;
    return `<tr class="hm"><td>${timeEl(e.at, true)}</td><td>${what}</td></tr>`;
  }).join("");
  return `<div class="vfind" hidden><label for="vq">Find a version</label> <input id="vq" type="search" autocomplete="off" spellcheck="false" placeholder="e.g. ${esc(h.state.version ?? "1.0")}"><span id="vcount" class="note" aria-live="polite"></span></div>
<table class="history"><thead><tr><th>When</th><th>What</th></tr></thead><tbody>${rows}</tbody></table>
<p class="note">The time on the left is when the catalog first saw a version, at most an hour after the vendor published it. "Released" is when the developer signed the app, or else the date of the file on the vendor's server. Kept for a year, and always the last 40 lines. Data: <a href="../../history/${esc(r.id)}.json">history/${esc(r.id)}.json</a>.</p>`;
}

export function appPage(r: Recipe, d: SiteData): string {
  const m = d.mdm.get(r.id);
  const v = d.versions.get(r.id);
  const s = d.status.get(r.id);
  const dep = d.deprecations.get(r.id);
  const home = httpsLink(r.homepage);
  const host = home ? new URL(home).host.replace(/^www\./, "") : "";
  const succ = s?.deprecated?.successor && ID.test(s.deprecated.successor) ? d.recipes.find((x) => x.id === s.deprecated!.successor) : undefined;
  const next = dep?.successor ? d.recipes.find((x) => x.id === dep.successor) : undefined;
  const banner = s?.deprecated
    ? `<div class="banner" role="note"><strong>Deprecated since ${esc(day(s.deprecated.since))}.</strong> ${esc(dep?.reason ?? DEPRECATED_REASON[s.deprecated.reason] ?? "")} ${succ ? `Use <a href="../${esc(succ.id)}/">${esc(succ.name)}</a> instead. ` : ""}The recipe stays to remove the app until ${esc(day(s.deprecated.removed_after))}.</div>`
    : s?.install_failing_since ? `<div class="banner" role="note"><strong>The install test fails since ${esc(day(s.install_failing_since))}.</strong> The app stays in the catalog; a maintainer looks at it.</div>`
    : dep?.last_day ? `<div class="banner" role="note"><strong>This app stops: its last day is ${esc(dep.last_day)}.</strong> ${esc(dep.reason)}${next ? ` Use <a href="../${esc(next.id)}/">${esc(next.name)}</a> instead.` : ""}</div>` : "";
  const rel = released(v);
  const versionBox = v
    ? `<div class="latest"><div class="k">Latest version</div><div class="v mono">${esc(v.version)}</div>${rel ? `<div class="k">released ${timeEl(rel.at)} <span class="src">(${RELEASED_FROM[rel.from]})</span></div>` : `<div class="k">release date not known</div>`}${v.first_seen ? `<div class="k">first seen by the catalog ${timeEl(v.first_seen, true)}</div>` : ""}</div>`
    : `<div class="latest"><div class="k">Latest version</div><div class="v">not read yet</div></div>`;
  const ins = r.install;
  const updates = ins.self_updates ? `yes${ins.self_updates_when === "background" ? ", also while it is closed" : ", while it is open"}` : r.updates?.by === "vendor" ? `by the vendor's own tool: ${esc(r.updates.reason)}` : "no: the catalog updates it";
  const download = httpsLink(v?.download) ?? (ins.download && !ins.download.includes("*") ? httpsLink(ins.download) : undefined);
  const install = dl([
    ["Format", esc(ins.format) + (ins.pkg ? ` with ${code(ins.pkg)}` : ins.installer ? `, runs ${code(ins.installer.app)}` : ins.app ? `, copies ${code(ins.app)}` : onlyPackage(ins) ? " with one package" : "")],
    ["Version from", esc(VERSION_FROM[ins.version_from.type] ?? ins.version_from.type)],
    ["Download", download ? `<a href="${esc(download)}">${esc(download.length > 80 ? download.slice(0, 77) + "…" : download)}</a>` : ""],
    ["Quit before updating", (ins.blocking ?? []).map(code).join(" ")],
    ["Homebrew cask", r.sources?.homebrew ? code(r.sources.homebrew) : ""],
    ["Installomator label", r.sources?.installomator ? code(r.sources.installomator) : ""],
    ["Recipe", `<a href="${REPO}/blob/main/recipes/${esc(r.id)}.yaml">recipes/${esc(r.id)}.yaml</a>`],
  ]);
  const u = r.uninstall ?? {};
  const uninstall = [
    ["Quits", u.quit], ["Removes", u.remove], ["Unloads launchd jobs", u.launchd], ["Forgets package receipts", u.pkgutil], ["User data, only when asked", u.remove_user_data],
  ].filter(([, x]) => (x as string[] | undefined)?.length).map(([label, x]) => `<h3>${esc(label)}</h3>${list(x as string[])}`).join("");
  const h = d.history?.get(r.id);
  const p = d.profiles?.get(r.id);
  const versions = h?.entries.length ? historyTable(r, h) : v
    ? `<table class="versions"><thead><tr><th>Version</th><th>Released</th><th>First seen by the catalog</th></tr></thead><tbody><tr><td class="mono">${esc(v.version)}</td><td>${rel ? `${timeEl(rel.at)} <span class="note">${RELEASED_FROM[rel.from]}</span>` : ""}</td><td>${timeEl(v.first_seen, true)}</td></tr></tbody></table>`
    : `<p class="note">The catalog's check has not read a version yet.</p>`;
  // The one thing most visitors come for: the app itself, from the vendor. A fixed link downloads it, else the vendor's site has it.
  const get = download
    ? `<p class="getapp"><a class="cta" href="${esc(download)}">Download${v ? ` ${esc(v.version)}` : ""}</a> <span class="note">Straight from the vendor, ${esc(new URL(download).host)}</span></p>`
    : home ? `<p class="getapp"><a class="cta" href="${esc(home)}">Get it from ${esc(host)}</a></p>` : "";
  const glance = dl([
    ["Kind", isUpdateManager(r) ? "Update manager" : ""],
    ["Updates itself", updates],
    ["Needs", r.min_macos ? `macOS ${esc(r.min_macos)} or later` : ""],
    ["Format", esc(ins.format)],
  ]);
  const body = `<main class="apppage">
<p class="crumb"><a href="../../">All apps</a> / <a href="../../?c=${esc(r.category)}">${esc(CATEGORY_LABELS[r.category] ?? r.category)}</a></p>
${banner}
<div class="cols">
<div class="hero">
<img class="icon big" src="../../icons/${esc(r.id)}-128.avif" alt="" width="88" height="88">
<div class="intro"><h1>${esc(r.name)}</h1><p class="by">${esc(r.vendor)}${home ? ` · <a href="${esc(home)}">${esc(host)}</a>` : ""}</p><p>${esc(r.description)}</p>${isUpdateManager(r) ? `<p class="note">An update manager: it installs and updates other software itself. The version here is that of the manager, not of what it installs.</p>` : ""}${get}</div>
</div>
<aside class="card glance">
${versionBox}
${glance}
<nav aria-labelledby="toc"><h2 id="toc">On this page</h2><ul>
<li><a href="#asks">What the app can ask for</a></li>
<li><a href="#versions">Versions</a></li>
<li><a href="#install">Install and update</a></li>
<li><a href="#uninstall">Uninstall</a></li>
<li class="toadmin"><a href="#mdm">For MDM administrators</a> <span class="note">profiles and identifiers</span></li>
</ul></nav>
</aside>
<div class="main">
${factsSection(r, m)}
<section id="versions"><h2>Versions and MDM changes</h2>${versions}</section>
<section id="install"><h2>Install and update</h2>${install}</section>
<section id="uninstall"><h2>Uninstall</h2>${uninstall || `<p class="note">Nothing listed.</p>`}</section>
</div>
</div>
<section class="admin" id="mdm" aria-labelledby="mdm-h">
<h2 id="mdm-h">For MDM administrators</h2>
${PROFILE_AUDIENCE}
<div class="admincols">
${profileSection(r, p, d.profiles !== undefined, m, d.checked ? d.checked.get(r.id) ?? null : undefined, v?.version)}
<div class="adminside">${identifierCard(r, m)}</div>
</div>
</section>
</main>`;
  return page(`${r.name}: OAR Catalog`, `${r.name} by ${r.vendor} for macOS: latest version, install and uninstall data and MDM facts.`, "../../", body, ["app.js"], d.at);
}

const readJson = (file: string): any => JSON.parse(readFileSync(file, "utf8"));
function optionalJson(file: string): any {
  try { return readJson(file); } catch { return undefined; }
}
/** Entries of a list by their id, only for ids the recipes have. */
function byId<T>(list: unknown, ids: Set<string>): Map<string, T> {
  const out = new Map<string, T>();
  if (Array.isArray(list)) for (const e of list as { id?: unknown }[]) if (typeof e?.id === "string" && ids.has(e.id)) out.set(e.id, e as T);
  return out;
}

/** history/<id>.json of each recipe that has one; a file that cannot be read is left out (the page then shows the version alone). */
function loadHistory(dir: string, ids: Set<string>): Map<string, History> {
  const out = new Map<string, History>();
  for (const id of ids) {
    const h = optionalJson(join(dir, `${id}.json`));
    if (h?.schema === "oar.history.v1" && h.id === id && Array.isArray(h.entries)) out.set(id, h as History);
  }
  return out;
}

/** profiles/<id>/index.json of each recipe that has one, checked; a file that cannot be read is left out (no downloads). */
function loadProfiles(dir: string, ids: Set<string>): Map<string, AppProfiles> {
  const out = new Map<string, AppProfiles>();
  for (const id of ids) {
    const raw = optionalJson(join(dir, id, "index.json"));
    if (raw === undefined) continue;
    try {
      const p = parseApp(raw, id);
      if (p.versions.length) out.set(id, { ...p, versions: p.versions.filter((v) => /^\d{4}-\d{2}-\d{2}$/.test(v.date)) });
    } catch { /* not one tools/profiles.ts wrote: no downloads */ }
  }
  return out;
}

/** The check state of the MDM check, or undefined when this run has none (then the pages say nothing about it). */
function loadChecked(file: string, recipes: Recipe[]): Map<string, Checked> | undefined {
  const raw = optionalJson(file);
  return raw === undefined ? undefined : readState(raw, new Map(recipes.map((r) => [r.id, r])));
}

export function loadSite(dist: string, root: string, at: string, checkedFile?: string): SiteData {
  const recipes = readJson(join(dist, "recipes.json")).recipes as Recipe[];
  if (!Array.isArray(recipes) || !recipes.every((r) => ID.test(r?.id))) throw new Error("recipes.json has no good recipes list");
  const ids = new Set(recipes.map((r) => r.id));
  return {
    recipes,
    mdm: byId<MdmInfo>(readJson(join(dist, "mdm.json")).apps, ids),
    versions: byId<VersionInfo>(optionalJson(join(dist, "versions.json"))?.versions, ids),
    status: byId<StatusInfo>(optionalJson(join(dist, "status.json"))?.apps, ids),
    deprecations: loadDeprecations(root, ids),
    history: loadHistory(join(dist, "site", "history"), ids),
    profiles: loadProfiles(join(dist, "site", "profiles"), ids),
    // The check state of the MDM check, when the publish run could fetch it: entries that do not fit are left out.
    checked: checkedFile ? loadChecked(checkedFile, recipes) : undefined,
    at,
  };
}

/** Writes the catalog pages into `out` (dist/site): index.html, apps/<id>/index.html and the static files. */
export function writeSite(d: SiteData, out: string, root = ROOT): number {
  rmSync(join(out, "apps"), { recursive: true, force: true });
  mkdirSync(join(out, "apps"), { recursive: true });
  writeFileSync(join(out, "index.html"), homePage(d));
  for (const r of d.recipes) {
    mkdirSync(join(out, "apps", r.id));
    writeFileSync(join(out, "apps", r.id, "index.html"), appPage(r, d));
  }
  for (const f of CATALOG_FILES) copyFileSync(join(root, "site", f), join(out, f));
  return d.recipes.length;
}

function main(): void {
  const a = process.argv.slice(2);
  const opt = (name: string) => { const i = a.indexOf(name); return i >= 0 ? a[i + 1] : undefined; };
  const dist = resolve(opt("--dist") ?? join(ROOT, "dist"));
  const root = resolve(opt("--root") ?? ROOT);
  const at = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const checked = opt("--checked");
  const d = loadSite(dist, root, at, checked ? resolve(checked) : undefined);
  const n = writeSite(d, join(dist, "site"), root);
  console.log(`dist/site: index.html and ${n} app pages (${d.versions.size} with a version, ${d.mdm.size} with MDM facts, ${d.history?.size ?? 0} with a history, ${d.profiles?.size ?? 0} with a profile${d.checked ? `, ${d.checked.size} in the MDM check state` : ""})`);
}

if (import.meta.main) main();
