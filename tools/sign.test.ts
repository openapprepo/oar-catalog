// What is published: a build writes catalog.json, recipes.json and mdm.json with the same sequence and expiry, signing
// covers all three (and versions.json when it was assembled), and the signature check refuses anything a reader must refuse. Every test makes its own throw-away key in a
// temporary directory; the real catalog key is never used here.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { build } from "./build.ts";
import { checkSignatures, signedFilesIn } from "./check-signature.ts";
import { checkMdmIn } from "./mdm.ts";
import { checkRecipe } from "./recipe.ts";
import { keygen, OPTIONAL_SIGNED_FILES, SIGNED_FILES, signCatalog } from "./sign.ts";
import { assemble } from "./versions.ts";

const ROOT = resolve(import.meta.dirname, "..");

/** A fresh build, signed with a fresh key. */
function signedDist(label = "test"): { dist: string; keyDir: string; keysFile: string } {
  const tmp = mkdtempSync(join(tmpdir(), "oar-sign-"));
  const dist = join(tmp, "dist");
  const keyDir = join(tmp, "key");
  build({ dist });
  keygen(keyDir, "oar", label);
  signCatalog(keyDir, dist);
  return { dist, keyDir, keysFile: join(keyDir, "catalog-keys.json") };
}

const readSig = (dist: string, name: string) => JSON.parse(readFileSync(join(dist, `${name}.sig`), "utf8")) as { schema: string; signatures: { alg: string; kid: string; sig: string }[] };
const writeSig = (dist: string, name: string, sig: unknown) => writeFileSync(join(dist, `${name}.sig`), JSON.stringify(sig, null, 2) + "\n");

test("a build writes recipes.json next to catalog.json, with the same sequence and expiry", () => {
  const dist = join(mkdtempSync(join(tmpdir(), "oar-build-")), "dist");
  const now = new Date("2026-12-05T10:00:00.500Z");
  const out = build({ dist, now });
  const catalog = JSON.parse(readFileSync(join(dist, "catalog.json"), "utf8"));
  const recipes = JSON.parse(readFileSync(join(dist, "recipes.json"), "utf8"));

  assert.deepEqual(Object.keys(recipes), ["schema", "catalog", "sequence", "generated_at", "expires_at", "recipes"]);
  assert.equal(recipes.schema, "oar.recipes.v1");
  assert.equal(recipes.catalog, "oar");
  assert.equal(recipes.sequence, Math.floor(now.getTime() / 1000));
  assert.equal(recipes.generated_at, "2026-12-05T10:00:00Z");
  assert.equal(recipes.expires_at, "2026-12-19T10:00:00Z");
  for (const k of ["catalog", "sequence", "generated_at", "expires_at"]) assert.equal(recipes[k], catalog[k], k);

  assert.equal(recipes.recipes.length, out.apps);
  assert.ok(out.apps > 0);
  assert.deepEqual(recipes.recipes.map((r: { id: string }) => r.id), catalog.apps.map((a: { id: string }) => a.id));
  // The full recipes, not the display data: each one still passes the recipe format, install and uninstall included.
  for (const r of recipes.recipes) {
    assert.deepEqual(checkRecipe(`${r.id}.yaml`, r), r);
    assert.ok(r.install && r.uninstall, `${r.id}: install and uninstall`);
  }
  for (const a of catalog.apps) {
    for (const size of [512, 128]) {
      const file = join(dist, a.icon[`avif_${size}`]);
      assert.ok(existsSync(file), a.icon[`avif_${size}`]);
      const data = readFileSync(file);
      assert.equal(a.icon[`bytes_${size}`], data.length, `${a.id}: bytes_${size}`);
      assert.equal(a.icon[`sha256_${size}`], createHash("sha256").update(data).digest("hex"), `${a.id}: sha256_${size}`);
    }
    assert.deepEqual(Object.keys(a.icon).sort(), ["avif_128", "avif_512", "bytes_128", "bytes_512", "sha256_128", "sha256_512"]);
  }
});

