// Checks an app icon without decoding it: the file must be exactly the kind of AVIF that tools/icon.swift writes.
// Only the box structure is read, never the pixels. No image decoder runs here, so this check is safe to run on any
// file, on any runner, before anything else touches it.
//
// What passes: an AVIF still image (no sequence, no grid) of exactly size×size pixels, one AV1 image with at most one
// AV1 alpha plane, a CICP colour description (no ICC profile), no rotation, no Exif, XMP or any other item, and
// every byte of the file accounted for by the boxes. Anything else is refused, also when a decoder would accept it.
// The list of allowed boxes is what Apple's AVIF encoder writes on macOS 27; a later encoder that writes more gets
// refused here until this list is widened on purpose.

/** Largest accepted file per icon size. The largest icon in the catalog is about half of this. */
export const MAX_ICON_BYTES: Record<IconSize, number> = { 512: 64 * 1024, 128: 16 * 1024 };
export type IconSize = 512 | 128;

export class IconError extends Error {}

const ALPHA_URNS = new Set(["urn:mpeg:mpegB:cicp:systems:auxiliary:alpha", "urn:mpeg:hevc:2015:auxid:1"]);
const BRANDS = new Set(["avif", "mif1", "miaf", "MiPr", "MA1A", "MA1B"]);
const META_CHILDREN = new Set(["hdlr", "dinf", "pitm", "iinf", "iref", "iprp", "iloc"]);
const PROPERTIES = new Set(["av1C", "ispe", "pixi", "colr", "clli", "irot", "auxC", "pasp"]);

interface Box {
  type: string;
  start: number;
  /** First byte after the header (and after version and flags for a full box, see `full`). */
  body: number;
  end: number;
}

/** Reads the boxes between `start` and `end`; they must fill that range exactly. */
function boxes(b: Buffer, start: number, end: number, where: string): Box[] {
  const out: Box[] = [];
  let p = start;
  while (p < end) {
    if (end - p < 8) throw new IconError(`${where}: truncated box header`);
    let size = b.readUInt32BE(p);
    const type = b.toString("latin1", p + 4, p + 8);
    let header = 8;
    // Size 1 means a 64-bit size follows; Apple's encoder writes mdat that way. Size 0 ("to the end of the file")
    // is refused.
    if (size === 1) {
      if (end - p < 16) throw new IconError(`${where}: truncated box header`);
      const large = b.readBigUInt64BE(p + 8);
      size = large > BigInt(end - p) ? end - p + 1 : Number(large);
      header = 16;
    }
    if (size < header || p + size > end) throw new IconError(`${where}: box ${JSON.stringify(type)} has a bad size`);
    if (!/^[A-Za-z0-9 ]{4}$/.test(type)) throw new IconError(`${where}: box type ${JSON.stringify(type)} is not printable`);
    out.push({ type, start: p, body: p + header, end: p + size });
    p += size;
  }
  return out;
}

/** Version and flags of a full box; moves `body` past them. */
function full(b: Buffer, box: Box, versions: number[]): number {
  if (box.end - box.body < 4) throw new IconError(`${box.type}: truncated`);
  const version = b[box.body]!;
  if (!versions.includes(version)) throw new IconError(`${box.type}: version ${version} is not accepted`);
  box.body += 4;
  return version;
}

function one(list: Box[], type: string, where: string): Box {
  const found = list.filter((x) => x.type === type);
  if (found.length !== 1) throw new IconError(`${where}: needs exactly one ${type} box, has ${found.length}`);
  return found[0]!;
}

/** A reader that never reads past `end`. */
function cursor(b: Buffer, start: number, end: number, where: string) {
  let p = start;
  const need = (n: number) => {
    if (p + n > end) throw new IconError(`${where}: truncated`);
  };
  return {
    get pos() {
      return p;
    },
    u8: () => (need(1), b[p++]!),
    u16: () => (need(2), (p += 2), b.readUInt16BE(p - 2)),
    u32: () => (need(4), (p += 4), b.readUInt32BE(p - 4)),
    uint(bytes: number): number {
      if (bytes === 0) return 0;
      if (bytes === 4) return this.u32();
      if (bytes === 8) {
        need(8);
        const v = b.readBigUInt64BE(p);
        p += 8;
        if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new IconError(`${where}: value too large`);
        return Number(v);
      }
      throw new IconError(`${where}: field size ${bytes} is not accepted`);
    },
    cstring(): string {
      const z = b.indexOf(0, p);
      if (z < 0 || z >= end) throw new IconError(`${where}: unterminated string`);
      const s = b.toString("latin1", p, z);
      p = z + 1;
      return s;
    },
    done: () => p === end,
  };
}

