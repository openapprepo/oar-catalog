# Catalog keys

`catalog-keys.json` holds the **public** keys that the published catalog is signed with (`oar.catalog-keys.v1`: one ECDSA P-256 key and one ML-DSA-65 key, both required). A reader trusts `catalog.json`, `recipes.json`, `mdm.json`, `versions.json` and `status.json` only when both signatures in the `.sig` file next to them are valid for these keys. `npm run check-signature` does that check on `dist/`, and CI runs it before anything is published. How any other program checks the published files, step by step and with OpenSSL, is in [Checking a published file yourself](../README.md#checking-a-published-file-yourself).

## Fingerprints

Compare these with the keys a program shows for this catalog. A fingerprint is the SHA-256 of the public key as DER (SubjectPublicKeyInfo); the short form is its first 20 digits.

| Key ID | Algorithm | Short | SHA-256 |
| --- | --- | --- | --- |
| `catalog-oar-dev-ec-20261207` | ECDSA P-256 | `538A 14A9 369A 9AD0 76CC` | `538A14A9369A9AD076CC15D8580F50095813CF1AE879FADDD8044931807F8807` |
| `catalog-oar-dev-mldsa-20261207` | ML-DSA-65 | `B914 BC4F DB55 A45B 38D7` | `B914BC4FDB55A45B38D779A48184CAF6BA2788BFCFCA19CA96D14ECCF22D554B` |

To work them out yourself from `catalog-keys.json`, in the root of this repository:

```bash
jq -r '.keys[] | .kid + " " + (.public_key_pem | split("\n") | map(select(startswith("-----") | not)) | join(""))' keys/catalog-keys.json | while read -r kid der; do echo "$kid $(echo "$der" | base64 -d | shasum -a 256 | cut -d' ' -f1 | tr a-f A-F)"; done
```

## This is a temporary development key (beta)

During the beta the catalog is signed on the CI runner itself, which is not secure. The final signing happens in Google Cloud KMS.

The key IDs say so: `catalog-oar-dev-ec-20261207` and `catalog-oar-dev-mldsa-20261207`.

- The private half is not in this repository. It is kept as the secret `CATALOG_DEV_KEY` of the GitHub environment `catalog-signing`, and the workflow [`publish.yml`](../.github/workflows/publish.yml) signs with it.
- The environment only deploys from `main`, so pull requests (also from branches in this repository) and runs on other branches never get the key. Still, a CI secret is not the final protection: whoever can change `main` can sign a catalog. It is good enough to develop against, and nothing more.
- The key will be replaced by a key in Google Cloud KMS, which signs without the private key ever being on a runner. This file then gets the new public keys, and readers need those too. `versions.json` then gets a key of its own: it is renewed every hour by a job that reads vendor downloads, and that job must not be able to sign recipes. How the keys are changed is in [SECURITY.md](../SECURITY.md#changing-the-catalog-keys).

## The secret

`CATALOG_DEV_KEY` is the base64 of a tar of the key directory that `node tools/sign.ts keygen <key-dir> dev` made (`keys.json`, the two `.key.pem` files and `catalog-keys.json`). A maintainer makes it on their own Mac, where `<key-dir>` is the full path of the key directory:

```bash
COPYFILE_DISABLE=1 tar -czf - -C <key-dir> . | base64 | gh secret set CATALOG_DEV_KEY --env catalog-signing --repo openapprepo/oar-catalog
```

Gzip it (`-z`): a GitHub secret holds at most 48 KB, and a plain tar of the key directory comes close to that. The workflow accepts a tar of the files themselves (as above) or of the directory, plain or gzipped. Never commit the key directory, and never put a private key in this directory: only `catalog-keys.json` belongs here.