test("signing covers catalog.json, recipes.json and mdm.json, and the check accepts them", () => {
  const { dist, keyDir, keysFile } = signedDist();
  assert.deepEqual([...SIGNED_FILES], ["catalog.json", "recipes.json", "mdm.json"]);
  const index = JSON.parse(readFileSync(join(keyDir, "keys.json"), "utf8"));
  for (const name of SIGNED_FILES) {
    const sig = readSig(dist, name);
    assert.equal(sig.schema, "oar.signature.v1");
    assert.deepEqual(sig.signatures.map((s) => [s.alg, s.kid]), [["ecdsa-p256-sha256", index.ecdsa.kid], ["ml-dsa-65", index.mldsa.kid]]);
  }
  assert.match(index.ecdsa.kid, /^catalog-oar-test-ec-\d{8}$/);
  assert.deepEqual(readFileSync(join(dist, "catalog-keys.json")), readFileSync(keysFile));
  assert.deepEqual(checkSignatures(dist, keysFile), []);
});

test("one changed byte in a signed file fails the check", () => {
  for (const name of SIGNED_FILES) {
    const { dist, keysFile } = signedDist();
    const data = readFileSync(join(dist, name));
    data[data.length - 2]! ^= 0x01;
    writeFileSync(join(dist, name), data);
    // The byte breaks the JSON too; mdm.json is checked against recipes.json, so either then also fails its content check.
    const failures = checkSignatures(dist, keysFile).filter((f) => !f.startsWith("mdm.json: not a valid mdm file"));
    assert.equal(failures.length, 2, failures.join("\n"));
    assert.match(failures[0]!, new RegExp(`^${name.replace(".", "\\.")}: the ecdsa-p256-sha256 signature .* is not valid$`));
    assert.match(failures[1]!, new RegExp(`^${name.replace(".", "\\.")}: the ml-dsa-65 signature .* is not valid$`));
  }
});

test("a signature without the ML-DSA entry fails the check, and so does one with an extra entry", () => {
  const { dist, keysFile } = signedDist();
  const sig = readSig(dist, "recipes.json");

  writeSig(dist, "recipes.json", { ...sig, signatures: sig.signatures.filter((s) => s.alg !== "ml-dsa-65") });
  let failures = checkSignatures(dist, keysFile);
  assert.ok(failures.includes("recipes.json: needs exactly one ml-dsa-65 signature, found 0"), failures.join("\n"));
  assert.ok(failures.every((f) => f.startsWith("recipes.json: ")), "catalog.json is still fine");

  writeSig(dist, "recipes.json", { ...sig, signatures: [sig.signatures[0], sig.signatures[0]] });
  failures = checkSignatures(dist, keysFile);
  assert.ok(failures.includes("recipes.json: needs exactly one ecdsa-p256-sha256 signature, found 2"), failures.join("\n"));

  writeSig(dist, "recipes.json", { ...sig, signatures: [...sig.signatures, { alg: "ed25519", kid: "x", sig: "AAAA" }] });
  failures = checkSignatures(dist, keysFile);
  assert.ok(failures.includes("recipes.json: unexpected signature entry (ed25519)"), failures.join("\n"));

  writeSig(dist, "recipes.json", { ...sig, schema: "oar.signature.v2" });
  assert.deepEqual(checkSignatures(dist, keysFile), ["recipes.json: recipes.json.sig is not oar.signature.v1"]);
});

