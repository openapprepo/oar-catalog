// Drafts recipes from apps installed on this Mac. Read-only on the apps: nothing is downloaded or run.
//
// Three sources, each for what it is good at:
//   - the installed app: bundle ID (Info.plist), Team ID and vendor (Developer ID signature), the icon;
//   - the Installomator label with the same app name AND the same expected Team ID (read as text, never run): the
//     label name, the install type and a fixed download URL when the label has one;
//   - the Homebrew cask (formulae.brew.sh API): homepage, install artifacts, uninstall and zap data. Never its
//     description: that is text someone wrote, so a person writes ours in our own words (tools/descriptions.ts checks it).
// The result is a draft. Whatever the sources do not settle is written as REVIEW, which the build refuses, so a person
// has to decide it. Check every draft against the vendor before it goes into a pull request.
//
// Usage: node tools/import-local.ts --labels <Installomator>/fragments/labels [--skip "Name,Name"] [--update] [App.app ...]
// Without app paths it scans /Applications. Existing recipes are left alone unless --update is given.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { stringify } from "yaml";
import { githubAsset } from "./recipe.ts";
import { TAR_NAME_RE } from "./tar.ts";

const ROOT = resolve(import.meta.dirname, "..");
const REVIEW = "REVIEW";

interface Args {
  labels: string;
  skip: Set<string>;
  update: boolean;
  apps: string[];
}

function parseArgs(argv: string[]): Args {
  const a: Args = { labels: "", skip: new Set(), update: false, apps: [] };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i]!;
    if (v === "--labels") a.labels = argv[++i] ?? "";
    else if (v === "--skip") for (const s of (argv[++i] ?? "").split(",")) a.skip.add(s.trim());
    else if (v === "--update") a.update = true;
    else a.apps.push(v);
  }
  if (!a.labels) throw new Error("--labels <Installomator>/fragments/labels is required");
  if (a.apps.length === 0) a.apps = readdirSync("/Applications").filter((n) => n.endsWith(".app")).map((n) => join("/Applications", n));
  return a;
}

export interface LabelInfo {
  /** All names of the label block, the first one as written. */
  names: string[];
  type: string | null;
  /** Only when the label sets a fixed URL (no shell in it). */
  downloadURL: string | null;
  pkgName: string | null;
  versionKey: string | null;
}

/** (app name, Team ID) -> label blocks, read as text from Installomator's label fragments (never executed). */
export function readLabels(dir: string): Map<string, LabelInfo[]> {
  const out = new Map<string, LabelInfo[]>();
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".sh"))) {
    for (const block of readFileSync(join(dir, f), "utf8").split(/\n\s*;;/)) {
      // Label names can span lines: "googledrive|\\\ngoogledrivefilestream)".
      const head = /^\s*((?:[A-Za-z0-9._-]+\s*\|\s*\\?\s*)*[A-Za-z0-9._-]+)\)/m.exec(block.replace(/\|\\\n\s*/g, "|"))?.[1];
      // Only plain values: anything with $, backticks or command substitution is shell, not data.
      const value = (k: string): string | null => new RegExp(`^\\s*${k}="([^"$\`]*)"\\s*$`, "m").exec(block)?.[1] ?? null;
      const app = value("name");
      const team = value("expectedTeamID");
      if (!head || !app || !team || !/^[A-Z0-9]{10}$/.test(team)) continue;
      const info: LabelInfo = {
        names: head.split("|").map((n) => n.trim()).filter(Boolean),
        type: value("type"),
        downloadURL: (() => {
          const u = value("downloadURL");
          return u && /^https:\/\/[^\s]+$/.test(u) ? u : null;
        })(),
        pkgName: value("pkgName"),
        versionKey: value("versionKey"),
      };
      const key = `${app}\u0000${team}`;
      out.set(key, [...(out.get(key) ?? []), info]);
    }
  }
  return out;
}

/** "Google Chrome" -> "google-chrome". */
export function recipeId(name: string): string {
  return name.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
}

type Json = Record<string, unknown>;
const arr = (v: unknown): string[] => (v === undefined || v === null ? [] : Array.isArray(v) ? (v as string[]) : [v as string]);
const plain = (p: string) => !/[*?[\]]/.test(p) && !p.split("/").includes("..");

