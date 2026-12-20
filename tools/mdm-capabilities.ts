// What a configuration profile can manage for an app on each macOS version: the second half of making a profile for an
// app. The first half is the app's own facts (mdm/<id>.json, read again on every app update by tools/mdm-refresh.ts);
// this file says, per capability, which payload key takes those facts, from which macOS version it exists, from which
// it is deprecated or removed, which values it allows and what the Mac must be (supervised, enrolled with a user
// approved MDM). A profile for an app on a Mac follows from the two together.
//
// The source is Apple's own schemas, github.com/apple/device-management, branch `release`, which Apple moves with every
// OS release (its CHANGES.md starts with "# Changes in <version>"). mdm-capabilities/mapping.yaml, kept by hand, names
// the keys and the fact each one takes; this tool reads those keys from the schemas and writes
// mdm-capabilities/capabilities.json. Each payload's full list of keys is written too, so the next release can say
// which keys Apple added, deprecated or removed in a payload this file follows: a person decides whether those need a
// line in the mapping.
//
//   node tools/mdm-capabilities.ts build --apple <checkout of apple/device-management> --commit <sha> [--out <file>]
//   node tools/mdm-capabilities.ts diff --old <capabilities.json> --new <capabilities.json>    (Markdown, for a PR)
//   node tools/mdm-capabilities.ts pr --new <capabilities.json> --repo <owner/name> --base main  (needs GITHUB_TOKEN)
//
// The workflow .github/workflows/mdm-capabilities.yml runs build on Apple's release branch every day and, with pr, opens
// a pull request (branch mdm-capabilities/apple) when the result differs from the file on the default branch.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parse } from "yaml";
import { checkBotPrs, type Api } from "./bot-pr.ts";

const ROOT = resolve(import.meta.dirname, "..");
export const SCHEMA = "oar.mdm-capabilities.v1";
const ID_RE = /^[a-z0-9][A-Za-z0-9.-]{0,79}$/;
const FILE_RE = /^(mdm\/profiles|declarative\/declarations\/configurations)\/[A-Za-z0-9.()-]+\.yaml$/;
const KEY_RE = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/;
const VERSION_RE = /^\d+(\.\d+){0,2}$/;
/** The fields of mdm/<id>.json a capability can take its facts from (tools/mdm.ts ANALYSED_KEYS, less the bookkeeping). */
export const FACT_FIELDS = ["code", "helpers", "declared_privacy", "detected_privacy", "system_extensions", "app_extensions", "kernel_extensions", "background_items", "notifications", "notification_senders", "advice"] as const;

export interface MappingEntry {
  id: string;
  file: string;
  key: string;
  fact: string | null;
  values?: string[];
  gap?: string;
}

export interface MacSupport {
  introduced: string;
  deprecated?: string;
  removed?: string;
}

export interface Requires {
  /** Profiles: the Mac must be supervised. Declarations: the enrollments the declaration is allowed in. */
  supervised?: boolean;
  user_approved_mdm?: boolean;
  /** Profiles: device and/or user channel. Declarations: system and/or user scope. */
  channels: string[];
}

export interface Capability {
  id: string;
  kind: "profile" | "declaration";
  /** PayloadType of a profile, or Type of a declaration. */
  type: string;
  key: string;
  macos: MacSupport;
  requires: Requires;
  values?: string[];
  fact: string | null;
  gap?: string;
}

export interface Payload {
  kind: "profile" | "declaration";
  file: string;
  macos: MacSupport;
  /** Every key below the payload that exists on macOS, as dotted paths, sorted. */
  keys: string[];
  deprecated_keys: string[];
}

export interface Capabilities {
  schema: typeof SCHEMA;
  apple: { version: string; commit: string };
  capabilities: Capability[];
  payloads: Record<string, Payload>;
}

const isObj = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);

