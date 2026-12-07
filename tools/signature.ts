// Checks one detached signature (oar.signature.v1) against the public catalog keys. Its own module without
// imports from the rest of tools/, so tools/check-signature.ts and tools/versions.ts can both use it without a cycle.
import { createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const ALGS = ["ecdsa-p256-sha256", "ml-dsa-65"] as const;
type Alg = (typeof ALGS)[number];
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function valid(alg: Alg, pem: string, data: Buffer, sig: Buffer): boolean {
  try {
    const key = createPublicKey(pem);
    if (alg === "ecdsa-p256-sha256") {
      if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") return false;
      return verify("sha256", data, { key, dsaEncoding: "der" }, sig);
    }
    if (key.asymmetricKeyType !== "ml-dsa-65") return false;
    return verify(null, data, key, sig);
  } catch {
    return false;
  }
}

/** Why `sigText` (an oar.signature.v1 file) does not prove `data` with one of `keys`; empty when it does. */
export function signatureFailures(data: Buffer, sigText: string, keys: unknown[]): string[] {
  const failures: string[] = [];
  const fail = (why: string) => failures.push(why);
  let env: unknown;
  try {
    env = JSON.parse(sigText);
  } catch {
    fail(`the .sig is not JSON`);
    return failures;
  }
  if (!isObject(env) || env.schema !== "oar.signature.v1") {
    fail(`the .sig is not oar.signature.v1`);
    return failures;
  }
  if (Object.keys(env).some((k) => k !== "schema" && k !== "signatures") || !Array.isArray(env.signatures)) {
    fail(`the .sig must have a schema and a list of signatures, nothing else`);
    return failures;
  }
  const entries: unknown[] = env.signatures;
  if (entries.length !== ALGS.length) fail(`needs exactly one signature per algorithm (${ALGS.join(", ")}), found ${entries.length} entries`);
  for (const e of entries) {
    if (!isObject(e) || !ALGS.includes(e.alg as Alg)) fail(`unexpected signature entry (${isObject(e) ? String(e.alg) : "not an object"})`);
  }
  for (const alg of ALGS) {
    const mine = entries.filter((e): e is Record<string, unknown> => isObject(e) && e.alg === alg);
    if (mine.length !== 1) {
      fail(`needs exactly one ${alg} signature, found ${mine.length}`);
      continue;
    }
    const { kid, sig } = mine[0]!;
    if (typeof kid !== "string" || typeof sig !== "string" || Object.keys(mine[0]!).some((k) => !["alg", "kid", "sig"].includes(k))) {
      fail(`the ${alg} entry must have alg, kid and sig, nothing else`);
      continue;
    }
    const known = keys.filter((k): k is Record<string, unknown> => isObject(k) && k.kid === kid && k.alg === alg);
    if (known.length !== 1 || typeof known[0]!.public_key_pem !== "string") {
      fail(`key ID ${kid} is not a known ${alg} key`);
      continue;
    }
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(sig) || !valid(alg, known[0]!.public_key_pem, data, Buffer.from(sig, "base64"))) fail(`the ${alg} signature (${kid}) is not valid`);
  }
  return failures;
}

/** The keys of an oar.catalog-keys.v1 file; throws when it is not one. */
export function loadKeys(keysFile = join(ROOT, "keys", "catalog-keys.json")): unknown[] {
  let doc: unknown;
  try {
    doc = JSON.parse(readFileSync(keysFile, "utf8"));
  } catch (e) {
    throw new Error(`${keysFile}: cannot be read (${(e as Error).message})`);
  }
  if (!isObject(doc) || doc.schema !== "oar.catalog-keys.v1" || !Array.isArray(doc.keys)) throw new Error(`${keysFile}: not an oar.catalog-keys.v1 file`);
  return doc.keys;
}