/** Merges every `key` entry of a cask's uninstall or zap stanzas. */
function stanza(cask: Json, kind: "uninstall" | "zap", key: string): string[] {
  const out: string[] = [];
  for (const a of (cask.artifacts as Json[] | undefined) ?? []) for (const e of (a[kind] as Json[] | undefined) ?? []) out.push(...arr(e[key]));
  return [...new Set(out)];
}

function artifact(cask: Json, key: "app" | "pkg"): string | null {
  for (const a of (cask.artifacts as Json[] | undefined) ?? []) if (Array.isArray(a[key])) return String((a[key] as unknown[])[0]);
  return null;
}

/** Second-level names that many unrelated vendors share, so the vendor is the third part (io.github.someone). */
const SHARED_VENDOR_ROOTS = new Set(["github", "gitlab", "sourceforge", "googlecode", "bitbucket"]);
/** Bundle IDs that are not the vendor's own: Apple's and Sparkle's, which many casks name next to their own. */
const NOT_A_VENDOR = /^(com\.apple|org\.sparkle-project)(\.|$)/i;

/** "com.jetbrains.air" -> "com.jetbrains"; "io.github.someone.app" -> "io.github.someone". */
function vendorPrefix(id: string): string {
  const parts = id.toLowerCase().split(".");
  return parts.slice(0, SHARED_VENDOR_ROOTS.has(parts[1] ?? "") ? 3 : 2).join(".");
}

/** The vendor part without its top-level domain and hyphens, since vendors mix them: net.voicemod and com.voicemod, org.jasp-stats and org.jaspstats. */
function vendorName(id: string): string {
  return vendorPrefix(id).split(".").slice(1).join(".").replace(/-/g, "");
}

/** A path segment that is a reverse-DNS id, with its file extension and team or group prefix taken off; else null. */
function idInSegment(segment: string): string | null {
  if (/\.app$/i.test(segment)) return null;
  const s = segment
    .replace(/[*?]+$/, "")
    .replace(/\.(plist|savedState|binarycookies|sfl\d?|db|log|lock)$/i, "")
    .replace(/^group\./i, "")
    .replace(/^[A-Z0-9]{10}\./, "");
  const parts = s.split(".");
  if (parts.length < 3 || !/^[a-z]{2,6}$/i.test(parts[0]!) || !parts.every((p) => /^[a-z0-9-]+$/i.test(p))) return null;
  return s;
}

/** Every bundle, launchd or package id that a cask's uninstall and zap data names, Apple's and Sparkle's left out. */
export function caskBundleIds(cask: Json): string[] {
  const ids: string[] = [];
  for (const key of ["quit", "launchctl", "pkgutil"]) ids.push(...stanza(cask, "uninstall", key));
  for (const s of stanza(cask, "uninstall", "signal") as unknown[]) if (Array.isArray(s) && typeof s[1] === "string") ids.push(s[1]);
  for (const kind of ["uninstall", "zap"] as const) {
    for (const key of ["delete", "trash", "rmdir"]) {
      for (const p of stanza(cask, kind, key)) for (const seg of p.split("/")) {
        const id = idInSegment(seg);
        if (id) ids.push(id);
      }
    }
  }
  return [...new Set(ids.filter((i) => typeof i === "string" && i.includes(".") && !NOT_A_VENDOR.test(i)))];
}

/**
 * Why a cask evidently belongs to another app than the one with this bundle ID, or null when it may be this app's.
 * Homebrew matches on the app file name only, and two vendors can ship the same name (AirLabs' Air and JetBrains Air both
 * install Air.app). When the cask's uninstall or zap data names ids and none is the app's bundle ID or shares its vendor
 * prefix, the cask is another vendor's. Without such ids there is no evidence either way, and the cask is kept.
 */
export function caskMismatch(cask: Json, bundleId: string): string | null {
  const ids = caskBundleIds(cask);
  if (ids.length === 0) return null;
  const own = bundleId.toLowerCase();
  const prefix = vendorPrefix(own);
  const mine = (i: string) => {
    const l = i.toLowerCase();
    return l === own || l.startsWith(`${own}.`) || vendorName(l) === vendorName(own);
  };
  if (ids.some(mine)) return null;
  return `the Homebrew cask ${String(cask.token)} names ${ids.slice(0, 3).join(", ")}${ids.length > 3 ? ", ..." : ""} and nothing of ${bundleId} or ${prefix}.*: it is another vendor's app with the same name, so its homepage, description, uninstall and zap data are not used`;
}