/** mapping.yaml, checked: every field has the expected shape and every id is used once. */
export function readMapping(text: string): MappingEntry[] {
  const doc = parse(text);
  if (!isObj(doc) || !Array.isArray(doc.capabilities)) throw new Error("mapping: no capabilities list");
  const seen = new Set<string>();
  return doc.capabilities.map((e: unknown, i: number) => {
    const where = `mapping: capabilities[${i}]`;
    if (!isObj(e)) throw new Error(`${where}: not a dictionary`);
    const extra = Object.keys(e).filter((k) => !["id", "file", "key", "fact", "values", "gap"].includes(k));
    if (extra.length) throw new Error(`${where}: unknown field ${extra.join(", ")}`);
    if (typeof e.id !== "string" || !ID_RE.test(e.id)) throw new Error(`${where}.id: not an id`);
    if (seen.has(e.id)) throw new Error(`${where}.id: ${e.id} twice`);
    seen.add(e.id);
    if (typeof e.file !== "string" || !FILE_RE.test(e.file)) throw new Error(`${e.id}.file: not a schema path`);
    if (typeof e.key !== "string" || !KEY_RE.test(e.key)) throw new Error(`${e.id}.key: not a dotted key path`);
    if (e.fact !== null && (typeof e.fact !== "string" || !FACT_FIELDS.includes(e.fact.split(":")[0] as any))) throw new Error(`${e.id}.fact: not null or a field of mdm/<id>.json`);
    if (e.values !== undefined && (!Array.isArray(e.values) || !e.values.length || !e.values.every((v: unknown) => typeof v === "string"))) throw new Error(`${e.id}.values: not a list of text`);
    if (e.gap !== undefined && (typeof e.gap !== "string" || !e.gap.trim())) throw new Error(`${e.id}.gap: not text`);
    if (e.fact === null && e.gap === undefined) throw new Error(`${e.id}: a capability no fact fills needs a gap`);
    return { id: e.id, file: e.file, key: e.key, fact: e.fact, ...(e.values && { values: e.values }), ...(e.gap && { gap: e.gap.trim() }) };
  });
}

function macOf(o: unknown): Record<string, any> | null {
  return isObj(o) && isObj(o.supportedOS) && isObj(o.supportedOS.macOS) ? o.supportedOS.macOS : null;
}

const str = (v: unknown): string | undefined => (typeof v === "string" || typeof v === "number" ? String(v) : undefined);

/** A key's macOS support: its own where it has one, else its payload's. null when it does not exist on macOS. */
function support(payloadMac: Record<string, any>, keyMacs: (Record<string, any> | null)[]): MacSupport | null {
  const pick = (f: string) => {
    for (const m of [...keyMacs].reverse()) if (m && str(m[f]) !== undefined) return str(m[f]);
    return str(payloadMac[f]);
  };
  const introduced = pick("introduced");
  if (!introduced || introduced === "n/a" || !VERSION_RE.test(introduced)) return null;
  const out: MacSupport = { introduced };
  for (const f of ["deprecated", "removed"] as const) {
    const v = pick(f);
    if (v && VERSION_RE.test(v)) out[f] = v;
  }
  return out;
}

function requires(kind: Capability["kind"], payloadMac: Record<string, any>, keyMacs: (Record<string, any> | null)[]): Requires {
  const pick = (f: string) => {
    for (const m of [...keyMacs].reverse()) if (m && m[f] !== undefined) return m[f];
    return payloadMac[f];
  };
  if (kind === "declaration") {
    const enrollments = pick("allowed-enrollments");
    const scopes = pick("allowed-scopes");
    return {
      ...(Array.isArray(enrollments) && { supervised: enrollments.length > 0 && enrollments.every((e) => e === "supervised") }),
      channels: Array.isArray(scopes) ? scopes.filter((s) => typeof s === "string").sort() : [],
    };
  }
  const channels = [pick("devicechannel") === true && "device", pick("userchannel") === true && "user"].filter((c): c is string => !!c);
  return { supervised: pick("supervised") === true, user_approved_mdm: pick("userapprovedmdm") === true, channels };
}

