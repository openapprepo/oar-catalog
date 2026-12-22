# Catalog keys

`catalog-keys.json` holds the **public** keys that the published catalog is signed with (`oar.catalog-keys.v1`: one ECDSA P-256 key and one ML-DSA-65 key, both required). A reader trusts `catalog.json`, `recipes.json`, `mdm.json` and `versions.json` only when both signatures in the `.sig` file next to them are valid for these keys. `npm run check-signature` does that check on `dist/`, and CI runs it before anything is published. How any other program checks the published files, step by step and with OpenSSL, is in [Checking a published file yourself](../README.md#checking-a-published-file-yourself).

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
- The key will be replaced by a key in Google Cloud KMS, which signs without the private key ever being on a runner. This file then gets the new public keys, and readers need those too. `versions.json` then gets a key of its own: it is renewed every 6 hours by a job that reads vendor downloads, and that job must not be able to sign recipes. How the change goes is in [Changing the key](#changing-the-key).

## Changing the key

There is no fixed schedule: the maintainers change the key when there is a reason. That is the move from the development key to Google Cloud KMS, a key that may have leaked or been misused, a key that is lost, or a weakness in an algorithm.

A reader never takes a new key from a download. It has the public keys built in or configured, so it must know the new key **before** anything is signed with it. A signature file holds exactly one signature per algorithm, so a file cannot be signed with the old and the new key at once.

**A planned change:**

1. Make the new key pair, ECDSA P-256 and ML-DSA-65, with key IDs of its own. Make a KMS key inside KMS, never on a Mac or a runner, and do not let the workflow sign with it yet.
2. Publish its public half and its fingerprints in this directory, marked as the next key, next to the current one. Keep `catalog-keys.json` as it is: it names the keys that sign now. Public keys can only check a signature, not make one, so publishing them early is safe.
3. Announce the change in this repository, with the date from which the new key signs. Readers release a version that trusts the current and the next key.
4. Give users time to update: at least a month after those versions are out. The old key signs until then.
5. Switch: in one change, put the new keys in `catalog-keys.json` and their fingerprints in the table above, and let the workflow sign with the new key. Then run `publish` by hand, so that a catalog signed with the new key is published at once, and check it with `npm run check-signature`.
6. Take the old private key out of use: delete the secret, or disable the key version in KMS. Readers drop the old public key in their next version. Only then is the old key worth nothing to someone who has a copy.

**To build before the first change.** Each run takes over what it knew from the published `versions.json` and `status.json`, but only when their signatures check out with `catalog-keys.json`. After a switch those two still carry the old signature, so the first run would start without them: downloads are looked at again a part at a time, and the dates that say since when a version or a mark is there are lost. The workflow must accept the old key for that one step first. An icon release keeps the signature it was made with, so make a new one after the switch as well.

A reader that was not updated in time refuses the new files and keeps its last good catalog until that expires, at most 14 days after it was signed. It needs an update of the program itself to go on.

**A key that may have been stolen:** do not wait for the month. Follow [If the catalog key is compromised](../SECURITY.md#if-the-catalog-key-is-compromised).

## The secret

`CATALOG_DEV_KEY` is the base64 of a tar of the key directory that `node tools/sign.ts keygen <key-dir> dev` made (`keys.json`, the two `.key.pem` files and `catalog-keys.json`). A maintainer makes it on their own Mac, where `<key-dir>` is the full path of the key directory:

```bash
COPYFILE_DISABLE=1 tar -czf - -C <key-dir> . | base64 | gh secret set CATALOG_DEV_KEY --env catalog-signing --repo openapprepo/oar-catalog
```

Gzip it (`-z`): a GitHub secret holds at most 48 KB, and a plain tar of the key directory comes close to that. The workflow accepts a tar of the files themselves (as above) or of the directory, plain or gzipped. Never commit the key directory, and never put a private key in this directory: only `catalog-keys.json` belongs here.
