// The icon release: every icon of the catalog in two zips plus a signed manifest, as the assets of a GitHub release
// `icons-YYYYMMDD-HHMMSS` (.github/workflows/icons.yml). For mirrors, for clients that ship icons inside their own build, and
// for clients that fetch one icon with an HTTP Range request into a zip instead of downloading it from the site.
//
//   node tools/icon-release.ts build <out-dir> <tag>        from dist/ (after npm run build): the zips and icons-manifest.json
//   node tools/icon-release.ts unchanged <out-dir> <previous-manifest>   exit 0 when the icons are the same as before
//   node tools/icon-release.ts verify <out-dir>           the whole release, and the manifest's signature with keys/catalog-keys.json
//
// The zips are reproducible: method stored (no compression; AVIF is compressed already, and nothing can expand), entries
// sorted by name, a fixed date (1980-01-01 00:00), no extra fields, no directories. The bytes of each icon therefore
// lie in one piece in the zip, and the manifest says where: per icon `id`, `size`, `sha256`, `offset` (the first byte of
// its data, past the zip's local header) and `length`. A reader never has to parse the zip. The SHA-256 of each icon in
// the signed catalog.json stays the one source of trust: a wrong offset only gives bytes with a wrong hash.
// tools/sign.ts signs icons-manifest.json, after checkRelease, with the catalog key.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { crc32 } from "node:zlib";
import { checkIcon, MAX_ICON_BYTES, type IconSize } from "./icon-check.ts";
import { loadKeys, signatureFailures } from "./signature.ts";

const ROOT = resolve(import.meta.dirname, "..");
export const MANIFEST = "icons-manifest.json";
export const MANIFEST_SCHEMA = "oar.icons-manifest.v1";
export const SIZES: readonly IconSize[] = [128, 512];
export const zipName = (size: IconSize) => `all-icons-${size}.zip`;
const DOS_DATE = 0x0021; // 1980-01-01
const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const TAG = /^icons-\d{8}-\d{6}$/;

export interface ManifestIcon { id: string; size: IconSize; sha256: string; offset: number; length: number }
export interface Manifest {
  schema: string;
  catalog: string;
  tag: string;
  generated_at: string;
  packs: { size: IconSize; file: string; bytes: number; sha256: string }[];
  icons: ManifestIcon[];
}

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

/** A zip of stored entries, in the given order, and where the data of each entry starts. */
export function storedZip(entries: { name: string; data: Buffer }[]): { zip: Buffer; offsets: number[] } {
  if (entries.length > 0xffff) throw new Error("too many entries for a zip without zip64");
  const parts: Buffer[] = [], central: Buffer[] = [], offsets: number[] = [];
  let at = 0;
  for (const { name, data } of entries) {
    const nameBytes = Buffer.from(name, "ascii");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(10, 4); // version needed
    local.writeUInt16LE(0, 6); // flags
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt16LE(0, 10); // time
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    const header = at;
    parts.push(local, nameBytes, data);
    offsets.push(at + 30 + nameBytes.length);
    at += 30 + nameBytes.length + data.length;
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4); // version made by
    entry.writeUInt16LE(10, 6);
    entry.writeUInt16LE(0, 8);
    entry.writeUInt16LE(0, 10);
    entry.writeUInt16LE(0, 12);
    entry.writeUInt16LE(DOS_DATE, 14);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt32LE(header, 42);
    central.push(entry, nameBytes);
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(at, 16);
  const zip = Buffer.concat([...parts, cd, end]);
  if (zip.length > 0xffffffff) throw new Error("zip over 4 GB");
  return { zip, offsets };
}

/** Builds the release from dist/ into `out`: every icon of catalog.json, checked again and matched to its hash there. */
export function buildRelease(out: string, tag: string, dist = join(ROOT, "dist"), now = new Date()): Manifest {
  if (!TAG.test(tag)) throw new Error(`tag ${tag} is not icons-YYYYMMDD-HHMMSS`);
  const catalog = JSON.parse(readFileSync(join(dist, "catalog.json"), "utf8")) as {
    catalog: string;
    apps: { id: string; icon: Record<string, string | number> }[];
  };
  mkdirSync(out, { recursive: true });
  const manifest: Manifest = {
    schema: MANIFEST_SCHEMA,
    catalog: catalog.catalog,
    tag,
    generated_at: now.toISOString().replace(/\.\d{3}Z$/, "Z"),
    packs: [],
    icons: [],
  };
  for (const size of SIZES) {
    const apps = [...catalog.apps].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const entries = apps.map((app) => {
      if (!ID.test(app.id)) throw new Error(`bad app id ${app.id}`);
      const path = app.icon[`avif_${size}`];
      if (path !== `icons/${app.id}-${size}.avif`) throw new Error(`${app.id}: no ${size} px icon in catalog.json`);
      const data = readFileSync(join(dist, path));
      checkIcon(data, size, path);
      if (sha256(data) !== app.icon[`sha256_${size}`] || data.length !== app.icon[`bytes_${size}`]) {
        throw new Error(`${path} is not the icon catalog.json names`);
      }
      return { id: app.id, name: `${app.id}-${size}.avif`, data };
    });
    const { zip, offsets } = storedZip(entries);
    writeFileSync(join(out, zipName(size)), zip);
    manifest.packs.push({ size, file: zipName(size), bytes: zip.length, sha256: sha256(zip) });
    entries.forEach((e, i) => manifest.icons.push({ id: e.id, size, sha256: sha256(e.data), offset: offsets[i], length: e.data.length }));
  }
  writeFileSync(join(out, MANIFEST), JSON.stringify(manifest, null, 2) + "\n");
  checkRelease(out);
  return manifest;
}

