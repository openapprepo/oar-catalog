# Security

## Reporting a vulnerability or a malicious recipe

Please do not open a public issue. Report it privately through GitHub: on this repository, open **Security** and choose **Report a vulnerability**.

Report for example:

- a recipe whose download, Team ID or bundle ID does not belong to the vendor it names;
- an app in the catalog that has become malicious, or whose vendor's signing identity was compromised;
- a weakness in the tools in this repository, in how the catalog is built or in how it is signed.

## What the catalog promises

OpenAppRepo is an open-source project, and the recipes are written and reviewed by the community. They are provided as is, without warranty of any kind.

- **A recipe is data, never code.** There is no shell in a recipe, and `tools/recipe.ts` refuses unknown fields and unsafe paths.
- **The catalog is signed** with the catalog key (ECDSA P-256 and ML-DSA-65, both required), together with a sequence that never goes down and an expiry. Every published file is signed, each on its own: `catalog.json` (the app list), `recipes.json` (the full recipes), `mdm.json` (the MDM facts per app, with the same sequence and expiry as `recipes.json`, and only signed after every entry passed `checkMdmEntry` against its recipe) and `versions.json` (see below). A reader that checks the signature refuses a modified, injected, older or expired catalog. The signature proves where the catalog comes from, not that every recipe or app is safe.
- **`versions.json` holds version numbers and nothing else.** A client Mac never downloads an app only to learn its version. For the few apps whose vendor publishes the version nowhere, CI reads it from the app every 6 hours and publishes it in `versions.json`. `tools/versions.ts` refuses anything in that file but, per app, a version of limited length, the download URL of the recipe and a description of the file CI saw (its SHA-256, and size, Last-Modified and a strong ETag when the vendor's server gives them), and three dates in one fixed form that are only shown: when the vendor signed the app (Apple's timestamp in its signature), and when the catalog first published that version and last confirmed the entry, both of which only the job that signs sets. When a download is not reached or does not pass the check, the entry that was last confirmed stays and its last-confirmed date shows its age; it was signed before and names nothing new, and for a `page` recipe it still binds the install to the SHA-256 of a file CI checked. For a recipe that changed so that its entry no longer fits, the entry goes and the file may remember the version it last named and when it was first published, held to the same form, so that date survives; nothing reads it but the next build. To keep what was not confirmed, the job that signs reads the published `versions.json`, only after checking its signature with the public keys in this repository, and only entries that still pass the same check against the current recipes are carried on. For `extract` an entry is only shown and announced: a Mac installs from the recipe's own URL after its own checks of the app (bundle ID, Team ID, notarisation) and installs only what the app itself says is newer, so an entry is never a reason to install a particular file. The file cannot add an app or change where an app comes from or how it is installed. The job that opens vendor files has no secrets, no key and no token in its environment, and the job that signs treats its output as untrusted. The job before it, which reads vendor pages but opens no vendor file, sends the workflow's read-only token (`contents: read`) to `api.github.com` alone, only so that a recipe whose page is the GitHub API is not refused by GitHub's per-IP rate limit; a redirect to any other host never carries it. The file has the sequence of its build but no expiry of its own; a wrong or withheld entry can at most make a Mac think an app is or is not up to date, never change what is installed or where it comes from. For now it is signed with the same key as the recipes; it gets a key of its own when the key moves to Google Cloud KMS (decided, not built).
- **Beta: the signing key is a temporary development key, used on the CI runner itself.** This is not secure. CI signs and publishes the catalog automatically after a reviewed merge (built). The private key is kept as a CI secret of an environment that only `main` can use, and its public half is in [`keys/catalog-keys.json`](keys/catalog-keys.json). This is not the final protection: whoever can change `main` can sign a catalog. The key will move to Google Cloud KMS (decided, not built).
- **What a reader should check.** The signature, catalog name, expiry and sequence before it uses a file, and before installing, every download against its recipe (Team ID, Apple's notarisation, never an older version).

Organisations should review the recipes of the apps they use instead of trusting a community catalog blindly.

## If the catalog key is compromised

Readers have the public catalog keys built in or configured, so a stolen key works until a reader no longer trusts it. The maintainers then:

1. stop publishing (disable the `publish` workflow) and take the key out of use: delete the CI secret `CATALOG_DEV_KEY` of the environment `catalog-signing`, or disable the key version once the key is in Google Cloud KMS;
2. warn users in this repository, and say from when the key may have been misused;
3. check what was published since then, and that the published files are the ones this repository built;
4. make a new key and publish its public half and fingerprints in [`keys/`](keys/README.md);
5. ask readers to release a version that trusts only the new key, and publish the catalog again, signed with that key.

Until a reader is updated it keeps its last good catalog, at most until that expires, and it would still accept a file signed with the stolen key. A planned change of the key, without a theft, is in [Changing the key](keys/README.md#changing-the-key). There is no fixed schedule for it.
