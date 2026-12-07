// The icon check accepts what tools/icon.swift writes and refuses everything else: other formats, other sizes, extra
// items such as Exif, ICC profiles, rotation, image sequences and data outside the file.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { checkIcon, IconError, MAX_ICON_BYTES } from "./icon-check.ts";

const FIXTURES = join(resolve(import.meta.dirname), "fixtures");
const icon = (size: 512 | 128) => readFileSync(join(FIXTURES, `icon-${size}.avif`));
/** A copy of the 512 icon with `from` replaced by `to` (same length) at its first occurrence. */
const patched = (from: string, to: string) => {
  const b = Buffer.from(icon(512));
  const at = b.indexOf(from, 0, "latin1");
  assert.ok(at >= 0, `${from} not found`);
  b.write(to, at, "latin1");
  return b;
};
const refused = (data: Buffer, why: RegExp, size: 512 | 128 = 512) => assert.throws(() => checkIcon(data, size), (e: unknown) => e instanceof IconError && why.test(e.message));

test("the AVIF that icon.swift writes passes, at its own size only", () => {
  checkIcon(icon(512), 512);
  checkIcon(icon(128), 128);
  refused(icon(128), /not 512x512/);
  refused(icon(512), /not 128x128/, 128);
});

test("other formats and broken files are refused before anything else", () => {
  refused(Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"), /top-level boxes|bad size|truncated/);
  refused(Buffer.alloc(0), /top-level boxes/);
  refused(icon(512).subarray(0, 600), /bad size|truncated/);
  refused(Buffer.concat([icon(512), Buffer.from("0000000866726565", "hex")]), /top-level boxes are ftyp,meta,mdat,free/);
  refused(Buffer.alloc(MAX_ICON_BYTES[128] + 1), /at most/, 128);
});

test("an image sequence, an ICC profile, a rotation or an extra item is refused", () => {
  refused(patched("avif", "avis"), /major brand/);
  refused(patched("MiPr", "msf1"), /brand "msf1"/);
  refused(patched("nclx", "prof"), /ICC profiles/);
  refused(patched("pict", "vide"), /handler/);
  const b = Buffer.from(icon(512));
  const second = b.indexOf("av01", b.indexOf("av01", 0, "latin1") + 4, "latin1");
  b.write("Exif", second, "latin1");
  refused(b, /type "Exif"/);
  const r = Buffer.from(icon(512));
  const irot = r.indexOf("irot", 0, "latin1");
  r[irot + 4] = 1;
  refused(r, /rotated/);
});

test("an item that points outside the image data is refused", () => {
  const b = Buffer.from(icon(512));
  const iloc = b.indexOf("iloc", 0, "latin1");
  // iloc v0, sizes 0x44: offset and length are 4 bytes; the first extent offset follows the item header.
  assert.equal(b[iloc + 4], 0);
  const firstOffset = iloc + 4 + 4 + 2 + 2 + 2 + 2 + 2;
  b.writeUInt32BE(b.length + 100, firstOffset);
  refused(b, /outside mdat/);
});