/** The values a key takes: its own list, or the list of the Authorization key below it (PPPC: Services.<name>). */
function rangelist(k: Record<string, any>, depth = 3): string[] | null {
  if (Array.isArray(k.rangelist)) return k.rangelist.map(String);
  if (depth <= 0 || !Array.isArray(k.subkeys)) return null;
  for (const s of k.subkeys) if (isObj(s) && s.key === "Authorization" && Array.isArray(s.rangelist)) return s.rangelist.map(String);
  for (const s of k.subkeys) {
    const r = isObj(s) && !Array.isArray(s.rangelist) ? rangelist(s, depth - 1) : null;
    if (r) return r;
  }
  return null;
}

/** The text Apple gives a key and the keys below it, to find the limits it only states in prose. */
function prose(k: Record<string, any>, depth = 3): string {
  let t = typeof k.content === "string" ? k.content : "";
  if (depth > 0 && Array.isArray(k.subkeys)) for (const s of k.subkeys) if (isObj(s)) t += "\n" + prose(s, depth - 1);
  return t;
}

/** Every key path below a payload that exists on macOS, and those of them that are deprecated there. */
function allKeys(payloadMac: Record<string, any>, keys: unknown): { keys: string[]; deprecated: string[] } {
  const out = new Set<string>();
  const dep = new Set<string>();
  const walk = (list: unknown, path: string[], macs: (Record<string, any> | null)[], seen: Set<unknown>) => {
    if (!Array.isArray(list) || path.length > 8) return;
    for (const k of list) {
      if (!isObj(k) || typeof k.key !== "string" || seen.has(k)) continue;
      const m = [...macs, macOf(k)];
      const s = support(payloadMac, m);
      if (!s) continue;
      const p = [...path, k.key];
      out.add(p.join("."));
      if (s.deprecated || s.removed) dep.add(p.join("."));
      walk(k.subkeys, p, m, new Set([...seen, k]));
    }
  };
  walk(keys, [], [], new Set());
  return { keys: [...out].sort(), deprecated: [...dep].sort() };
}

/** The version Apple's release branch is at, from the first heading of its CHANGES.md ("# Changes in 27.3"). */
export function appleVersion(changes: string): string {
  const m = /^#\s+Changes in\s+(\d+(?:\.\d+){0,2})\s*$/m.exec(changes);
  if (!m) throw new Error("CHANGES.md: no \"# Changes in <version>\" heading");
  return m[1];
}