/**
 * Reads `out` as a client would: the manifest's form, each zip's size and SHA-256, and each icon's bytes at its
 * offset (hash, size limit, structure). Nothing else may be in the folder. Returns the manifest.
 */
export function checkRelease(out: string): Manifest {
  const manifest = JSON.parse(readFileSync(join(out, MANIFEST), "utf8")) as Manifest;
  if (manifest.schema !== MANIFEST_SCHEMA || !TAG.test(manifest.tag) || typeof manifest.catalog !== "string") {
    throw new Error(`${MANIFEST} is not an ${MANIFEST_SCHEMA}`);
  }
  const files = new Set(readdirSync(out).filter((f) => !f.endsWith(".sig")));
  const expected = new Set([MANIFEST, ...SIZES.map(zipName)]);
  if (files.size !== expected.size || [...files].some((f) => !expected.has(f))) throw new Error(`${out} holds other files than the release`);
  const zips = new Map<IconSize, Buffer>();
  for (const size of SIZES) {
    const packs = manifest.packs.filter((p) => p.size === size);
    const zip = readFileSync(join(out, zipName(size)));
    if (packs.length !== 1 || packs[0].file !== zipName(size) || packs[0].bytes !== zip.length || packs[0].sha256 !== sha256(zip)) {
      throw new Error(`${zipName(size)} is not the one the manifest names`);
    }
    zips.set(size, zip);
  }
  const seen = new Set<string>();
  for (const icon of manifest.icons) {
    const zip = zips.get(icon.size);
    const key = `${icon.id}-${icon.size}`;
    if (!zip || !ID.test(icon.id) || seen.has(key)) throw new Error(`bad manifest entry ${key}`);
    seen.add(key);
    if (!Number.isInteger(icon.offset) || !Number.isInteger(icon.length) || icon.offset < 0 || icon.length < 1
      || icon.length > MAX_ICON_BYTES[icon.size] || icon.offset + icon.length > zip.length) {
      throw new Error(`${key}: offset or length out of range`);
    }
    const data = zip.subarray(icon.offset, icon.offset + icon.length);
    if (sha256(data) !== icon.sha256) throw new Error(`${key}: the bytes at its offset are not the icon`);
    checkIcon(data, icon.size, key);
  }
  for (const size of SIZES) {
    if (manifest.icons.filter((i) => i.size === size).length !== manifest.icons.filter((i) => i.size === SIZES[0]).length) {
      throw new Error("the packs do not hold the same apps");
    }
  }
  return manifest;
}

/** True when `previous` (another release's manifest) names exactly the same icons: no new release needed. */
export function sameIcons(current: Manifest, previous: unknown): boolean {
  const list = (m: unknown) => {
    const icons = (m as Manifest | null)?.icons;
    return Array.isArray(icons) ? icons.map((i) => `${i.size} ${i.id} ${i.sha256}`).sort().join("\n") : null;
  };
  return list(previous) !== null && list(current) === list(previous);
}

if (import.meta.main) {
  const [cmd, out, arg] = process.argv.slice(2);
  if (cmd === "build" && out && arg) {
    const m = buildRelease(resolve(out), arg);
    console.log(`${m.tag}: ${m.icons.length} icons, ${m.packs.map((p) => `${p.file} ${p.bytes} bytes`).join(", ")}`);
  } else if (cmd === "unchanged" && out && arg) {
    let previous: unknown = null;
    if (existsSync(arg)) {
      try { previous = JSON.parse(readFileSync(arg, "utf8")); } catch { previous = null; }
    }
    process.exit(sameIcons(checkRelease(resolve(out)), previous) ? 0 : 1);
  } else if (cmd === "verify" && out) {
    const m = checkRelease(resolve(out));
    const failures = signatureFailures(readFileSync(join(out, MANIFEST)), readFileSync(join(out, `${MANIFEST}.sig`), "utf8"), loadKeys());
    if (failures.length) {
      console.error(`not trusted: ${MANIFEST}: ${failures.join("; ")}`);
      process.exit(1);
    }
    console.log(`${m.tag}: release and signature check out`);
  } else {
    console.error("usage: node tools/icon-release.ts build <out-dir> <tag> | unchanged <out-dir> <previous-manifest> | verify <out-dir>");
    process.exit(2);
  }
}