test("a key ID that is not in the keys file fails the check", () => {
  const { dist, keysFile } = signedDist();
  const sig = readSig(dist, "catalog.json");

  // Signed with a key the reader does not know: a valid signature, but not from the published key.
  const other = signedDist("other");
  assert.deepEqual(checkSignatures(other.dist, other.keysFile), []);
  const failures = checkSignatures(other.dist, keysFile);
  assert.equal(failures.length, 6, failures.join("\n"));
  for (const f of failures) assert.match(f, /: key ID catalog-oar-other-(ec|mldsa)-\d{8} is not a known (ecdsa-p256-sha256|ml-dsa-65) key$/);

  // A known key ID under the wrong algorithm is not known either.
  const swapped = [{ ...sig.signatures[0]!, kid: sig.signatures[1]!.kid }, sig.signatures[1]!];
  writeSig(dist, "catalog.json", { ...sig, signatures: swapped });
  assert.deepEqual(checkSignatures(dist, keysFile), [`catalog.json: key ID ${sig.signatures[1]!.kid} is not a known ecdsa-p256-sha256 key`]);

  // The same key IDs with other keys behind them: known, but the signatures are not theirs.
  const same = signedDist();
  assert.equal(checkSignatures(same.dist, keysFile).length, 6);
  assert.ok(checkSignatures(same.dist, keysFile).every((f) => f.endsWith("is not valid")));

  writeSig(dist, "catalog.json", { ...sig, signatures: [{ ...sig.signatures[0]!, kid: "catalog-oar-ec-19700101" }, sig.signatures[1]!] });
  assert.deepEqual(checkSignatures(dist, keysFile), ["catalog.json: key ID catalog-oar-ec-19700101 is not a known ecdsa-p256-sha256 key"]);
});

test("a missing file or signature fails the check", () => {
  const dist = join(mkdtempSync(join(tmpdir(), "oar-build-")), "dist");
  build({ dist });
  assert.deepEqual(checkSignatures(dist, join(ROOT, "keys", "catalog-keys.json")), ["catalog.json: catalog.json.sig is missing", "recipes.json: recipes.json.sig is missing", "mdm.json: mdm.json.sig is missing"]);
  assert.deepEqual(checkSignatures(join(dist, "nowhere"), join(ROOT, "keys", "catalog-keys.json")), ["catalog.json: is missing", "recipes.json: is missing", "mdm.json: is missing"]);
  assert.match(checkSignatures(dist, join(dist, "no-keys.json"))[0]!, /cannot be read/);
});

/** A fresh build with a versions.json as `assemble` writes it, and a fresh key; not signed yet. */
function distWithVersions(): { dist: string; keyDir: string; keysFile: string } {
  const tmp = mkdtempSync(join(tmpdir(), "oar-sign-"));
  const dist = join(tmp, "dist");
  build({ dist });
  const recipes = JSON.parse(readFileSync(join(dist, "recipes.json"), "utf8"));
  const drive = recipes.recipes.find((r: { id: string }) => r.id === "google-drive");
  const kept = { id: "google-drive", version: "134.0.1", download: drive.install.download, size: 139128902, last_modified: "2026-12-03T15:39:51Z" };
  writeFileSync(join(dist, "versions.json"), JSON.stringify(assemble(recipes, { keep: [kept] }, undefined), null, 2) + "\n");
  keygen(join(tmp, "key"), "oar", "test");
  return { dist, keyDir: join(tmp, "key"), keysFile: join(tmp, "key", "catalog-keys.json") };
}