/** Throws an IconError unless `data` is an AVIF icon of `size`×`size` pixels as tools/icon.swift writes it. */
export function checkIcon(data: Buffer, size: IconSize, name = `${size} px icon`): void {
  const fail = (why: string): never => {
    throw new IconError(`${name}: ${why}`);
  };
  try {
    if (data.length > MAX_ICON_BYTES[size]) fail(`${data.length} bytes, at most ${MAX_ICON_BYTES[size]} allowed`);
    const top = boxes(data, 0, data.length, "file");
    if (top.map((x) => x.type).join(",") !== "ftyp,meta,mdat") fail(`top-level boxes are ${top.map((x) => x.type).join(",")}, expected ftyp,meta,mdat`);
    const [ftyp, meta, mdat] = top as [Box, Box, Box];

    // ftyp: an AVIF still image. "avis" (an image sequence) and anything unknown is refused.
    if ((ftyp.end - ftyp.body) % 4 !== 0 || ftyp.end - ftyp.body < 8) fail("ftyp has a bad size");
    if (data.toString("latin1", ftyp.body, ftyp.body + 4) !== "avif") fail("major brand is not avif");
    for (let p = ftyp.body + 8; p < ftyp.end; p += 4) {
      const brand = data.toString("latin1", p, p + 4);
      if (!BRANDS.has(brand)) fail(`brand ${JSON.stringify(brand)} is not accepted`);
    }

    full(data, meta, [0]);
    const kids = boxes(data, meta.body, meta.end, "meta");
    for (const k of kids) if (!META_CHILDREN.has(k.type)) fail(`meta holds a ${k.type} box`);
    for (const t of META_CHILDREN) if (kids.filter((k) => k.type === t).length > 1) fail(`meta holds more than one ${t} box`);

    const hdlr = one(kids, "hdlr", "meta");
    full(data, hdlr, [0]);
    if (hdlr.end - hdlr.body < 8 || data.toString("latin1", hdlr.body + 4, hdlr.body + 8) !== "pict") fail("handler is not pict");

    const pitm = one(kids, "pitm", "meta");
    full(data, pitm, [0]);
    const pc = cursor(data, pitm.body, pitm.end, "pitm");
    const primary = pc.u16();
    if (!pc.done()) fail("pitm has trailing bytes");

    // iinf: one or two items, both AV1 images (the picture and its alpha). No Exif, no XMP (mime), nothing else.
    const iinf = one(kids, "iinf", "meta");
    const iv = full(data, iinf, [0, 1]);
    const ic = cursor(data, iinf.body, iinf.end, "iinf");
    const count = iv === 0 ? ic.u16() : ic.u32();
    if (count < 1 || count > 2) fail(`${count} items, expected 1 or 2`);
    const entries = boxes(data, ic.pos, iinf.end, "iinf");
    if (entries.length !== count || entries.some((e) => e.type !== "infe")) fail("iinf does not hold exactly its item entries");
    const items = new Set<number>();
    for (const e of entries) {
      full(data, e, [2]);
      const c = cursor(data, e.body, e.end, "infe");
      const id = c.u16();
      if (c.u16() !== 0) fail("a protected item");
      const type = data.toString("latin1", c.pos, c.pos + 4);
      c.u32();
      c.cstring();
      if (!c.done()) fail("infe has trailing bytes");
      if (type !== "av01") fail(`item ${id} is of type ${JSON.stringify(type)}, only av01 is accepted`);
      if (items.has(id)) fail(`item ${id} appears twice`);
      items.add(id);
    }
    if (!items.has(primary)) fail("the primary item is not an image");
    const alpha = [...items].find((id) => id !== primary);

    // iref: only "this item is the alpha plane of the primary image".
    const iref = kids.find((k) => k.type === "iref");
    if (alpha !== undefined) {
      if (!iref) fail("a second item that is not marked as alpha");
      full(data, iref!, [0]);
      const refs = boxes(data, iref!.body, iref!.end, "iref");
      if (refs.length !== 1 || refs[0]!.type !== "auxl") fail("iref holds more than one auxl reference");
      const rc = cursor(data, refs[0]!.body, refs[0]!.end, "auxl");
      if (rc.u16() !== alpha || rc.u16() !== 1 || rc.u16() !== primary || !rc.done()) fail("auxl does not link the alpha plane to the primary image");
    } else if (iref) fail("iref without an alpha plane");

    // iprp: the properties and which item has which.
    const iprp = one(kids, "iprp", "meta");
    const iprpKids = boxes(data, iprp.body, iprp.end, "iprp");
    if (iprpKids.map((x) => x.type).join(",") !== "ipco,ipma") fail("iprp does not hold exactly ipco and ipma");
    const props = boxes(data, iprpKids[0]!.body, iprpKids[0]!.end, "ipco");
    for (const p of props) {
      if (!PROPERTIES.has(p.type)) fail(`property ${p.type} is not accepted`);
      const len = p.end - p.body;
      if (p.type === "ispe") {
        full(data, p, [0]);
        if (p.end - p.body !== 8 || data.readUInt32BE(p.body) !== size || data.readUInt32BE(p.body + 4) !== size) fail(`not ${size}x${size} pixels`);
      }
      if (p.type === "colr" && (len !== 11 || data.toString("latin1", p.body, p.body + 4) !== "nclx")) fail("colour is not a CICP (nclx) description; ICC profiles are not accepted");
      if (p.type === "irot" && (len !== 1 || (data[p.body]! & 3) !== 0)) fail("the image is rotated");
      if (p.type === "auxC") {
        full(data, p, [0]);
        const urn = cursor(data, p.body, p.end, "auxC").cstring();
        if (!ALPHA_URNS.has(urn)) fail(`auxiliary image ${JSON.stringify(urn)} is not an alpha plane`);
      }
      if (p.type === "av1C" && (len < 4 || data[p.body] !== 0x81)) fail("av1C is not an AV1 configuration");
    }
    const ipma = iprpKids[1]!;
    const flags = data[ipma.body + 3] ?? 0;
    full(data, ipma, [0, 1]);
    if (flags > 1) fail("ipma has unknown flags");
    const mc = cursor(data, ipma.body, ipma.end, "ipma");
    const mapped = new Map<number, string[]>();
    const entryCount = mc.u32();
    if (entryCount !== items.size) fail("ipma does not describe every item");
    for (let i = 0; i < entryCount; i++) {
      const id = mc.u16();
      if (!items.has(id) || mapped.has(id)) fail(`ipma names item ${id}`);
      const n = mc.u8();
      const types: string[] = [];
      for (let j = 0; j < n; j++) {
        const index = flags & 1 ? mc.u16() & 0x7fff : mc.u8() & 0x7f;
        if (index < 1 || index > props.length) fail(`ipma points at property ${index}`);
        types.push(props[index - 1]!.type);
      }
      mapped.set(id, types);
    }
    if (!mc.done()) fail("ipma has trailing bytes");
    for (const id of items) {
      const t = mapped.get(id)!;
      for (const need of ["av1C", "ispe"]) if (t.filter((x) => x === need).length !== 1) fail(`item ${id} needs exactly one ${need}`);
      if ((id === alpha) !== t.includes("auxC")) fail(id === alpha ? "the alpha plane is not marked as alpha" : "the primary image is marked as auxiliary");
    }

    // iloc: each item is one stretch of bytes inside mdat. No data in other files, no construction from other items.
    const iloc = one(kids, "iloc", "meta");
    const lv = full(data, iloc, [0, 1, 2]);
    const lc = cursor(data, iloc.body, iloc.end, "iloc");
    const s1 = lc.u8();
    const s2 = lc.u8();
    const [offsetSize, lengthSize, baseSize, indexSize] = [s1 >> 4, s1 & 15, s2 >> 4, lv > 0 ? s2 & 15 : 0];
    const located = lv < 2 ? lc.u16() : lc.u32();
    if (located !== items.size) fail("iloc does not locate every item exactly once");
    const seen = new Set<number>();
    for (let i = 0; i < located; i++) {
      const id = lv < 2 ? lc.u16() : lc.u32();
      if (!items.has(id) || seen.has(id)) fail(`iloc names item ${id}`);
      seen.add(id);
      if (lv > 0 && (lc.u16() & 15) !== 0) fail("an item is not stored in the file itself");
      if (lc.u16() !== 0) fail("an item refers to another file");
      const base = lc.uint(baseSize);
      if (lc.u16() !== 1) fail("an item is not one stretch of bytes");
      lc.uint(indexSize);
      const offset = base + lc.uint(offsetSize);
      const length = lc.uint(lengthSize);
      if (length === 0 || offset < mdat.body || offset + length > mdat.end) fail(`item ${id} lies outside mdat`);
    }
    if (!lc.done()) fail("iloc has trailing bytes");
  } catch (e) {
    if (e instanceof IconError) throw e.message.startsWith(`${name}:`) ? e : new IconError(`${name}: ${e.message}`);
    throw new IconError(`${name}: ${(e as Error).message}`);
  }
}
