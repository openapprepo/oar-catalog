// The icon release: reproducible stored zips whose icons a reader finds at the offsets the manifest gives, and a check
// that refuses anything that does not match.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { buildRelease, checkRelease, MANIFEST, sameIcons, storedZip, type Manifest } from "./icon-release.ts";

const FIXTURES = join(resolve(import.meta.dirname), "fixtures");
const icon = (size: 512 | 128) => readFileSync(join(FIXTURES, `icon-${size}.avif`));
const sha256 = (d: Buffer) => createHash("sha256").update(d).digest("hex");

/** A dist/ with catalog.json and the icons of two apps that share the test icons. */
function dist(): string {
  const dir = mkdtempSync(join(tmpdir(), "icon-release-"));
  mkdirSync(join(dir, "icons"));
  const apps = ["zeta", "alpha"].map((id) => {
    const iconEntry: Record<string, string | number> = {};
    for (const size of [512, 128] as const) {
      writeFileSync(join(dir, "icons", `${id}-${size}.avif`), icon(size));
      iconEntry[`avif_${size}`] = `icons/${id}-${size}.avif`;
      iconEntry[`sha256_${size}`] = sha256(icon(size));
      iconEntry[`bytes_${size}`] = icon(size).length;
    }
    return { id, icon: iconEntry };
  });
  writeFileSync(join(dir, "catalog.json"), JSON.stringify({ schema: "oar.catalog.v1", catalog: "oar", apps }));
  return dir;
}

test("every icon lies at its offset in a stored zip that unzip accepts", () => {
  const d = dist();
  try {
    const m = buildRelease(join(d, "out"), "icons-20261207-101500", d, new Date(0));
    assert.deepEqual(m.icons.map((i) => `${i.size} ${i.id}`), ["128 alpha", "128 zeta", "512 alpha", "512 zeta"]);
    for (const i of m.icons) {
      const zip = readFileSync(join(d, "out", `all-icons-${i.size}.zip`));
      assert.deepEqual(zip.subarray(i.offset, i.offset + i.length), icon(i.size as 512 | 128));
    }
    execFileSync("unzip", ["-tq", join(d, "out", "all-icons-128.zip")]);
  } finally { rmSync(d, { recursive: true }); }
});

test("the release is reproducible", () => {
  const d = dist();
  try {
    buildRelease(join(d, "a"), "icons-20261207-101500", d, new Date(0));
    buildRelease(join(d, "b"), "icons-20261207-101500", d, new Date(0));
    for (const f of [MANIFEST, "all-icons-128.zip", "all-icons-512.zip"]) assert.deepEqual(readFileSync(join(d, "a", f)), readFileSync(join(d, "b", f)));
  } finally { rmSync(d, { recursive: true }); }
});

test("an icon that is not the one catalog.json names stops the build", () => {
  const d = dist();
  try {
    writeFileSync(join(d, "icons", "alpha-128.avif"), icon(512));
    assert.throws(() => buildRelease(join(d, "out"), "icons-20261207-101500", d), /not 128x128|not the icon/);
    assert.throws(() => buildRelease(join(d, "out2"), "icons-20261207", d), /icons-YYYYMMDD-HHMMSS/);
  } finally { rmSync(d, { recursive: true }); }
});

test("the check refuses a changed zip, a wrong offset and stray files", () => {
  const d = dist();
  try {
    const out = join(d, "out");
    buildRelease(out, "icons-20261207-101500", d, new Date(0));
    const manifest = JSON.parse(readFileSync(join(out, MANIFEST), "utf8")) as Manifest;
    const shifted = structuredClone(manifest);
    shifted.icons[0].offset += 1;
    writeFileSync(join(out, MANIFEST), JSON.stringify(shifted));
    assert.throws(() => checkRelease(out), /not the icon/);
    writeFileSync(join(out, MANIFEST), JSON.stringify(manifest));
    const zip = readFileSync(join(out, "all-icons-128.zip"));
    zip[0] ^= 1;
    writeFileSync(join(out, "all-icons-128.zip"), zip);
    assert.throws(() => checkRelease(out), /not the one the manifest names/);
    zip[0] ^= 1;
    writeFileSync(join(out, "all-icons-128.zip"), zip);
    checkRelease(out);
    writeFileSync(join(out, "extra.txt"), "x");
    assert.throws(() => checkRelease(out), /other files/);
  } finally { rmSync(d, { recursive: true }); }
});

test("a release is only needed when the icons changed", () => {
  const d = dist();
  try {
    const m = buildRelease(join(d, "out"), "icons-20261207-101500", d, new Date(0));
    const later = structuredClone(m);
    later.tag = "icons-20261208-090000";
    later.generated_at = "2026-12-08T00:00:00Z";
    assert.ok(sameIcons(later, m));
    later.icons[0].sha256 = "0".repeat(64);
    assert.ok(!sameIcons(later, m));
    assert.ok(!sameIcons(m, null));
    assert.ok(!sameIcons(m, { icons: "no" }));
  } finally { rmSync(d, { recursive: true }); }
});

test("storedZip refuses what a plain zip cannot hold", () => {
  assert.throws(() => storedZip(Array.from({ length: 0x10000 }, (_, i) => ({ name: `${i}`, data: Buffer.alloc(0) }))), /zip64/);
});