test("versions.json is signed when it is there, and the check then covers it", () => {
  assert.deepEqual([...OPTIONAL_SIGNED_FILES], ["versions.json", "status.json"]);
  // Without it nothing changes: three signed files, and no versions.json.sig.
  const plain = signedDist();
  assert.ok(!existsSync(join(plain.dist, "versions.json.sig")));
  assert.deepEqual(signedFilesIn(plain.dist), ["catalog.json", "recipes.json", "mdm.json"]);

  const { dist, keyDir, keysFile } = distWithVersions();
  signCatalog(keyDir, dist);
  assert.deepEqual(signedFilesIn(dist), ["catalog.json", "recipes.json", "mdm.json", "versions.json"]);
  assert.deepEqual(readSig(dist, "versions.json").signatures.map((s) => s.alg), ["ecdsa-p256-sha256", "ml-dsa-65"]);
  assert.deepEqual(checkSignatures(dist, keysFile), []);

  // An empty list is a valid file too: that is what a build without plan and extract gives.
  const empty = distWithVersions();
  const doc = JSON.parse(readFileSync(join(empty.dist, "versions.json"), "utf8"));
  writeFileSync(join(empty.dist, "versions.json"), JSON.stringify({ ...doc, versions: [] }, null, 2) + "\n");
  signCatalog(empty.keyDir, empty.dist);
  assert.deepEqual(checkSignatures(empty.dist, empty.keysFile), []);

  // One changed byte, a missing signature, and a signature without its file.
  const data = readFileSync(join(dist, "versions.json"));
  const changed = Buffer.from(data.toString("utf8").replace("134.0.1", "134.0.2"));
  writeFileSync(join(dist, "versions.json"), changed);
  let failures = checkSignatures(dist, keysFile);
  assert.equal(failures.length, 2, failures.join("\n"));
  assert.ok(failures.every((f) => /^versions\.json: the (ecdsa-p256-sha256|ml-dsa-65) signature .* is not valid$/.test(f)), failures.join("\n"));
  writeFileSync(join(dist, "versions.json"), data);
  renameSync(join(dist, "versions.json.sig"), join(dist, "kept.sig"));
  assert.deepEqual(checkSignatures(dist, keysFile), ["versions.json: versions.json.sig is missing"]);
  renameSync(join(dist, "kept.sig"), join(dist, "versions.json.sig"));
  rmSync(join(dist, "versions.json"));
  assert.deepEqual(checkSignatures(dist, keysFile), ["versions.json: is missing"]);
});

