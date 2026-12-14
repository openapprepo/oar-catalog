// Checks the signatures of a built and signed dist/ against the public catalog keys in keys/catalog-keys.json: the
// same check a reader does before it trusts a file. CI runs it right after signing, so a catalog that was signed with
// another key than the published one, or not signed completely, is never published.
//
//   node tools/check-signature.ts [dist-dir] [keys-file]
//
// For every signed file (SIGNED_FILES of tools/sign.ts) the .sig next to it must be oar.signature.v1 with exactly
// one ecdsa-p256-sha256 and one ml-dsa-65 entry and nothing else, each with a key ID from the keys file, and both
// signatures must be valid over the exact bytes of the file. The content of mdm.json must pass checkMdmIn for the
// recipes.json next to it. versions.json is optional, but when it or its .sig is there it is checked the same way,
// and its content must pass checkVersions for the recipes.json next to it.
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { checkMdmIn, MDM_FILE } from "./mdm.ts";
import { OPTIONAL_SIGNED_FILES, SIGNED_FILES } from "./sign.ts";
import { loadKeys, signatureFailures } from "./signature.ts";
import { checkStatusIn, STATUS_FILE } from "./status.ts";
import { checkVersionsIn, VERSIONS_FILE } from "./versions.ts";

const ROOT = resolve(import.meta.dirname, "..");

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function readJson(file: string): unknown {
  return JSON.parse(readFileSync(file, "utf8"));
}

/** The signed files that are in `dist`: the three that must be, and versions.json when it or its signature is there. */
export function signedFilesIn(dist: string): string[] {
  return [...SIGNED_FILES, ...OPTIONAL_SIGNED_FILES.filter((n) => existsSync(join(dist, n)) || existsSync(join(dist, `${n}.sig`)))];
}

/** Every reason why the signed files in `dist` cannot be trusted with the keys in `keysFile`; empty when all is well. */
export function checkSignatures(dist = join(ROOT, "dist"), keysFile = join(ROOT, "keys", "catalog-keys.json")): string[] {
  const failures: string[] = [];
  let keys: unknown[];
  try {
    keys = loadKeys(keysFile);
  } catch (e) {
    return [(e as Error).message];
  }

  for (const name of signedFilesIn(dist)) {
    const fail = (why: string) => failures.push(`${name}: ${why}`);
    const file = join(dist, name);
    if (!existsSync(file)) {
      fail("is missing");
      continue;
    }
    if (!existsSync(`${file}.sig`)) {
      fail(`${name}.sig is missing`);
      continue;
    }
    const data = readFileSync(file);
    if (name === MDM_FILE) {
      try {
        checkMdmIn(dist);
      } catch (e) {
        fail(`not a valid mdm file for this recipes.json (${(e as Error).message})`);
      }
    }
    if (name === STATUS_FILE) {
      try {
        checkStatusIn(dist);
      } catch (e) {
        fail(`not a valid status file for this recipes.json and versions.json (${(e as Error).message})`);
      }
    }
    if (name === VERSIONS_FILE) {
      try {
        checkVersionsIn(dist);
      } catch (e) {
        fail(`not a valid versions file for this recipes.json (${(e as Error).message})`);
      }
    }
    for (const why of signatureFailures(data, readFileSync(`${file}.sig`, "utf8"), keys)) fail(why.replace("the .sig", `${name}.sig`));
  }
  return failures;
}

if (import.meta.main) {
  const [dist, keysFile] = process.argv.slice(2);
  const failures = checkSignatures(dist ? resolve(dist) : undefined, keysFile ? resolve(keysFile) : undefined);
  if (failures.length) {
    for (const f of failures) console.error(`not trusted: ${f}`);
    process.exit(1);
  }
  console.log(`signatures valid: ${signedFilesIn(dist ? resolve(dist) : join(ROOT, "dist")).join(", ")}`);
}