/** Reads every capability of the mapping from a checkout of apple/device-management. */
export function build(apple: string, mapping: MappingEntry[], commit: string): Capabilities {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error("--commit: not a full commit sha");
  const version = appleVersion(readFileSync(join(apple, "CHANGES.md"), "utf8"));
  const docs = new Map<string, Record<string, any>>();
  const doc = (file: string) => {
    if (!docs.has(file)) {
      const path = join(apple, file);
      if (!existsSync(path)) throw new Error(`${file}: not in Apple's schemas`);
      const d = parse(readFileSync(path, "utf8"), { maxAliasCount: -1 });
      if (!isObj(d) || !isObj(d.payload)) throw new Error(`${file}: not a schema`);
      docs.set(file, d);
    }
    return docs.get(file)!;
  };
  const payloads: Record<string, Payload> = {};
  const capabilities: Capability[] = [];
  for (const e of mapping) {
    const d = doc(e.file);
    const kind: Capability["kind"] = e.file.startsWith("mdm/") ? "profile" : "declaration";
    const type = kind === "profile" ? d.payload.payloadtype : d.payload.declarationtype;
    if (typeof type !== "string") throw new Error(`${e.file}: no payload type`);
    const payloadMac = macOf(d.payload);
    const payloadSupport = payloadMac && support(payloadMac, []);
    if (!payloadMac || !payloadSupport) throw new Error(`${e.id}: ${type} does not exist on macOS`);
    if (!payloads[type]) {
      const k = allKeys(payloadMac, d.payloadkeys);
      payloads[type] = { kind, file: e.file, macos: payloadSupport, keys: k.keys, deprecated_keys: k.deprecated };
    }
    // Walk the path; ANY stands for a dictionary whose keys are free (PermissionDefaults: one per app).
    let list = d.payloadkeys;
    let key: Record<string, any> | null = null;
    const macs: (Record<string, any> | null)[] = [];
    for (const name of e.key.split(".")) {
      key = Array.isArray(list) ? list.find((k: unknown) => isObj(k) && k.key === name) ?? null : null;
      if (!key) throw new Error(`${e.id}: ${type} has no key ${e.key}`);
      macs.push(macOf(key));
      list = key.subkeys;
    }
    const s = support(payloadMac, macs);
    if (!s) throw new Error(`${e.id}: ${type} key ${e.key} does not exist on macOS`);
    const schemaValues = rangelist(key!);
    if (e.values && schemaValues) {
      const wrong = e.values.filter((v) => !schemaValues.includes(v));
      if (wrong.length) throw new Error(`${e.id}: values ${wrong.join(", ")} are not in Apple's list (${schemaValues.join(", ")})`);
    }
    const values = e.values ?? schemaValues ?? undefined;
    // Apple states some limits only in prose ("A profile can't grant access to the camera; it can only deny it"): a
    // capability whose text says so must not offer Allow.
    if (/can only deny/i.test(prose(key!, 0)) && values?.includes("Allow")) throw new Error(`${e.id}: Apple says a profile can only deny this, but the values allow it; list them in the mapping`);
    capabilities.push({
      id: e.id,
      kind,
      type,
      key: e.key,
      macos: s,
      requires: requires(kind, payloadMac, macs),
      ...(values && { values }),
      fact: e.fact,
      ...(e.gap && { gap: e.gap }),
    });
  }
  return { schema: SCHEMA, apple: { version, commit }, capabilities, payloads: Object.fromEntries(Object.entries(payloads).sort(([a], [b]) => (a < b ? -1 : 1))) };
}

const parts = (v: string) => v.split(".").map(Number);
/** a < b for macOS versions such as 15, 15.4, 27.0.1. */
export function before(a: string, b: string): boolean {
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return d < 0;
  }
  return false;
}

/** Whether a capability can be used on a Mac with this macOS version, and whether Apple has deprecated it there. */
export function availableOn(c: Pick<Capability, "macos">, macos: string): { available: boolean; deprecated: boolean } {
  const available = !before(macos, c.macos.introduced) && !(c.macos.removed && !before(macos, c.macos.removed));
  return { available, deprecated: available && !!c.macos.deprecated && !before(macos, c.macos.deprecated) };
}

export const toJson = (c: Capabilities): string => JSON.stringify(c, null, 2) + "\n";

