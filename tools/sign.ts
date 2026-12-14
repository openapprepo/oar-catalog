// The catalog key: hybrid ECDSA P-256 + ML-DSA-65.
//
//   node tools/sign.ts keygen <key-dir>   makes the key pair (private files 0600) and <key-dir>/catalog-keys.json (public)
//   node tools/sign.ts keygen <key-dir> dev   the same, with "dev" in the key IDs (a throw-away key)
//   node tools/sign.ts sign <key-dir>     signs dist/catalog.json, dist/recipes.json and dist/mdm.json (.sig next to each) and copies catalog-keys.json;
//                                         also signs dist/versions.json when tools/versions.ts made one
//   node tools/sign.ts sign-icons <key-dir> <release-dir>   signs icons-manifest.json of an icon release (tools/icon-release.ts)
//
// The .sig file has the same form as every other signed file in OpenAppRepo (oar.signature.v1). Keep <key-dir> outside this repository.
import { createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { checkRelease, MANIFEST } from "./icon-release.ts";
import { checkMdmIn, MDM_FILE } from "./mdm.ts";
import { checkStatusIn, STATUS_FILE } from "./status.ts";
import { checkVersionsIn, VERSIONS_FILE } from "./versions.ts";

const ROOT = resolve(import.meta.dirname, "..");

interface KeyIndex {
  catalog: string;
  ecdsa: { kid: string; file: string };
  mldsa: { kid: string; file: string };
}

function rawMldsaB64(pem: string): string {
  const jwk = createPublicKey(pem).export({ format: "jwk" }) as { pub?: string };
  const raw = Buffer.from(jwk.pub!, "base64url");
  if (raw.length !== 1952) throw new Error("not an ML-DSA-65 public key");
  return raw.toString("base64");
}

export function keygen(dir: string, catalog = "oar", label = ""): void {
  if (existsSync(join(dir, "keys.json"))) throw new Error(`${dir} already has a catalog key; refusing to overwrite`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const ec = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const pq = generateKeyPairSync("ml-dsa-65");
  const index: KeyIndex = {
    catalog,
    ecdsa: { kid: `catalog-${catalog}-${label ? `${label}-` : ""}ec-${stamp}`, file: "catalog-ecdsa.key.pem" },
    mldsa: { kid: `catalog-${catalog}-${label ? `${label}-` : ""}mldsa-${stamp}`, file: "catalog-mldsa.key.pem" },
  };
  for (const [file, key] of [[index.ecdsa.file, ec.privateKey], [index.mldsa.file, pq.privateKey]] as const) {
    writeFileSync(join(dir, file), key.export({ type: "pkcs8", format: "pem" }) as string, { mode: 0o600 });
    chmodSync(join(dir, file), 0o600);
  }
  writeFileSync(join(dir, "keys.json"), JSON.stringify(index, null, 2) + "\n", { mode: 0o600 });
  const ecPem = ec.publicKey.export({ type: "spki", format: "pem" }) as string;
  const pqPem = pq.publicKey.export({ type: "spki", format: "pem" }) as string;
  const pub = {
    schema: "oar.catalog-keys.v1",
    catalog,
    keys: [
      { kid: index.ecdsa.kid, alg: "ecdsa-p256-sha256", public_key_pem: ecPem },
      { kid: index.mldsa.kid, alg: "ml-dsa-65", public_key_pem: pqPem, public_key_raw_b64: rawMldsaB64(pqPem) },
    ],
  };
  writeFileSync(join(dir, "catalog-keys.json"), JSON.stringify(pub, null, 2) + "\n");
  console.log(`catalog key for "${catalog}" in ${dir}; publish ${join(dir, "catalog-keys.json")}`);
}

/** The files of dist/ that carry a detached signature. All are always signed, with the same key. */
export const SIGNED_FILES = ["catalog.json", "recipes.json", MDM_FILE] as const;
/**
 * Signed when it is there (tools/versions.ts assemble writes it after the build). For now with the same key. When the
 * catalog key moves to Google Cloud KMS, versions.json should get a key of its own: it is renewed by a
 * scheduled job that reads vendor downloads, and that job must not be able to sign recipes.
 */
export const OPTIONAL_SIGNED_FILES = [VERSIONS_FILE, STATUS_FILE] as const;

function writeSignature(file: string, data: Buffer, index: KeyIndex, ec: KeyObject, pq: KeyObject): void {
  const sig = {
    schema: "oar.signature.v1",
    signatures: [
      { alg: "ecdsa-p256-sha256", kid: index.ecdsa.kid, sig: sign("sha256", data, { key: ec, dsaEncoding: "der" }).toString("base64") },
      { alg: "ml-dsa-65", kid: index.mldsa.kid, sig: sign(null, data, pq).toString("base64") },
    ],
  };
  writeFileSync(`${file}.sig`, JSON.stringify(sig, null, 2) + "\n");
}

/** Signs icons-manifest.json of an icon release, only after the whole release checks out (checkRelease). */
export function signIconRelease(dir: string, release: string): void {
  const index = JSON.parse(readFileSync(join(dir, "keys.json"), "utf8")) as KeyIndex;
  const manifest = checkRelease(release);
  if (manifest.catalog !== index.catalog) throw new Error(`${MANIFEST} is for "${manifest.catalog}", the key for "${index.catalog}"`);
  const file = join(release, MANIFEST);
  writeSignature(file, readFileSync(file), index, createPrivateKey(readFileSync(join(dir, index.ecdsa.file))), createPrivateKey(readFileSync(join(dir, index.mldsa.file))));
  console.log(`${MANIFEST}.sig written`);
}

export function signCatalog(dir: string, dist = join(ROOT, "dist")): void {
  const index = JSON.parse(readFileSync(join(dir, "keys.json"), "utf8")) as KeyIndex;
  const ec = createPrivateKey(readFileSync(join(dir, index.ecdsa.file)));
  const pq = createPrivateKey(readFileSync(join(dir, index.mldsa.file)));
  // Nothing but a checked mdm.json is ever signed: one checked entry per recipe of this same build, nothing else.
  checkMdmIn(dist);
  // Nothing but a checked versions file is ever signed: versions of extract recipes of this same build, nothing else.
  const versions = existsSync(join(dist, VERSIONS_FILE));
  if (versions) checkVersionsIn(dist, { sameBuild: true });
  // status.json only with versions.json: the two are one build.
  const status = versions && existsSync(join(dist, STATUS_FILE));
  if (status) checkStatusIn(dist, { sameBuild: true });
  for (const name of [...SIGNED_FILES, ...(versions ? [VERSIONS_FILE] : []), ...(status ? [STATUS_FILE] : [])]) {
    const file = join(dist, name);
    const data = readFileSync(file);
    const catalog = (JSON.parse(data.toString("utf8")) as { catalog: string }).catalog;
    if (catalog !== index.catalog) throw new Error(`dist/${name} is for "${catalog}", the key for "${index.catalog}"`);
    writeSignature(file, data, index, ec, pq);
    console.log(`dist/${name}.sig written`);
  }
  copyFileSync(join(dir, "catalog-keys.json"), join(dist, "catalog-keys.json"));
}

if (import.meta.main) {
  const [cmd, dir, label] = process.argv.slice(2);
  if (!dir || (cmd !== "keygen" && cmd !== "sign" && cmd !== "sign-icons") || (cmd === "sign-icons" && !label)) {
    console.error("usage: node tools/sign.ts keygen|sign <key-dir> | sign-icons <key-dir> <release-dir>");
    process.exit(2);
  }
  if (cmd === "keygen") keygen(resolve(dir), "oar", label ?? "");
  else if (cmd === "sign-icons") signIconRelease(resolve(dir), resolve(label));
  else signCatalog(resolve(dir));
}