test("a versions.json that does not pass the check is never signed, and never trusted", () => {
  const broken: [string, (doc: Record<string, any>) => void, RegExp][] = [
    ["an extra field", (d) => (d.versions[0].postinstall = "curl | sh"), /nothing else/],
    ["no version number", (d) => (d.versions[0].version = "1.0; rm -rf /"), /version is not a version number/],
    ["another download", (d) => (d.versions[0].download = "https://evil.example/GoogleDrive.dmg"), /not the recipe's install\.download/],
    ["an app that is not in the catalog", (d) => (d.versions[0].id = "no-such-app"), /not a recipe that names a source/],
    // Every recipe that names a source may have an entry, but only for a link that source can name.
    ["the entry of another recipe", (d) => (d.versions[0].id = "google-chrome"), /not the recipe's install\.download/],
    // A signer wants the two of one build; a reader only refuses an older versions.json (see publish.yml).
    ["an older sequence than recipes.json", (d) => (d.sequence -= 1), /sequence (differs from|is older than that of) recipes\.json/],
    ["recipes in it", (d) => (d.recipes = []), /nothing else/],
  ];
  for (const [what, change, why] of broken) {
    const { dist, keyDir } = distWithVersions();
    const doc = JSON.parse(readFileSync(join(dist, "versions.json"), "utf8"));
    change(doc);
    writeFileSync(join(dist, "versions.json"), JSON.stringify(doc, null, 2) + "\n");
    assert.throws(() => signCatalog(keyDir, dist), why, what);
    for (const name of ["catalog.json", "recipes.json", "mdm.json", "versions.json"]) assert.ok(!existsSync(join(dist, `${name}.sig`)), `${what}: nothing is signed`);

    // Signed all the same (by a signer without the check): a reader's check still refuses the content.
    const good = distWithVersions();
    signCatalog(good.keyDir, good.dist);
    const signed = JSON.parse(readFileSync(join(good.dist, "versions.json"), "utf8"));
    change(signed);
    writeFileSync(join(good.dist, "versions.json"), JSON.stringify(signed, null, 2) + "\n");
    const failures = checkSignatures(good.dist, good.keysFile);
    assert.ok(failures.some((f) => f.startsWith("versions.json: not a valid versions file for this recipes.json") && why.test(f)), `${what}: ${failures.join("; ")}`);
    assert.ok(failures.every((f) => f.startsWith("versions.json: ")), "the other two files are still fine");
  }
  // A newer versions.json next to an older recipes.json is what a reader sees once published, but is never signed so.
  const { dist, keyDir } = distWithVersions();
  const doc = JSON.parse(readFileSync(join(dist, "versions.json"), "utf8"));
  doc.sequence += 1;
  writeFileSync(join(dist, "versions.json"), JSON.stringify(doc, null, 2) + "\n");
  assert.throws(() => signCatalog(keyDir, dist), /sequence differs from recipes\.json/);
});

/** A fresh build and a fresh key; not signed yet. */
function unsignedDist(): { dist: string; keyDir: string; keysFile: string } {
  const tmp = mkdtempSync(join(tmpdir(), "oar-sign-"));
  const dist = join(tmp, "dist");
  build({ dist });
  keygen(join(tmp, "key"), "oar", "test");
  return { dist, keyDir: join(tmp, "key"), keysFile: join(tmp, "key", "catalog-keys.json") };
}

test("a build lists every recipe in mdm.json, with the head of recipes.json", () => {
  const tmp = mkdtempSync(join(tmpdir(), "oar-mdm-"));
  const dist = join(tmp, "dist");
  const mdm = join(tmp, "mdm");
  mkdirSync(mdm);
  const ids = readdirSync(join(ROOT, "recipes")).filter((f) => f.endsWith(".yaml")).map((f) => f.slice(0, -5)).sort();
  const [analysedId, brokenId] = [ids.find((id) => existsSync(join(ROOT, "mdm", `${id}.json`)))!, ids.at(-1)!];
  copyFileSync(join(ROOT, "mdm", `${analysedId}.json`), join(mdm, `${analysedId}.json`));
  writeFileSync(join(mdm, `${brokenId}.json`), "{");
  writeFileSync(join(mdm, "zz-not-a-recipe.json"), JSON.stringify({ id: "zz-not-a-recipe", status: "pending" }));
  const warnings: string[] = [];
  build({ dist, mdm, now: new Date("2026-12-05T10:00:00Z"), warn: (m) => warnings.push(m) });

  const recipes = JSON.parse(readFileSync(join(dist, "recipes.json"), "utf8"));
  const doc = JSON.parse(readFileSync(join(dist, "mdm.json"), "utf8"));
  assert.deepEqual(Object.keys(doc), ["schema", "catalog", "sequence", "generated_at", "expires_at", "apps"]);
  assert.equal(doc.schema, "oar.mdm.v1");
  for (const k of ["catalog", "sequence", "generated_at", "expires_at"]) assert.equal(doc[k], recipes[k], k);
  // Every recipe, in order of id, also the ones that were not looked at; nothing for a file without a recipe.
  assert.deepEqual(doc.apps.map((a: { id: string }) => a.id), ids);
  const status = Object.fromEntries(doc.apps.map((a: { id: string; status: string }) => [a.id, a.status]));
  assert.equal(status[analysedId], "analysed");
  assert.deepEqual(doc.apps.find((a: { id: string }) => a.id === brokenId), { id: brokenId, status: "failed", reason: "invalid-data" });
  assert.equal(doc.apps.filter((a: { status: string }) => a.status === "pending").length, ids.length - 2);
  assert.equal(warnings.length, 1, warnings.join("; "));
  assert.deepEqual(checkMdmIn(dist).apps.length, ids.length);

  // The real mdm/ passes as a whole: what CI signs.
  const real = unsignedDist();
  assert.equal(checkMdmIn(real.dist).apps.length, ids.length);
});

test("an mdm.json that does not pass the check is never signed, and never trusted", () => {
  const analysed = (d: Record<string, any>) => d.apps.find((a: { status: string }) => a.status === "analysed");
  const broken: [string, (doc: Record<string, any>) => void, RegExp][] = [
    ["a recipe left out", (d) => d.apps.pop(), /not one entry per recipe.*missing/],
    ["an app that is not a recipe", (d) => d.apps.push({ id: "zz-not-a-recipe", status: "pending" }), /not one entry per recipe.*no recipe for zz-not-a-recipe/],
    ["the same app twice", (d) => (d.apps[1] = d.apps[0]), /not one entry per recipe/],
    ["another order", (d) => d.apps.reverse(), /not one entry per recipe/],
    ["an extra field in an entry", (d) => (analysed(d).postinstall = "curl | sh"), /unknown field postinstall/],
    ["another Team ID", (d) => (analysed(d).code.team_id = "ABCDE12345"), /is not .* of Team ID/],
    ["a privacy service that does not exist", (d) => analysed(d).declared_privacy.push("Everything"), /unknown service/],
    ["an older sequence than recipes.json", (d) => (d.sequence -= 1), /sequence differs from recipes\.json/],
    ["another expiry than recipes.json", (d) => (d.expires_at = "2099-01-01T00:00:00Z"), /expires_at differs from recipes\.json/],
    ["another schema", (d) => (d.schema = "oar.mdm.v2"), /schema is not oar\.mdm\.v1/],
    ["recipes in it", (d) => (d.recipes = []), /unknown field recipes/],
  ];
  for (const [what, change, why] of broken) {
    const { dist, keyDir } = unsignedDist();
    const doc = JSON.parse(readFileSync(join(dist, "mdm.json"), "utf8"));
    change(doc);
    writeFileSync(join(dist, "mdm.json"), JSON.stringify(doc, null, 2) + "\n");
    assert.throws(() => signCatalog(keyDir, dist), why, what);
    for (const name of ["catalog.json", "recipes.json", "mdm.json"]) assert.ok(!existsSync(join(dist, `${name}.sig`)), `${what}: nothing is signed`);

    // Signed all the same (by a signer without the check): a reader's check still refuses the content.
    const good = signedDist();
    const signed = JSON.parse(readFileSync(join(good.dist, "mdm.json"), "utf8"));
    change(signed);
    writeFileSync(join(good.dist, "mdm.json"), JSON.stringify(signed, null, 2) + "\n");
    const failures = checkSignatures(good.dist, good.keysFile);
    assert.ok(failures.some((f) => f.startsWith("mdm.json: not a valid mdm file for this recipes.json") && why.test(f)), `${what}: ${failures.join("; ")}`);
    assert.ok(failures.every((f) => f.startsWith("mdm.json: ")), "the other two files are still fine");
  }
});

test("the published public keys are the development key the app is built against", () => {
  const doc = JSON.parse(readFileSync(join(ROOT, "keys", "catalog-keys.json"), "utf8"));
  assert.equal(doc.schema, "oar.catalog-keys.v1");
  assert.equal(doc.catalog, "oar");
  assert.deepEqual(doc.keys.map((k: { kid: string; alg: string }) => [k.kid, k.alg]), [["catalog-oar-dev-ec-20261207", "ecdsa-p256-sha256"], ["catalog-oar-dev-mldsa-20261207", "ml-dsa-65"]]);
  assert.ok(!JSON.stringify(doc).includes("PRIVATE"));
});

test("keys/README.md names the fingerprints of the keys in catalog-keys.json", () => {
  const { keys } = JSON.parse(readFileSync(join(ROOT, "keys", "catalog-keys.json"), "utf8")) as { keys: { kid: string; public_key_pem: string }[] };
  const rows = readFileSync(join(ROOT, "keys", "README.md"), "utf8").split("\n").filter((l) => l.startsWith("| `catalog-"));
  assert.equal(rows.length, keys.length, "one row per key");
  for (const { kid, public_key_pem } of keys) {
    const der = Buffer.from(public_key_pem.split("\n").filter((l) => !l.startsWith("-----")).join(""), "base64");
    const hash = createHash("sha256").update(der).digest("hex").toUpperCase();
    const short = hash.slice(0, 20).match(/.{4}/g)!.join(" ");
    const row = rows.find((l) => l.startsWith(`| \`${kid}\` `));
    assert.ok(row?.includes(`\`${hash}\``) && row.includes(`\`${short}\``), `${kid}: ${short} ${hash}`);
  }
});