/** What changed between two builds, in Markdown, for the pull request. Empty when nothing did. */
export function diff(old: Capabilities | null, now: Capabilities): string {
  const lines: string[] = [];
  const prev = new Map((old?.capabilities ?? []).map((c) => [c.id, c]));
  for (const c of now.capabilities) {
    const o = prev.get(c.id);
    if (!o) lines.push(`- **${c.id}** (\`${c.type}\` \`${c.key}\`): new, macOS ${c.macos.introduced}${c.macos.deprecated ? `, deprecated ${c.macos.deprecated}` : ""}`);
    else {
      const what: string[] = [];
      for (const f of ["introduced", "deprecated", "removed"] as const) if (o.macos[f] !== c.macos[f]) what.push(`${f} ${o.macos[f] ?? "-"} → ${c.macos[f] ?? "-"}`);
      if (JSON.stringify(o.values) !== JSON.stringify(c.values)) what.push(`values ${o.values?.join("/") ?? "-"} → ${c.values?.join("/") ?? "-"}`);
      if (JSON.stringify(o.requires) !== JSON.stringify(c.requires)) what.push(`requires ${JSON.stringify(o.requires)} → ${JSON.stringify(c.requires)}`);
      if (o.fact !== c.fact || o.gap !== c.gap) what.push("fact or gap changed in the mapping");
      if (what.length) lines.push(`- **${c.id}**: ${what.join("; ")}`);
    }
    prev.delete(c.id);
  }
  for (const id of prev.keys()) lines.push(`- **${id}**: no longer in the mapping`);
  const keyLines: string[] = [];
  for (const [type, p] of Object.entries(now.payloads)) {
    const o = old?.payloads[type];
    if (!o) continue;
    const added = p.keys.filter((k) => !o.keys.includes(k));
    const gone = o.keys.filter((k) => !p.keys.includes(k));
    const dep = p.deprecated_keys.filter((k) => !o.deprecated_keys.includes(k));
    for (const k of added) keyLines.push(`- \`${type}\` \`${k}\`: new on macOS`);
    for (const k of dep) keyLines.push(`- \`${type}\` \`${k}\`: deprecated`);
    for (const k of gone) keyLines.push(`- \`${type}\` \`${k}\`: gone from macOS`);
  }
  const out: string[] = [];
  if (lines.length) out.push("### Capabilities", "", ...lines, "");
  if (keyLines.length) out.push("### Keys in followed payloads", "", "Decide for each whether the mapping needs a line.", "", ...keyLines, "");
  return out.join("\n");
}

// ---------------------------------------------------------------------------------------------------------------

function arg(a: string[], name: string): string {
  const i = a.indexOf(name);
  return i >= 0 && a[i + 1] !== undefined ? a[i + 1] : "";
}

export const BRANCH = "mdm-capabilities/apple";
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;
const MAX_FILE = 2_000_000;

const github = (repo: string, token: string): Api => async (method, path, body, okStatus = []) => {
  const res = await fetch(`https://api.github.com/repos/${repo}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok && !okStatus.includes(res.status)) throw new Error(`${method} ${path}: HTTP ${res.status} ${await res.text()}`);
  return res.status === 204 ? null : ((await res.json().catch(() => null)) as any);
};

export function prBody(old: Capabilities | null, now: Capabilities, runUrl: string): string {
  const changes = diff(old, now);
  return [
    `Apple's MDM schemas ([apple/device-management](https://github.com/apple/device-management/tree/${now.apple.commit}), release ${now.apple.version}) differ from \`mdm-capabilities/capabilities.json\`${old ? ` (read from ${old.apple.version}, ${old.apple.commit.slice(0, 7)})` : ""}. This writes the file again from the schemas and \`mdm-capabilities/mapping.yaml\`.`,
    "",
    changes || "No capability or key changed: only the release Apple's schemas were read from.",
    "",
    `[Run log](${runUrl})`,
  ].join("\n");
}

/**
 * The new file on BRANCH: on top of its open pull request, or else a new commit on the default branch (a branch left by
 * a closed or merged pull request is moved). One commit through the API, so GitHub signs it; nothing of Apple's is run.
 */