/** The recipe draft from the three sources. Exported for the tests. */
export function draftRecipe(o: { id: string; name: string; vendor: string; bundleId: string; team: string; label: LabelInfo; labelName: string | null; cask: Json | null }): { recipe: Json; review: string[]; cask: Json | null } {
  const review: string[] = [];
  const mismatch = o.cask ? caskMismatch(o.cask, o.bundleId) : null;
  if (mismatch) review.push(`sources.homebrew: ${mismatch}`);
  const cask = mismatch ? null : o.cask;
  const caskUrl = typeof cask?.url === "string" ? (cask.url as string) : "";
  const quit = cask ? stanza(cask, "uninstall", "quit") : [];
  const app = cask ? artifact(cask, "app") : null;
  const caskPkg = cask ? artifact(cask, "pkg") : null;

  // Format and what to install: the label's type when it has a fixed URL, else the cask.
  const install: Json = {};
  const t = o.label.type;
  if (o.label.downloadURL && t && ["dmg", "zip", "tbz", "pkg", "pkgInDmg", "pkgInZip"].includes(t)) {
    install.format = t === "pkgInDmg" ? "dmg" : t === "pkgInZip" ? "zip" : t === "tbz" ? "tar" : t;
    if (t === "pkgInDmg" || t === "pkgInZip") install.pkg = o.label.pkgName ?? caskPkg ?? REVIEW;
    else if (t !== "pkg") install.app = app ?? `${o.name}.app`;
    install.download = o.label.downloadURL;
    install.version_from = { type: "extract" };
    review.push("version_from: extract assumes the URL always serves the latest version; CI reads the version from that file for versions.json. Check it, and prefer a source the Mac can read itself (see the README)");
  } else {
    const ext = TAR_NAME_RE.test(caskUrl.replace(/\?.*$/, "")) ? "tar" : /\.(dmg|zip|pkg)(\?|$)/.exec(caskUrl)?.[1];
    install.format = ext ?? REVIEW;
    if ((ext === "dmg" || ext === "zip") && caskPkg) install.pkg = caskPkg;
    else if (ext !== "pkg") install.app = app ?? `${o.name}.app`;
    // A GitHub release: the file's name with a "*" where the tag's version is, such as Rectangle*.dmg for
    // releases/download/v2.0.4/Rectangle2.0.4.dmg; a name without the version stays fixed.
    const gh = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/releases\/download\/([^/]+)\/([^/?#]+)$/.exec(caskUrl);
    const version = gh?.[2]!.replace(/^[vV]/, "");
    const asset = gh && version ? gh[3]!.replace(version, "*") : null;
    install.version_from = gh && githubAsset(asset) ? { type: "github", repo: gh[1], asset } : REVIEW;
    if (gh && !githubAsset(asset)) review.push(`version_from: a GitHub release, but ${gh[3]} is not a file name the recipe can name; write the asset with a "*" where the version goes`);
    else if (!gh) review.push("version_from: choose github, sparkle or json from the vendor's own feed, else redirect or extract (see the README)");
  }
  install.blocking = quit.length ? quit : [o.bundleId];
  if (typeof cask?.auto_updates === "boolean") install.self_updates = cask.auto_updates;

  const uninstall: Json = {
    quit: quit.length ? quit : [o.bundleId],
    remove: [`/Applications/${app ?? `${o.name}.app`}`, ...(cask ? stanza(cask, "uninstall", "delete") : []).filter((p) => plain(p) && (p.startsWith("/Applications/") || p.startsWith("/Library/")))],
  };
  const launchd = cask ? stanza(cask, "uninstall", "launchctl").filter(plain) : [];
  const pkgutil = cask ? stanza(cask, "uninstall", "pkgutil").filter(plain) : [];
  const userData = cask ? stanza(cask, "zap", "trash").filter((p) => p.startsWith("~/Library/") && plain(p)) : [];
  if (launchd.length) uninstall.launchd = launchd;
  if (pkgutil.length) uninstall.pkgutil = pkgutil;
  if (userData.length) uninstall.remove_user_data = userData;
  if (userData.length) review.push("remove_user_data: drop paths shared with other apps (for example a vendor's updater)");
  uninstall.remove = [...new Set(uninstall.remove as string[])];

  const recipe: Json = {
    id: o.id,
    name: o.name,
    vendor: o.vendor,
    bundle_id: o.bundleId,
    team_id: o.team,
    homepage: typeof cask?.homepage === "string" ? cask.homepage : REVIEW,
    description: REVIEW,
    category: REVIEW,
    ...(o.label.versionKey === "CFBundleVersion" ? { version_key: "CFBundleVersion" } : {}),
    install,
    uninstall,
    aliases: [],
    sources: { ...(o.labelName ? { installomator: o.labelName } : {}), ...(typeof cask?.token === "string" ? { homebrew: cask.token } : {}) },
  };
  review.push("category: pick one", "description: write it in our own words, never copied from Homebrew or another catalog, factual, 20 to 200 characters");
  if (!cask) review.push(`${mismatch ? "no usable" : "no"} Homebrew cask found: homepage and uninstall need a person`);
  return { recipe, review, cask };
}

function plistValue(app: string, key: string): string | null {
  try {
    return execFileSync("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", join(app, "Contents/Info.plist")], { encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

/** codesign -dv writes its details to stderr, also on success. */
function codesignDetails(app: string): string {
  try {
    return execFileSync("/bin/sh", ["-c", '/usr/bin/codesign -dv --verbose=2 "$1" 2>&1', "sh", app], { encoding: "utf8" });
  } catch {
    return "";
  }
}

/** The cask whose app artifact is this app, or whose token is the recipe ID (formulae.brew.sh, public data). */
export function findCask(all: Json[] | null, id: string, appFile: string): Json | null {
  const byToken = all?.find((c) => c.token === id);
  const byApp = all?.find((c) => ((c.artifacts as Json[] | undefined) ?? []).some((a) => Array.isArray(a.app) && (a.app as unknown[])[0] === appFile));
  return byApp ?? byToken ?? null;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const labels = readLabels(args.labels);
  const res = await fetch("https://formulae.brew.sh/api/cask.json", { signal: AbortSignal.timeout(60_000) });
  const casks = res.ok ? ((await res.json()) as Json[]) : null;
  if (!casks) console.log("warning: Homebrew cask data not available; drafts get REVIEW for homepage and uninstall");
  mkdirSync(join(ROOT, "recipes"), { recursive: true });
  mkdirSync(join(ROOT, "icons"), { recursive: true });
  const report: string[] = [];
  for (const app of args.apps.sort()) {
    const name = basename(app, ".app");
    if (args.skip.has(name)) {
      report.push(`skip     ${name} (--skip)`);
      continue;
    }
    if (existsSync(join(app, "Contents/_MASReceipt"))) {
      report.push(`skip     ${name} (Mac App Store)`);
      continue;
    }
    const bundleId = plistValue(app, "CFBundleIdentifier");
    const details = codesignDetails(app);
    const team = /TeamIdentifier=([A-Z0-9]{10})/.exec(details)?.[1];
    const vendor = /Authority=Developer ID Application: (.+) \([A-Z0-9]{10}\)/.exec(details)?.[1];
    if (!bundleId || !team || !vendor) {
      report.push(`skip     ${name} (no Developer ID signature)`);
      continue;
    }
    const blocks = labels.get(`${name}\u0000${team}`) ?? [];
    if (blocks.length === 0) {
      report.push(`no label ${name} (${team})`);
      continue;
    }
    // Prefer a label with a fixed URL, then the shortest name.
    const label = [...blocks].sort((x, y) => Number(!!y.downloadURL) - Number(!!x.downloadURL) || x.names[0]!.length - y.names[0]!.length)[0]!;
    const id = recipeId(name);
    const file = join(ROOT, "recipes", `${id}.yaml`);
    if (existsSync(file) && !args.update) {
      report.push(`exists   ${id}`);
      continue;
    }
    const { recipe, review, cask } = draftRecipe({ id, name, vendor, bundleId, team, label, labelName: label.names[0]!, cask: findCask(casks, id, `${name}.app`) });
    const head = [`# Draft from the installed app, Installomator label ${label.names[0]}${cask ? ` and Homebrew cask ${cask.token}` : ""}. Check before merging:`, ...review.map((r) => `#   - ${r}`)];
    writeFileSync(file, head.join("\n") + "\n" + stringify(recipe, { lineWidth: 0, aliasDuplicateObjects: false }));
    execFileSync("/usr/bin/swift", [join(ROOT, "tools/icon.swift"), app, join(ROOT, "icons", id)], { stdio: "inherit" });
    report.push(`draft    ${id} <- ${label.names[0]}${cask ? ` + ${cask.token}` : ""} (${review.length} to review)`);
  }
  console.log(report.join("\n"));
}

if (import.meta.main) await main();
