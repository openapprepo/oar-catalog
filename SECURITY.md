# Security

## Reporting a vulnerability or a malicious recipe

Please do not open a public issue. Report it privately through GitHub: on this repository, open **Security** and choose **Report a vulnerability**.

Report for example:

- a recipe whose download, Team ID or bundle ID does not belong to the vendor it names;
- an app in the catalog that has become malicious, or whose vendor's signing identity was compromised;
- a weakness in the tools in this repository, in how the catalog is built or in how it is signed.

## What the catalog promises

OpenAppRepo is an open-source project, and the recipes are written and reviewed by the community. A recipe of the maintainers' own agent can be merged without a person looking at that pull request, under the rules in the README ("What merges by itself"). They are provided as is, without warranty of any kind.

- **A recipe is data, never code.** There is no shell in a recipe, and `tools/recipe.ts` refuses unknown fields and unsafe paths.
- **The catalog is signed** with the catalog key (ECDSA P-256 and ML-DSA-65, both required), together with a sequence that never goes down and an expiry. Every published file is signed, each on its own: `catalog.json` (the app list), `recipes.json` (the full recipes), `mdm.json` (the MDM facts per app, with the same sequence and expiry as `recipes.json`, and only signed after every entry passed `checkMdmEntry` against its recipe), `versions.json` (see below) and `status.json` (which apps are deprecated and which versions are withheld). A reader that checks the signature refuses a modified, injected, older or expired catalog. The signature proves where the catalog comes from, not that every recipe or app is safe.
- **`versions.json` holds version numbers and links, and nothing that says how to install.** A client Mac never downloads an app only to learn its version. For the few apps whose vendor publishes the version nowhere, CI looks every hour, reads it from the app when the file changed and publishes it in `versions.json`. `tools/versions.ts` refuses anything in that file but, per app, a version of limited length, a download link that the recipe's source can name and a description of the file CI saw (size, Last-Modified and a strong ETag, when the vendor's server gives them), and three dates in one fixed form that are only shown: when the vendor signed the app (Apple's timestamp in its signature), and when the catalog first published that version and last confirmed the entry, both of which only the job that signs sets. When a download cannot be reached or read, the entry that was last confirmed stays and its last-confirmed date shows its age; it was signed before and names nothing new, and for a `page` recipe it still names the least version a Mac may install. For a recipe that changed so that its entry no longer fits, the entry goes and the file may remember the version it last named and when it was first published, held to the same form, so that date survives; nothing reads it but the next build. To keep what was not confirmed, the job that signs reads the published `versions.json`, only after checking its signature with the public keys in this repository, and only entries that still pass the same check against the current recipes are carried on. For `extract` an entry is only shown and announced: a Mac installs from the recipe's own URL after its own checks of the app (bundle ID, Team ID, notarisation) and installs only what the app itself says is newer, so an entry is never a reason to install a particular file. The file cannot add an app or change where an app comes from or how it is installed. The job that opens vendor files has no secrets, no key and no token in its environment, and the job that signs treats its output as untrusted. The job before it, which reads vendor pages but opens no vendor file, sends the workflow's read-only token (`contents: read`) to `api.github.com` alone, only so that a recipe whose page is the GitHub API is not refused by GitHub's per-IP rate limit; a redirect to any other host never carries it. The file has the sequence of its build but no expiry of its own; a wrong or withheld entry can at most make a Mac think an app is or is not up to date, or for a `page` recipe name another file on the vendor's own server that fits the recipe's pattern, which must still pass the Mac's checks. For now it is signed with the same key as the recipes; it gets a key of its own when the key moves to Google Cloud KMS (decided, not built).
- **Beta: the signing key is a temporary development key, used on the CI runner itself.** This is not secure. CI signs and publishes the catalog automatically after a merge (built). The private key is kept as a CI secret of an environment that only `main` can use, and its public half is in [`keys/catalog-keys.json`](keys/catalog-keys.json). This is not the final protection: whoever can change `main` can sign a catalog. The key will move to Google Cloud KMS (decided, not built).
- **What a reader should check.** The signature, catalog name, expiry and sequence before it uses a file, and before installing, every download against its recipe (Team ID, Apple's notarisation, never an older version).

Organisations should review the recipes of the apps they use instead of trusting a community catalog blindly.

## Changing the catalog keys

There is no fixed schedule: the maintainers change the keys when they see a reason, such as the move to Google Cloud KMS, a key that may have leaked, a lost key, or someone with access to it who leaves. Nothing in the catalog or its workflows does this by itself.

Readers have the public keys configured or built in, and take no key from a download. So a new key signs only after readers know it:

1. **Make the new pair** (ECDSA P-256 and ML-DSA-65), with new key IDs. Only the public halves are published; they can check a signature, not make one.
2. **Announce it.** Publish the new public keys and their fingerprints in this repository, next to the current ones, with a signature of the current pair over that announcement, and say from when they will sign. Readers add them and trust both pairs. The current pair keeps signing.
3. **Wait** until readers had time to update. Two months is a good guide for a planned change: one to release a new version of a reader, one for its users to install it.
4. **Switch.** Sign every published file with the new pair, and make [`keys/catalog-keys.json`](keys/catalog-keys.json) and [`keys/README.md`](keys/README.md) name it. A file carries one signature per algorithm, so it is never signed with both pairs. A reader that does not know the new pair refuses the new files and keeps its last good copy until that expires.
5. **Retire the old pair.** Destroy its private half, and have readers take the public half out. Until a reader does, it still accepts what the old pair signs.

After the switch, run `publish` by hand, so that a catalog signed with the new pair is published at once, and make a new icon release: an earlier one keeps its old signature.

**To build before the first change.** Each `publish` run takes over what it knew from the published `versions.json` and `status.json`, but only when their signatures check out with `keys/catalog-keys.json`. After a switch those two still carry the old signature, so the first run would start without them: downloads are looked at again a part at a time, and the dates that say since when a version or a mark is there are lost. The workflow must first accept the old pair for that one step.

## Taking the keys into a reader

For whoever builds a program that reads this catalog. The keys go in when the program is built, by a person who checked them, and reach its users only through the program's own signed update. A program never fetches a key while it runs.

- **The first time.** Take [`keys/catalog-keys.json`](keys/catalog-keys.json) from a reviewed commit of this repository, not from a release or a download next to the catalog. Work out the fingerprints yourself, compare them with [`keys/README.md`](keys/README.md) and confirm them with a maintainer over a channel that does not run through this repository: the file and the table are in the same place, so whoever could change one could change the other.
- **A new pair.** Check that the announcement is signed by the pair you already trust, and confirm the fingerprints as the first time. Add the new pair next to the current one, and take the old one out after the switch.
- **After a theft.** A signature of the old pair then proves nothing: the thief can make it too. Only the confirmation outside this repository counts. Release a version that trusts only the new pair.
- **Keep it fixed.** Put a test in your program that names the expected fingerprints, so a key never changes unnoticed, and let a second person review that change.

**To build before the first change.** `tools/sign.ts` cannot sign such an announcement yet.

## If the catalog key is compromised

Then there is no time to wait. The maintainers stop publishing (disable the `publish` workflow), delete the CI secret `CATALOG_DEV_KEY` of the environment `catalog-signing`, warn users in this repository, and publish new public keys. Readers need a new version that trusts only the new keys: adding the new pair is not enough, because a reader that still trusts the stolen one accepts what the thief signs. Only after that do readers accept a newly signed catalog.