async function openPr(api: Api, repo: string, base: string, data: string, now: Capabilities, runUrl: string): Promise<void> {
  const prs = await api("GET", `/pulls?state=open&head=${encodeURIComponent(`${repo.split("/")[0]}:${BRANCH}`)}`);
  const pr = Array.isArray(prs) && prs[0] ? (prs[0] as { number: number; html_url: string }) : null;
  const existing = (await api("GET", `/git/ref/heads/${encodeURIComponent(BRANCH)}`, undefined, [404]))?.object?.sha as string | undefined;
  const baseSha = (await api("GET", `/git/ref/heads/${encodeURIComponent(base)}`)).object.sha as string;
  const parent = pr && existing ? existing : baseSha;
  // What main holds, to describe the change against it.
  const f = await api("GET", `/contents/mdm-capabilities/capabilities.json?ref=${encodeURIComponent(base)}`, undefined, [404]);
  let old: Capabilities | null = null;
  if (f && typeof f.content === "string" && f.size <= MAX_FILE) {
    try {
      old = JSON.parse(Buffer.from(f.content, "base64").toString("utf8"));
    } catch {
      old = null;
    }
  }
  const parentTree = (await api("GET", `/git/commits/${parent}`)).tree.sha as string;
  const blob = await api("POST", "/git/blobs", { content: Buffer.from(data).toString("base64"), encoding: "base64" });
  const tree = await api("POST", "/git/trees", { base_tree: parentTree, tree: [{ path: "mdm-capabilities/capabilities.json", mode: "100644", type: "blob", sha: blob.sha }] });
  const commit = await api("POST", "/git/commits", { message: `MDM capabilities: Apple's schemas of ${now.apple.version}\n\nRead from apple/device-management ${now.apple.commit} by the MDM capabilities job.`, tree: tree.sha, parents: [parent] });
  if (existing) await api("PATCH", `/git/refs/heads/${BRANCH}`, { sha: commit.sha, force: !pr });
  else await api("POST", "/git/refs", { ref: `refs/heads/${BRANCH}`, sha: commit.sha });
  const body = prBody(old, now, runUrl);
  if (pr) {
    await api("POST", `/issues/${pr.number}/comments`, { body });
    console.log(`Updated ${pr.html_url}`);
  } else {
    const opened = await api("POST", "/pulls", { title: `MDM capabilities: Apple's schemas of ${now.apple.version}`, head: BRANCH, base, body, maintainer_can_modify: true });
    console.log(`Opened ${opened.html_url}`);
  }
  // Opened by the bot: its pull_request runs wait for approval and would fail at the merge (tools/bot-pr.ts).
  await checkBotPrs(api, [{ branch: BRANCH, sha: commit.sha }]);
}

async function main(): Promise<void> {
  const [cmd, ...a] = process.argv.slice(2);
  if (cmd === "build") {
    const mapping = readMapping(readFileSync(join(ROOT, "mdm-capabilities/mapping.yaml"), "utf8"));
    const out = build(arg(a, "--apple"), mapping, arg(a, "--commit"));
    const file = arg(a, "--out") || join(ROOT, "mdm-capabilities/capabilities.json");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, toJson(out));
    console.log(`${out.capabilities.length} capabilities from Apple's schemas of ${out.apple.version} (${out.apple.commit.slice(0, 7)})`);
    return;
  }
  if (cmd === "diff") {
    const read = (f: string): Capabilities | null => (f && existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : null);
    const now = read(arg(a, "--new"));
    if (!now) throw new Error("diff: --new is missing");
    process.stdout.write(diff(read(arg(a, "--old")), now));
    return;
  }
  if (cmd === "pr") {
    const repo = arg(a, "--repo");
    const token = process.env.GITHUB_TOKEN;
    if (!token || !REPO_RE.test(repo)) throw new Error("usage: pr --new <file> --repo <owner/name> --base main, with GITHUB_TOKEN");
    const data = readFileSync(arg(a, "--new"), "utf8");
    const now = JSON.parse(data) as Capabilities;
    if (now.schema !== SCHEMA) throw new Error("--new: not an MDM capabilities file");
    if (existsSync(join(ROOT, "mdm-capabilities/capabilities.json")) && readFileSync(join(ROOT, "mdm-capabilities/capabilities.json"), "utf8") === data) {
      console.log(`Nothing changed: the file on the default branch already holds Apple's schemas of ${now.apple.version}.`);
      return;
    }
    await openPr(github(repo, token), repo, arg(a, "--base") || "main", data, now, process.env.RUN_URL ?? "");
    return;
  }
  console.error("usage: node tools/mdm-capabilities.ts build --apple <dir> --commit <sha> [--out <file>] | diff --old <file> --new <file> | pr --new <file> --repo <owner/name>");
  process.exitCode = 2;
}

if (import.meta.main) await main();
