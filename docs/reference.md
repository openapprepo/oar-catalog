# Field reference

Every field of the published files, what it means and what a reader does with it. Written for a program (or a language model) that has to understand the catalog quickly. The [README](../README.md) explains why things are the way they are; this page is the lookup table. The app updater mentioned here is a separate app that reads this catalog; it is not part of the openapprepo project.

The same information is available as JSON Schema, one per file, in [`schemas/`](../schemas) and at `https://cdn.openapprepo.com/schemas/<name>`:

| File | Schema id | JSON Schema |
| --- | --- | --- |
| `catalog.json` | `oar.catalog.v1` | [`oar.catalog.v1.schema.json`](../schemas/oar.catalog.v1.schema.json) |
| `recipes.json` | `oar.recipes.v1` | [`oar.recipes.v1.schema.json`](../schemas/oar.recipes.v1.schema.json) |
| `mdm.json` | `oar.mdm.v1` | [`oar.mdm.v1.schema.json`](../schemas/oar.mdm.v1.schema.json) |
| `versions.json` | `oar.versions.v1` | [`oar.versions.v1.schema.json`](../schemas/oar.versions.v1.schema.json) |
| `status.json` | `oar.status.v1` | [`oar.status.v1.schema.json`](../schemas/oar.status.v1.schema.json) |

**What the schemas are, and are not.** They describe the shape of a file: which fields exist, which are required and which values they take. They are documentation a machine can read. They are not signed and they are not the check: never fetch a schema at run time to decide what to accept. The checks are `checkRecipe` ([`tools/recipe.ts`](../tools/recipe.ts)), `checkMdm` ([`tools/mdm.ts`](../tools/mdm.ts)), `checkVersions` ([`tools/versions.ts`](../tools/versions.ts)) and `checkStatus` ([`tools/status.ts`](../tools/status.ts)), which also enforce rules a schema cannot say (they are named below). `tools/schema.test.ts` keeps schemas and checks in step: a field or fixed value added to one and not the other fails the tests. To check a file against a schema: `node tools/schema.ts schemas/oar.recipes.v1.schema.json recipes.json`. Lengths in the checks count UTF-16 code units, in a schema characters; for text in the usual alphabets that is the same.

## In one minute

- **One app is one recipe, and its `id` is the key everywhere.** `id` is lowercase with hyphens (`google-chrome`), never changes, and names the same app in all five files and in the icon paths.
- **Five files, five questions.**

| You want to | Read | Where |
| --- | --- | --- |
| Show a list of apps with icons | `catalog.json` | `https://github.com/openapprepo/oar-catalog/releases/latest/download/catalog.json` |
| Install, update or remove an app | `recipes.json` | `https://github.com/openapprepo/oar-catalog/releases/latest/download/recipes.json` |
| Know what to allow through MDM profiles | `mdm.json` | `https://github.com/openapprepo/oar-catalog/releases/latest/download/mdm.json` |
| Know the current version of every app in one request | `versions.json` | `https://cdn.openapprepo.com/versions.json` |
| Know which apps are deprecated, or which version not to install | `status.json` | `https://cdn.openapprepo.com/status.json` |

- **Versions are not in the recipes.** A recipe says where the latest version can be read (`install.version_from`), and a Mac asks that source itself. `versions.json` lists what this repository's own check last saw for every app: for `extract` and `page` recipes it is the only place a Mac can learn the version, for the others it is for showing and reporting, and a Mac still reads the vendor's source itself.
- **Every file has a detached signature** at the same URL plus `.sig`. Check it before parsing, then check the head (below). How: [README, "Checking a published file yourself"](../README.md#checking-a-published-file-yourself).
- **Unknown means stop.** The files have no optional extras: a reader that meets a field, a `version_from` type or a `schema` it does not know leaves that recipe or file out, and never applies half of it. The one place for free data is a recipe's `info`, which no reader acts on.
- **Identity is the bundle ID plus the Team ID.** A download counts only when it is the recipe's `bundle_id`, signed by the recipe's `team_id` with a Developer ID signature, and notarised by Apple.

## The head of every file

| Field | Type | In | Meaning | What a reader does |
| --- | --- | --- | --- | --- |
| `schema` | text | all | The kind of file: `oar.catalog.v1`, `oar.recipes.v1`, `oar.mdm.v1`, `oar.versions.v1` or `oar.status.v1` | Refuse a file whose `schema` is not the one expected, so a validly signed file of one kind is never taken for another |
| `catalog` | text | all | The catalog's name: `oar` | Refuse any other |
| `sequence` | whole number | all | The build's number (the Unix time of the build). Never goes down. `catalog.json`, `recipes.json` and `mdm.json` of one release share it; `versions.json` and `status.json` share another, the same or higher | Refuse a file with a lower `sequence` than the last file of the same kind that was accepted |
| `generated_at` | time | all | When the build was made | For showing |
| `expires_at` | time | all but `versions.json` and `status.json` | 14 days after `generated_at` | Refuse the file once this has passed, and keep the last good one |

Times are always UTC in the form `2026-12-05T10:46:47Z`. A SHA-256 is always 64 lowercase hex characters. Size limits a reader may rely on: `recipes.json` and `mdm.json` at most 10 MB, `versions.json` at most 2 MB.

## `catalog.json`

The display data, for showing a list of apps. Nothing in it says how to install anything. Top level: the head, and `apps`, one entry per recipe, in order of the recipe file names (`<id>.yaml`), which is not always the order of the ids: `1password-7` comes before `1password`. Find an app by its `id`, not by its place.

| Field | Type | Required | Meaning |
| --- | --- | --- | --- |
| `id` | recipe ID | yes | The key for this app in the other files |
| `name` | text, 1 to 100 | yes | The app's name |
| `vendor` | text, 1 to 100 | yes | The vendor, as in the app's Developer ID signature |
| `bundle_id` | bundle ID | yes | How a Mac recognises the installed app |
| `team_id` | 10 capitals or digits | yes | The only developer whose signature counts |
| `category` | one of the [categories](#categories) | yes | For grouping |
| `labels` | mapping | yes | Names of this app in other projects; `{}` when there are none |
| `labels.installomator` | text | no | The matching Installomator label |
| `icon` | mapping | yes | The icon in two sizes, see below |

`icon` has six fields, all required: `avif_512` and `avif_128` (the path, such as `icons/google-chrome-512.avif`, relative to `https://cdn.openapprepo.com/`), `sha256_512` and `sha256_128`, and `bytes_512` (at most 65536) and `bytes_128` (at most 16384). An icon has no signature of its own. Before decoding one, check its size and SHA-256 against these values, and tell the decoder to accept AVIF only.

```json
{
  "id": "google-chrome",
  "name": "Google Chrome",
  "vendor": "Google LLC",
  "bundle_id": "com.google.Chrome",
  "team_id": "EQHXZ8M8AV",
  "category": "browsers",
  "labels": { "installomator": "googlechromepkg" },
  "icon": {
    "avif_512": "icons/google-chrome-512.avif",
    "sha256_512": "<64 hex>",
    "bytes_512": 11402,
    "avif_128": "icons/google-chrome-128.avif",
    "sha256_128": "<64 hex>",
    "bytes_128": 3105
  }
}
```

### Categories

`browsers`, `communication`, `development`, `design`, `productivity`, `security`, `utilities`, `media`, `other`.

## `recipes.json`

Top level: the head, and `recipes`, one recipe per app, in the same order as `apps` in `catalog.json`. A recipe in `recipes.json` is the YAML file `recipes/<id>.yaml` as JSON, exactly as checked. An annotated example is in the [README](../README.md#what-a-recipe-looks-like).

### The recipe

| Field | Type | Required | Meaning | What a reader does |
| --- | --- | --- | --- | --- |
| `id` | lowercase letters, digits, hyphens; at most 40 | yes | The recipe's ID, the same as its file name | Use it as the key; it never changes |
| `name` | text, 1 to 100 | yes | The app's name | Show it |
| `vendor` | text, 1 to 100 | yes | The vendor, as in the Developer ID signature | Show it; identity is `team_id` |
| `bundle_id` | bundle ID | yes | The bundle ID of the app. A new major version with the same bundle ID stays in the same recipe and is a normal update; one with another bundle ID gets its own recipe ([app policy](app-policy.md#a-new-major-version)) | Find the installed app by it; refuse a download with another bundle ID |
| `kind` | `app`, `bundle` or `tool` | no | What the recipe installs. Default from `install.bundle`: `bundle` when it is set, otherwise `app`; `bundle` exactly when `install.bundle` is set | Leave the recipe out for a value you do not know |
| `component_type` | `cli`, `runtime` or `driver` | no, never with `kind: app` | A label for a bundle or tool (Command-line tool, Runtime, Driver) | Show it; it changes nothing else |
| `team_id` | 10 capitals or digits | yes | The only developer whose signature counts | Refuse a download signed by another team |
| `homepage` | https URL | yes | The vendor's page about the app | Show it |
| `description` | text, 20 to 200 | yes | What the app is | Show it |
| `category` | one of the [categories](#categories) | yes | For grouping | Show it |
| `version_key` | `CFBundleShortVersionString` or `CFBundleVersion` | no | Which Info.plist key holds the version that counts. Default `CFBundleShortVersionString` | Read the installed app's version under this key and compare that with what the source says |
| `version_number` | `leading` | no | Only the number at the start of a version counts, for an app whose version always carries a word, a letter, a build tag or a build in brackets (`1.27.1b`, `v2.1.0`, `7.86.0_f6d0464u`, `0.1.939-beta`, `19.1 (2837)`). That number is numbers joined by `.` only, at most 12 of at most 12 digits, after at most one leading `v` or `V`; what follows is one word of letters, digits, `.`, `-`, `_` and `+`: directly behind the number when it starts with `-`, `_`, `+` or a letter, after one space when it starts with a letter (`4.8 R0004`), or in one pair of brackets with at most one space before it (`3.29.2(400)`, `19.1 (2837)`). The whole version is at most 60 characters. The recipe check, the source check and `versions.json` use that number. Set by a person, for an app whose app and source both say such a version; a change to it is marked for a person in the recipe check | Apply the same rule to the installed app's version (under `version_key`) and to the source's, and compare the numbers. A version the rule does not fit gives no version, so no update. A reader that does not know the field leaves the recipe out |
| `version_build` | `suffix` | no | The app's version is a version number with a separate build number: numbers joined by `.` (at most 11, each of 1 to 12 digits), then optionally one build number after `+`, `-` or `_`. `0.4.32+3` and `0.4.32-3` are both version 0.4.32, build 3; `0.4.32` is build 0. For an app that writes a build number after its version (LM Studio `0.4.32+3`, RStudio `2026.12.0+298` whose download is named `2026.12.0-298`). Not together with `version_number`. Set by a person; a change to it is marked for a person in the recipe check | Split both sides the same way, compare the version numbers first (a missing number counts as 0) and the build numbers only when those are equal, so `2.0+7` is below `2.0.1+1`. Show the version as `0.4.32 (build 3)`. A version that does not fit gives no version, so no update. A reader that does not know the field leaves the recipe out |
| `major_upgrade` | `auto`, `confirm` or `hold` | no | What may happen to an installed app when its next update is a new major version, for an app sold per major version. Default `auto`: an update like any other. Not with `version_key: CFBundleVersion`. Set by a person; a change to it is marked for a person in the recipe check | See [A new major version of an installed app](#a-new-major-version-of-an-installed-app). A reader that does not know the field or its value leaves the recipe out |
| `min_macos` | `15`, `15.4` or `15.4.1` | no | The lowest macOS the app runs on. Only set when an app needs a newer macOS than most Macs that read the catalog run; without it there is no known lower limit. No recipe sets it yet | Do not install or update the app on an older macOS, and say why |
| `min_update_frequency` | whole number of days, 30 to 1825 | no | After how many days without a new version the weekly report names the app, so that a person looks at it. Default 180; longer for an app that is finished and works. Only in `recipes/<id>.yaml`: the checks of this repository use it, and the published `recipes.json` leaves it out, because a reader that does not know the field would leave the app out | Nothing: it never sees the field |
| `info` | mapping, at most 2000 characters as JSON | no | Informative data, free contents. One key has a fixed value: `role: update-manager`, for an app whose main job is to install and update other software from a source of its own (Setapp, JetBrains Toolbox). The recipe says nothing about the software it manages | Never act on it; accept any contents. A reader may show `role` |
| `updates` | `{ by: "vendor", reason: <text> }` | no | Updates of this app are left to the vendor, for an app with its own managed update channel (such as Microsoft AutoUpdate or Adobe's updater). `reason` is a short sentence to show. Without the field the reader updates the app. No recipe sets it yet | Install the app where it is missing, but never replace a copy that is installed and offer no update for it; show the reason instead |
| `install` | mapping | yes | Where the app comes from and how it is installed | See [`install`](#install) |
| `uninstall` | mapping | no | How the app is removed | See [`uninstall`](#uninstall) |
| `aliases` | list of recipe IDs | no | IDs this recipe had before. An `id` never changes; should an app ever have to get a new one, the old ID is listed here. | When an ID from a configuration or a report is not among the ids, look for it here, so the old name keeps working |
| `sources` | mapping | yes | Where the data came from | Informative; nothing depends on it |
| `sources.installomator` | text | no | The matching Installomator label | |
| `sources.homebrew` | text | no | The matching Homebrew cask | |

### A new major version of an installed app

`major_upgrade` says what a reader does when the version it would update to is a new major version of an app that is already on the Mac.

**Why the recipe says it.** The catalog follows the newest major version only ([app policy](app-policy.md#a-new-major-version)). When the vendor keeps the bundle ID, an installed older major version is one update away from being replaced. For an app sold per major version that is harm: someone with a licence for Prism 10 would find Prism 11 in its place, may have to pay for it, and cannot go back. A reader cannot see this from the version number, because a browser raises its major version every few weeks for free. So the recipe says it, a person sets it, and a reader never has to guess.

**When it is a new major version.** The first number of the version the source names is higher than the first number of the installed app's version: 10.6.1 to 11.2.0 is one, 10.6.1 to 10.7.0 is not. A year counts as any other number, so 2026.3 to 2027.1 is one. With `version_number: leading`, take the number at the start of both versions first. `version_key: CFBundleVersion` cannot go with `confirm` or `hold`, because a build number does not show the major version.

| Value | A new major version of an installed app |
| --- | --- |
| `auto` (the default, the same as no field) | An update like any other: by itself, in the background or with "update all" |
| `confirm` | Never in the background, on a schedule or with "update all", and not counted as an update that goes by itself. Offer it apart, and install it only after the user chose it for this one app. Before that choice, say which version goes, which version comes in its place, that the old one cannot be put back, and that a new licence may be needed |
| `hold` | Never over an older major version, also not when the user asks for updates. Say that the new version exists and that the installed one stays |

**What stays the same with all three:**

- Updates within the installed major version go on as usual. The catalog only follows the newest major version, so an older one gets them only while the recipe's source still names them; for most apps that ends when the new major version comes out.
- An app that is not on the Mac is installed in the version the source names. There is nothing to replace.
- The signature, Team ID and notarisation checks, and a [withheld version](#when-one-version-is-withheld), come first.

**When a reader cannot tell.** If nothing names the new version, it may be a new major version: with `confirm` and `hold`, offer nothing until something names it. Read the version again from the downloaded app before replacing anything, because a source can be behind its own download. If that shows a major version the user did not agree to, stop.

**Another updater.** The field is about what the reader does. The app's own updater may still offer the new major version, and a reader that runs another updater (such as Homebrew) for the user follows the field there too.

**On managed Macs** the field works the same: a reader does not take a setting for automatic updates as a yes to `confirm`. An organisation that wants the new major version everywhere rolls it out itself, once it has the licences.

### `install`

| Field | Type | Required | Meaning | What a reader does |
| --- | --- | --- | --- | --- |
| `format` | `dmg`, `pkg`, `zip` or `tar` | yes | What the download is; `tar` is a tar archive compressed with gzip, bzip2 or xz (`.tar.gz`, `.tgz`, `.tar.bz2`, `.tbz`, `.tar.xz`, `.txz`) | A `pkg` is installed whole by macOS's installer; from a `dmg` or `zip` the app is copied out, or the package `pkg` names is installed whole. From a `tar` only an app is copied out, after the checks under [A tar archive](#a-tar-archive). A `zip` without `app`, `pkg` and `installer` installs the only package at its top, see `pkg` |
| `app` | relative path ending in `.app` | `dmg`: this, `pkg` or `installer`; `zip`: one of those or none; `tar`: always this; `pkg`: never | The app to copy out of the image or archive | Without a folder (`Google Chrome.app`) install to `/Applications/<App>.app`; with exactly one folder (`KiCad/KiCad.app`) into that folder of `/Applications` |
| `pkg` | relative path ending in `.pkg`, with at most one `*` per folder or name (four in all), each next to at least three other characters | `dmg` or `zip` only, instead of `app` | An installer package inside the disk image or archive. In a `zip` it is a flat package: a file, never a folder (an older bundle package). A `*` stands where the vendor puts the version (`AcroRdrDC_*_MUI/AcroRdrDC_*_MUI.pkg`) and matches 1 to 100 letters, digits, `.`, `_`, `+` or `-` inside one folder or name | Find the paths in the mounted image or the unpacked archive that fit, following no symbolic links. Unpack an archive in a new folder only the installing process can write in, and refuse when what fits is not a regular file, so the package that is checked is the one that is installed. Install the package only when exactly one fits, else refuse. Without a `*` it is the one path as written. **A `zip` without `app`, `pkg` and `installer`:** count the files and folders directly at the top of the unpacked archive whose name ends in `.pkg` and does not start with `.`; open no folder and count no symbolic link. Install the package only when there is exactly one and it is a regular file, else refuse. Its name can hold anything (`App(6.1.2).pkg`), so never use it as a pattern or in a shell command |
| `installer` | `app` (relative path ending in `.app`) and `kind` (`installbuilder`, `logitech-options`, `autodesk-fusion`, `expressvpn` or `adobe-creative-cloud`) | `dmg` or `zip` only, instead of `app` or `pkg` | The vendor's installer app, run as root without questions | Check that the installer has the recipe's Team ID and is notarised and holds the program of its kind; run that program with the kind's fixed arguments (README, "Installer apps"); then check the app that `uninstall.remove` names like any installed app. For `adobe-creative-cloud` that app is always `/Applications/Utilities/Adobe Creative Cloud/ACC/Creative Cloud.app`, fixed by the kind; a recipe of that kind names exactly it. Leave the recipe out when the field or the kind is unknown |
| `receipt` | a package ID, or a prefix of 8 to 201 characters with one `*` at the end | with `kind: tool`, and then required | The package receipt that says the tool is installed and gives its version | Find exactly one installed receipt that fits; read the version there. Before installing, find it in the expanded package with its version (README, "Command-line tools") |
| `binary` | `/usr/local/bin/<name>`, or `/usr/local/<folder>/…` with 2 to 10 plain names, the folder not a shared one; at most 300 characters | with `kind: tool`, and then required | The tool's main program | Require a real file meeting "Developer ID Application, the recipe's Team ID" (and `binary_identifier`); check it in the payload before installing. Never run it |
| `binary_identifier` | signing identifier | no, only with `kind: tool` | The program's signing identifier | Add it to the requirement |
| `bundle` | absolute path of a bundle in `/Library/Filesystems/` (`.fs`), `/Library/Frameworks/` (`.framework`), `/Library/PreferencePanes/` (`.prefPane`), `/Library/Java/JavaVirtualMachines/` (`.jdk`) or `/Library/Audio/Plug-Ins/HAL/` (`.driver`), one plain name of at most 100 characters | `pkg`, `dmg` or `zip` with `pkg`, or a `zip` with only a package; never with `app` or `installer` | A package without an app: the one bundle it installs, which stands in for the app (its Info.plist has the recipe's `bundle_id` and the version, its signature the recipe's Team ID) | Before the package runs, check the bundle with that name in the expanded package: a real folder outside any other bundle, the recipe's bundle ID, signed by the recipe's Team ID. After it ran, find and check the bundle at this one path only, with no symbolic link on it; read its version there. Leave the recipe out when the field or the place is unknown (README, "Packages without an app") |
| `download` | https URL, or a link pattern | depends on `version_from`, see below | Where the file is | See below |
| `version_from` | a mapping with a `type` | yes | How the latest version is found without downloading the app | See [`version_from`](#version_from) |
| `blocking` | list of bundle IDs | no | Apps that must not be running during an install | Ask the user to quit these first |
| `self_updates` | true or false | no | The app has its own updater. The reader still updates it (compare `updates`, which leaves updating to the vendor altogether) | Expect that the installed copy may be newer than what was last seen and never install an older version over it; a reader may give a running app some time to update itself before quitting it for an update |
| `self_updates_when` | `running` or `background` | no, only with `self_updates: true` | When the app's own updater runs: `running` (the default) only while the app is open, `background` also while it is closed, through a separate agent of the vendor | With `running`, count only the time the app is open before stepping in for its updater; with `background`, calendar time is fair. A reader that does not know the field leaves the recipe out. Only Adobe Creative Cloud sets it so far |

`download` depends on `version_from`:

| `version_from` | `download` |
| --- | --- |
| `redirect`, `extract`, `json` without a `download` path | Required: a fixed URL that always serves the latest version |
| `sparkle` | Optional. Without it the appcast gives the download; with it the appcast only gives the version |
| `github`, `electron`, `json` with a `download` path | Not allowed: the feed gives the download |
| `page` | Required, and a **link pattern**, not a link: an https URL with one to eight `*` in its path. Each `*` stands for 1 to 100 letters, digits, `.`, `_`, `+` or `-` inside one path segment. The real link is in `versions.json` and must fit this pattern |

#### A tar archive

`format: tar` is for a vendor that ships its app in a tar archive compressed with gzip, bzip2 or xz. It always comes with `app`, never with `pkg`, `installer`, `bundle`, `kind: tool` or a `version_from` of type `electron`.

An archive has to be unpacked before anything has checked it: the signature can only be checked once the app is out of it. So a reader first lets the program that will unpack it list what it holds, and refuses the download when any of this is not so:

- **Compression:** the file starts with the bytes of gzip (`1f 8b`), bzip2 (`BZh`) or xz (`fd 37 7a 58 5a 00`). Its name says nothing. The program must also say that it took off that same compression: an uncompressed archive whose first file is called `BZh…` starts with those bytes too.
- **A tar archive inside.** macOS's `tar` also opens zip, iso, mtree and other formats; those are refused. The program calls the archive `POSIX pax interchange format`, `POSIX ustar format`, `GNU tar format` or `tar (non-POSIX)`; any other name is refused.
- **Only files, folders and symbolic links:** no hard links, devices, pipes or sockets.
- **No setuid or setgid bit** on any entry.
- **At most 200,000 entries** that unpack to at most 8 GB (8 × 1024³ bytes) in all, by the sizes the archive lists.

Then it unpacks the archive in a new, empty folder that only the installing process can open, and makes sure the unpacking can write nowhere else, whatever the names and links in the archive say. It does not take over owners, access lists or file flags. It does take over extended attributes, because some vendors keep code signatures in them; macOS's `tar` needs `--xattrs` after `--no-same-permissions` for that. The app at `app` must be a real folder, reached without following a symbolic link. From there everything is as for a `zip`: bundle ID, Team ID, signature, notarisation and version are checked before the app is installed.

The recipe check applies the same rules (`tools/tar.ts`). The version of an `extract` recipe is read from the whole file: a tar archive has no list of its files to jump by.

### `version_from`

Seven ways, and no other, each a mapping with a `type`. All but `extract` and `page` are read on the Mac itself; those two are read by this repository's CI, and the result is in `versions.json`. The bare word `download` (no source at all, only watching the link for change) was an eighth way once. It is refused now: `extract` gives such an app a version.

| `type` | Other fields | Where the version comes from | Where the download comes from |
| --- | --- | --- | --- |
| `github` | `repo` (`owner/name`), `asset` (file name with at most one `*` where the version goes), optional `tag_prefix` | The tag that `https://github.com/<repo>/releases/latest` redirects to, without `tag_prefix` and without a leading `v` | `https://github.com/<repo>/releases/download/<tag>/<asset>`, with the version in the `*` |
| `sparkle` | `feed` (the appcast URL), optional `version`: `shortVersionString` (default) or `version`, optional `item: first`, optional `enclosure` (a pattern for the download URL, `*` for any text), optional `enclosure_attribute` (attributes of the enclosure with their text, such as `teamviewer:module: host`), optional `channel` (the name of one `sparkle:channel`) | The item with the highest `sparkle:version` among the items without a `sparkle:channel` (two items with that build refuse the appcast; an item without an enclosure does not count), as Sparkle itself picks: Apple has a macOS app raise its build (CFBundleVersion) with every release. Every such item needs a `sparkle:version` of numbers joined by `.`. With `enclosure` and `enclosure_attribute` only the items whose enclosure matches them count, for an appcast that lists several apps, such as TeamViewer's. With `item: first` the first item instead, for a vendor whose builds do not rise with every release or are not plain numbers. An item in a `sparkle:channel` never counts, also not with `item: first`, because a channel usually holds test builds; with `channel` the items in that one channel count too, for a vendor that puts its normal releases in it. Of that item: `sparkle:shortVersionString`, or with `version: version` the `sparkle:version` (usually the build number). An item is read as Sparkle reads it: only its own first-level elements and its first enclosure count (never the enclosures in `sparkle:deltas`, nor an attribute on another element such as `sparkle:criticalUpdate`); a version is the attribute on that enclosure, else the element; an empty `sparkle:channel`, or one whose name holds anything but letters, digits, `.`, `_` and `-`, is no channel, as Sparkle ignores it; `sparkle:` as written always counts, and another prefix bound to Sparkle's namespace is read as `sparkle:` (two such prefixes refuse the appcast); an appcast that is not well-formed XML is refused | That item's enclosure, or `install.download` when the recipe has one. A relative link (`/path/App.zip`, `folder/App.zip`) is completed from `feed`, only to a link on the feed's own host, and never after a redirect of the feed or with `xml:base`; anything else is refused |
| `json` | `url`, `version` (a path such as `releases[0].version` or `items[platform=mac][max:version].version`), optional `download` (a path) | The value at the `version` path of the JSON at `url` | The value at the `download` path, or `install.download` |
| `electron` | `feed` (URL of the update file, ends in `.yml`), optional `asset` (file name with a `*`) | The update file's top-level `version` line | The file its `path` line names, or with `asset` the entry of its `files` list with that name; in the update file's own folder, and it must have the `sha512` the file names |
| `redirect` | none | The file name `install.download` redirects to (one HEAD request; when HEAD is refused with 403, 404, 405 or 501, one GET whose body is never read): the first run of numbers joined by `.`, `_` or `-` | `install.download` |
| `extract` | none | `versions.json` | `install.download` |
| `page` | `url` (the vendor's page; only CI reads it), optional `version` (the literal text around the version on that page, with one `*`; a space stands for any run of white space), optional `folder` (when `url` lists one folder per release: the folder's name with one `*` and a trailing `/`, such as `Blender*/`, optionally followed by up to three literal folders below it, each with a trailing `/`, such as `release-*/macos-arm64/`) | `versions.json` | `versions.json`, and only a link that fits the pattern in `install.download` |

A path in a `json` source is field names joined by dots, each optionally followed by one list index (`releases[0].version`) or a choice from the list, see [Choosing from a list](#choosing-from-a-list). A field name starts with a letter or `_` and then holds letters, digits, `_` and `-` (`build-version`); other field names cannot be reached. It is at most 300 characters, is not JSONPath and has no wildcards. Every version is numbers only, at most 12 of them of at most 12 digits each, each two joined by exactly one `.`, `_`, `-` or `+`; compare them number by number, a missing one counting as 0. A recipe whose app or source says anything else (`0.1.936-beta`, `1.26b`) fails the recipe check and has no entry in `versions.json`. Unless the recipe sets `version_number: leading`: then only the number at the start counts (`1.26b` is `1.26`), see the field above. When two versions are compared, `.`, `_` and `-` count as the same separator, so `90.0-82050` equals `90.0.82050`. The exact rules per type, including `tag_prefix`, are in the [README](../README.md#how-the-latest-version-is-found).

#### Choosing from a list

Some vendors publish one JSON with every app, platform and release. After a field name, a `json` path can choose one element of the list in that field:

```yaml
version_from:
  type: json
  url: https://example.com/apps.json
  version: data.apps[app_id=38].items[platform=mac][max:version].version
  download: data.apps[app_id=38].items[platform=mac][max:version].channels[channel=official].download_url
```

- **`[key=value]`**, one to four times, keeps the elements that are an object whose own field `key` is `value`: exactly that text, that whole number (`38`, without leading zeros, at most 15 digits), or that `true` or `false`. `null`, a missing field, a fraction, a list and an object never fit. A value is 1 to 60 letters, digits, spaces, `.`, `_`, `+`, `/` and `-`, starts with a letter or digit and does not end in a space.
- **`[max:key]`**, after those or alone, takes from what is left the element with the highest version in its own field `key`. That field must be a version in every element left: text of at most 12 numbers of at most 12 digits joined by `.`, or a whole number. They are compared number by number, a missing one counting as 0, so `6.10` is above `6.9`, and `6.1` equals `6.1.0`.
- **Exactly one element, or nothing.** When the field is not a list, when no element fits, when several fit without a `[max:key]`, when an element left has no such version, when two share the highest, or when the element chosen has no version text at the `version` path, a reader has no version and no download, so no update. It never takes the first one.
- **Version and download from one element.** A path holds at most one `[max:key]`. When `version` or `download` has one, both must be the same text up to and including it; the recipe check refuses anything else. A recipe with only a `version` path may hold one too.
- A choice stands instead of an index, never next to one on the same field. Leave the recipe out when a path has a form you do not know.

### `uninstall`

Every list has at most 50 entries, without repeats. Paths never hold `..` or wildcards, with the one exception below. With `install.bundle`, `remove` holds at most 20 bundles, each in one of the places `install.bundle` may name, and `pkgutil` at most 20 IDs. With `kind: tool`, `pkgutil` is required, holds at most 20 IDs and names `install.receipt` (a prefix with `*` only as that same string); `remove` holds at most 20 symbolic links, each `/usr/local/bin/<name>` or below `/usr/local/share/man/`, `/usr/local/share/zsh/site-functions/`, `/usr/local/share/bash-completion/` or `/usr/local/share/fish/`, and only for a tool with its own folder; `remove_user_data` may also name exactly `~/.config/<name>` or `~/.<name>`. A reader removes a tool's receipt files as README "Command-line tools" says.

| Field | Type | Meaning | What a reader does |
| --- | --- | --- | --- |
| `quit` | list of bundle IDs | The processes of this app | Quit them before removing |
| `remove` | list of paths under `/Applications/` or `/Library/` | What the install put on the Mac | Remove them. The first `/Applications/*.app` here (or `install.app`) is where the app is |
| `launchd` | list of launchd labels | The agents and daemons the install added | Stop and unload them (`launchctl bootout`) |
| `pkgutil` | list of package IDs | The package receipts the install added | Forget them (`pkgutil --forget`) |
| `remove_user_data` | list of paths under `~/Library/` | The user's own data of this app | Remove **only when someone explicitly asks**, never by default |
| `vendor_script` | path inside the bundle: `Contents/` and at most 20 plain names, at most 300 characters | Only with `install.bundle`: the vendor's own uninstall script, sealed in its signed bundle | Before removing, run it as root only after the installed bundle passed its full code requirement in place and every folder from `/` to the script is root's alone; first line `#!/bin/bash`, `#!/bin/sh` or `#!/bin/zsh`, no arguments, environment only `PATH=/usr/bin:/bin:/usr/sbin:/sbin` and `LANG`/`LC_ALL=C`, folder `/`. Then remove the bundles in `remove` and forget `pkgutil` yourself, whatever the script did |

One wildcard shape is allowed in `remove_user_data`, for apps that keep data in a folder per version: `~/Library/<Application Support|Caches|Logs>/<folder>/<prefix>*`, with exactly one `*` at the end and a prefix of at least three characters that ends in a digit (`~/Library/Caches/JetBrains/GoLand20*`). A reader lists only that one folder, compares names as a literal prefix, skips links, removes nothing when a folder on the way is a link, and removes nothing when more than 20 entries match.

## `versions.json`

What this repository's own check last saw of every app: the version the app itself says, the link and what the server said about the file. Every recipe can have an entry; a new app gets one within a few runs. What an entry is worth depends on the recipe's `version_from`: for `extract` and `page` a Mac depends on it, for `github`, `sparkle`, `json`, `electron` and `redirect` it says what the vendor's own source said when the check ran, and a Mac still reads that source itself. Top level: the head (without `expires_at`), `versions`, and sometimes `seen`. An example is in the [README](../README.md#versions-are-not-in-the-catalog-with-one-small-exception).

| Field | Type | Required | Meaning | What a reader does |
| --- | --- | --- | --- | --- |
| `id` | recipe ID | yes | The recipe this entry is for | Use the entry only when the trusted `recipes.json` has this `id` |
| `version` | text, at most 60 | yes | The version the app itself says, under the recipe's `version_key`: always the app with the recipe's bundle ID, also for a recipe with an installer app (never the installer's own version). It may be written differently from the version in the vendor's feed | `page`: the version that is installed from `download`. Every other type: show it |
| `download` | https URL | yes | The link of the file the check saw, always one the recipe's source can name: the recipe's fixed `install.download`; for `page` a link that fits its pattern; for `github` a release file of the recipe's own repository with its `asset` name; for `electron` a file in the update file's own folder. Only for `sparkle` without `install.download` and `json` with a `download` path is it any https link | `page`: refuse it unless it fits the pattern in the recipe's `install.download`, then download it. Every other type: never take the link to install from here; use the recipe's own source |
| `size` | whole number, bytes | no | The server's `Content-Length` of that file | With `last_modified`: a HEAD request that shows the same two means the server still serves this file |
| `last_modified` | time | no | The server's `Last-Modified` of that file | See `size` |
| `etag` | text, a strong ETag | no | The server's `ETag` of that file | Recognises the file when `size` and `last_modified` are not both there; with both, the same `size` and the same `etag` are also the same file when the date differs (a CDN whose nodes disagree on the date of one file) |
| `app_signed_at` | time | no | When the vendor signed the app (Apple's timestamp in its signature) | Show it; the nearest thing to a release date |
| `first_seen` | time | no | The `generated_at` of the build that first published this version | Show it |
| `last_seen` | time | no | The `generated_at` of the last build that confirmed the entry | Show it; older than the file's `generated_at` means nobody confirmed the entry since. A recipe with `check: daily` in its CI-only `ci-overrides/<id>.yaml` (such as Adobe's) is checked at most once a day, so up to a day old is normal there |

- **Only a `page` entry decides what is installed.** Every other entry is something to show and report, never a reason to install: an install takes the link from the recipe's own source, checks the app, reads the version from the app itself and installs only when that is newer than what is there.
- **A `page` entry names the file to install**, so its link must fit the recipe's pattern and the app in the download must be at least the entry's `version`, also for a new install. That stops a server from handing out an older build the developer once signed. A `page` recipe without an entry has no version and cannot be installed yet.
- **Why an entry has no hash.** CI reads most versions from a few kilobytes of the file, so it has no hash of the whole file, and a file behind a fixed link changes before anyone could hash it. A hash would add nothing a reader does not check already: a file that is not the developer's own, or that was changed, fails the check of the developer's signature, Team ID, bundle ID and notarisation, and if a developer's own build were malicious, CI would have hashed that same build. Files published before this carried a `sha256` per entry; a reader that required it skips entries without one and needs an update.
- **No entry** means the check has not read the app (yet), not that the app has no version. For an `extract` recipe fall back to watching the download with a HEAD request; for a recipe whose source a Mac reads itself nothing changes.
- **The three dates decide nothing.** They are for showing.
- **`seen`** (lines of `id`, `version` and optionally `first_seen`) is the build's own memory of versions whose entry is gone for now. A reader has no use for it and must not read a line as a version.

## How the catalog keeps itself current

This is what the checks of this repository do, written down so that a reader can follow every step and knows what a mark in `status.json` means. Some of it is not built yet; what is not is marked *(coming)*.

**Where things are.** `main` holds the recipes as people reviewed them, unsigned. Nothing signed is ever committed to a branch. A publish is a release: the catalog (`catalog.json`, `recipes.json`, `mdm.json`) as the GitHub Release `catalog-<sequence>`, and `versions.json` and `status.json` on `https://cdn.openapprepo.com/`. Every published file is signed.

**How often.**

| What | When |
| --- | --- |
| The catalog | Once a day, in the run of 05:23 UTC, when it says something new, and always before it has less than 7 days left. A recipe merged into `main` is in the catalog after the next daily publish, not before |
| `versions.json` and `status.json` | Every hour |

**How a version is read.** Never by installing the app. A recipe whose version cannot be read from a source or from the vendor's file without installing it is not added (see the [app policy](app-policy.md)).

- For every type except `extract`, the source the recipe names is read every hour, as a Mac would read it.
- For `extract`, every hour one HEAD request per download is compared with the published entry (ETag, `Last-Modified`, size). Only a file that changed is downloaded and opened, on Linux: of a `pkg` or `zip` only the parts that hold the version, of a `dmg` the whole file (for a recipe with `install.pkg`, the version in the package that fits it, a `*` included). A package in a `zip`, also the only one at its top, is read by range when it is stored uncompressed; when it is compressed the whole file is downloaded. About 5 GB is downloaded whole per run to read new versions (at least 2.5 GB per group of 8 apps, so more when many files changed at once; the largest download of a group is read first, so it always fits), and at most 5 GB more to confirm that a file whose date moved still holds the same version; what does not fit waits for the next run. A file that cannot be read keeps the entry as it was, with its `last_seen`, and is tried again the next run. CI does not check the signature of what it reads: that is for the reader, on the download it installs.
- Whatever these steps produce is checked again (`checkVersions`) before it is signed: they open vendor files and have no key.

**When a new version is tested on macOS.** Every hour at most 2 apps with a new version or file are installed on a macOS runner, one job each, the ones waiting longest first: about 48 a day. That reads the install itself and the MDM facts (`mdm.json`); when the facts changed, they are committed on the default branch and published with the next daily catalog; the app's history shows what changed. Checking the icon of every new version, and testing apps without a new version again in turn with what is left of the day, is *(coming)*.

**When an app is deprecated.** Only when a maintainer decides it, for a reason in the [app policy](app-policy.md). No check does it by itself: not for an app that is quiet for long, and not for one whose install test fails. The checks report such an app, and it stays in the catalog until a person has decided.

The decision is a file `deprecated/<id>.yaml` (`tools/deprecated.ts`): `id` (the file name), `reason` (one line of at most 300 characters, saying which reason of the policy applies), optionally `successor` (the recipe that replaces the app: a later major version or the vendor's new app; it must be a recipe that is not deprecated itself), optionally `last_day` (`YYYY-MM-DD`: the vendor announced the end ahead, so the app is offered and updated as before through that day, UTC, and the mark comes after it; a warning of its version check gets no issue any more), `deprecated_by` (the maintainer's GitHub login), `deprecated_on` (`YYYY-MM-DD`), and optionally `issue` (the `Removal: <app>` issue) and `pull_request`. Taking the file away ends the mark. It is not in the recipe on purpose: a reader leaves out a recipe with a field it does not know, and a deprecated app must stay removable by its recipe.

### When an app may have stopped

Every day `.github/workflows/discontinued.yml` (`tools/discontinued.ts`) looks for signs that an app stopped. **Nothing in the published files changes by them**: a sign is not a reason by itself ([app policy](app-policy.md)), and a maintainer checks with the vendor and decides.

| Sign (`kinds`) | What is seen | Worth |
| --- | --- | --- |
| `homebrew` | Homebrew marks the cask `discontinued`, `unmaintained`, `no_longer_available` or `moved_to_mas`. Its other reasons, such as `fails_gatekeeper_check`, are rules of its own and only a line in the report | An issue |
| `archived`, `repository-gone` | The app's GitHub repository is archived, or does not exist any more | An issue |
| `statement` | A new sentence of the vendor that the app stops ("Example is discontinued", "this project is no longer maintained"), on the homepage or in the repository's description, README or latest release. Only English. A sentence that was already there when the check first looked at the app is only a line in the report | An issue |
| `page` | The homepage answers 404 or 410, or leads to another site, on 3 days. One that already did when the check first looked at the app is only a line in the report | Together with another weak sign |
| `download` | The version or download could not be confirmed for a week | Together with another weak sign |
| `quiet` | No release for longer than 365 days, or the recipe's `min_update_frequency` when it has one, **by the real release date**: when the developer signed the app, else the date of the file, else the date in the vendor's update feed (`pubDate`, `releaseDate` or `pub_date`, only when the feed is about that same version), else the GitHub release, else the day Homebrew got that same version, else `first_seen`. Or, for an app without a term of its own, much [quieter than usual](#how-often-an-app-normally-comes-out). Not when Homebrew has a newer version: then the recipe may read an old source | Together with another weak sign |

- **One issue per app**, "Discontinued? &lt;app&gt;", with the label `discontinued` and the evidence with its dates. Its text is what holds now; a sign that came or went is added as a comment, once. At most 5 are opened per run.
- **One open issue of all checks together.** Has the app an open `Version check: <id>` issue, then that one becomes this issue, with what the version check says in a part of its own, and the other way round a new warning goes into this issue. When one of the two is over, the issue stays open for the other. An open `Removal: <app>` issue of a person gets the evidence as a comment.
- **Closed issues are read first.** An app that had an issue before gets the same one opened again, and a new one names the earlier issues about that app.
- **A maintainer decides with a label**, and `.github/workflows/decide.yml` (`tools/decide.ts`) writes that down as a pull request on the branch `discontinued/<id>`; merging stays with a person. Only a label from someone who can merge here counts. Another label replaces the pull request, unless a person pushed to its branch. Such a file can also be written by hand.
  - `app stopped`: `deprecated/<id>.yaml`. The issue has two fields to fill in first: "Last day", when the vendor announced the end ahead (filled in when the vendor's text names one date), and "Replaced by". The issue is then the `Removal: <app>` issue the policy asks for, and gets that title.
  - `app stays`: the finding `discontinued` in [`accepted/<id>.yaml`](../README.md#what-a-person-accepted), for the signs in the issue. A sign from after `accepted_on` asks again.
  - `app finished`: a `min_update_frequency` in the recipe, so that the app is not named again before then (3 years, or a year more than it is quiet already; at most 1825 days), and the finding above for its other signs.
- **The issue closes by itself** after a decision, or once the signs are gone for a week. Closed by a person, it is only opened again for a new strong sign.
- **A new app** is checked too: a request for an app that Homebrew marks as stopped waits for a maintainer, and the recipe check of a pull request (and of a draft) marks it for a person.
- **The weekly maintenance report** lists every app with a sign, every app that is quieter than usual, and every app that is [quiet for long](#a-quiet-app-stays-in-sight).
- **What a run remembers** (`state.json`: when each sign was first and last seen) goes from run to run as the artifact `discontinued`.

### A quiet app stays in sight

An app without a new version for a long time stays in the catalog, and nothing about it changes. It is checked as often as any other: its source or download every hour, its homepage, its GitHub repository and Homebrew's mark every day.

- **The weekly report names it** once its last release is more than 180 days ago, or the recipe's `min_update_frequency` when it has one, by the real release date in the table above. It stays there every week until a new version comes or a person decides.
- **New ones come first.** Apps that came on the list in the last 7 days are shown, and the ones that were there before are folded under them. The report is one issue that is written again, so a list that does not change sends no mail.
- **An app that is often quiet this long** is only on a line below it, with the longest pause it had before.
- **An app whose rhythm is not known** counts from the same 180 days. When its release date is not known either, the days start at `first_seen`.
- **A person decides**: an issue `Removal: <app>` to let it go, or a `min_update_frequency` in the recipe for an app that is finished and works.

**Not checked again:** the signature, the notarisation and the install test of a version that already passed. An app without a new version is therefore not known to still install on a newer macOS, or to still have a certificate that Apple accepts, until a reader installs it. Testing such apps again in turn is *(coming)*.

### How often an app normally comes out

An app of every three weeks that is silent for three months stands out long before it is on the list of quiet apps. So every Sunday `.github/workflows/rhythm.yml` (`tools/rhythm.ts`) measures the rhythm of every app and keeps it in `rhythm.json` on the branch [`rhythm`](https://github.com/openapprepo/oar-catalog/tree/rhythm). It is measured, never chosen: `min_update_frequency` stays what a person decides. It is only for the checks of this repository, so it is in no recipe and in no published file.

- **Where it comes from**, the first of these with at least 7 releases (for a recipe that reads GitHub, GitHub comes first): the git history of `homebrew-cask` (5 years, by its messages, under the cask's old names too), the releases of the app's GitHub repository, the dates in the vendor's appcast, and the versions this catalog saw itself. Each entry has its `source`, the number of `releases` and `since` when.
- **What it says**: `every` (the median pause in days) and `longest` (the longest pause), over the last 3 years, or 5 when those hold fewer than 7 releases. A pause that ended in that time counts whole.
- **Too few releases is unknown**, not a guess: the entry then has no `every` and no `longest`, and only the number of days counts.
- **Quieter than usual** is silent for more than twice the longest pause, and at least 60 days. On the 5 years up to December 2026 that names about one app a week that later had a new version after all.

### When one version is withheld

Sometimes an app that was fine publishes a version that is not: Apple's notarisation is missing or was revoked, the download is signed by another Team ID or its signature is broken, it does not install, or it installs and is broken in use. A reader refuses a download that fails its checks anyway, but it would try again at every check and could not say why. A maintainer then withholds that one version, in a file `withheld/<id>.yaml` (`tools/withheld.ts`):

| Field | Required | Meaning |
| --- | --- | --- |
| `id` | yes | The recipe's ID, also the file name |
| `version` | yes | The version that is withheld, exactly as the recipe's source gives it (and `versions.json` lists it), in quotes |
| `reason` | yes | `not-notarised`, `signature`, `install-failing` or `broken`, as in [`status.json`](#statusjson) |
| `note` | no | One line of at most 300 characters on what is wrong, for maintainers. Not published: a reader words the reason itself |
| `withheld_by` | yes | The maintainer's GitHub login, or `oar-catalog[bot]` when the MDM check set it |
| `withheld_on` | yes | `YYYY-MM-DD` |
| `issue` | no | The issue in this repository about it; published, so a reader can link to it |
| `pull_request` | no | The pull request that added the file |

`status.json` marks the app `withheld` from the next hourly publish, with that version, the reason and since when; `since` stays as long as version and reason stay the same. The mark names one version only: when the vendor publishes another, a reader installs and updates to that one again without waiting for the catalog, and the weekly maintenance report says the file can go. Taking the file away ends the mark. The app stays in the catalog and stays removable; a withheld version is not a reason to deprecate an app.

For a reason under "It is not safe" in the [app policy](app-policy.md) a maintainer adds the file at once, without an issue first.

**The check withholds a version itself** when it can see what is wrong. The hourly MDM check (`.github/workflows/mdm.yml`, `tools/mdm-refresh.ts`) downloads, checks and installs every new version on macOS. When a version of an app that passed before fails on its signature (another Team ID, or a signature that does not verify) or on Apple's notarisation, it opens the issue "Withheld: &lt;id&gt; &lt;version&gt;" and commits `withheld/<id>.yaml` with `withheld_by: "oar-catalog[bot]"`, the reason `signature` or `not-notarised`, and that issue, straight on the default branch. A version that does not install, or is broken in use, still needs a maintainer: the check cannot tell that from a problem of its own runner.

- **It lifts its own hold** once a later version of the app passes the check: it removes the file and closes the issue. A file a maintainer wrote is never changed or removed by it.
- **A person makes the exception.** If the version is fine after all (Apple's notary service was down, say), a maintainer removes the file and accepts that one version in [`accepted/<id>.yaml`](../README.md#what-a-person-accepted), in one pull request. The check then does not withhold that version again; any other version it still does.
- **Once is enough.** A version the check already saw fail is not withheld again, so a hold a person removed does not come back an hour later.
- **Not** when a `withheld/<id>.yaml` is already there, for a recipe that never passed the check (that is a failing check, not a bad version), or for an app whose check failed for another reason (the download, the bundle ID, the install).

**What deprecated means.** The app stays in `recipes.json`, with its `install` and `uninstall`, for 90 more days. It is no longer tested on macOS. Its source is still read like any other, on Linux. A new version does not end the mark: a maintainer does, by taking `deprecated/<id>.yaml` away. After 90 days a pull request takes out the recipe, its MDM facts and its icons.

**What a reader does** with an app that `status.json` marks `deprecated`: no longer check it for updates, no longer offer to install it, and use its recipe only to remove it. Tell the user why and from when.

**When something breaks.** A source that fails, a publish that has not succeeded for 6 hours, or a published catalog that expires within 5 days, is reported in this repository's issues. Every Monday one issue, "Maintenance report" (`.github/workflows/maintenance.yml`, `tools/maintenance.ts`), is written again: the apps whose version was not confirmed for 24 hours, the open run warnings with their age, the apps that are deprecated, fail to install, have a withheld version (and whether that is still the current one), may have stopped or are quiet for long, and the last 7 days of `stats.jsonl`, each list oldest first.

## `status.json`

What the checks of this repository know about the state of each app, beyond its version. Published every hour next to `versions.json`, at `https://cdn.openapprepo.com/status.json`, signed like every other file. Top level: the head (without `expires_at`, like `versions.json`), optionally `issues_url`, and `apps`, one entry per recipe that has something to say. A recipe without an entry has nothing marked.

`issues_url` (optional, an https link without a trailing slash) says where the catalog's issues are: this catalog publishes `https://github.com/openapprepo/oar-catalog/issues`. A reader links an entry's `issue` as `<issues_url>/<issue>`, and only when the file has `issues_url`; it never guesses where another catalog's issues are.

**One set of rules for every catalog.** Any catalog can publish this file, made from the same `withheld/` and `deprecated/` files as here (the app updater does, for own catalogs). The cases in [`tests/status-fixtures/`](../tests/status-fixtures) say what goes in and what must come out, or be refused; `tools/status.test.ts` runs them here, and a tool that writes or reads this file elsewhere runs the same ones. Every catalog sets `deprecated` with the reason `maintainer` only.

| Field | Type | Required | Meaning | What a reader does |
| --- | --- | --- | --- | --- |
| `id` | recipe ID | yes | The recipe this entry is for | Use the entry only when the trusted `recipes.json` has this `id` |
| `install_failing_since` | time | no | Since when the install test of the current version fails *(nothing sets it yet: the install test that does is coming)* | Show it. The app stays in the catalog; a maintainer decides |
| `deprecated` | mapping | no | The app is deprecated | No longer check it for updates, no longer offer to install it; use the recipe only to remove it |
| `deprecated.since` | time | yes | When it was marked | Show it |
| `deprecated.reason` | `maintainer`, `no-update` or `install-failing` | yes | Why. This catalog only sets `maintainer`: a maintainer's decision. The other two (no new version for a long time, no version that installs) stay in the format, but no check here sets them | Show it |
| `deprecated.removed_after` | time | yes | 90 days after `since`: from then the recipe may be gone | Keep the `uninstall` data of an installed app if it should still be removable after this date |
| `deprecated.successor` | recipe ID | no, only with reason `maintainer` | The recipe that replaces this app, such as a later major version or the vendor's new app | Offer it to the user in place of this app, when the trusted `recipes.json` lists it |
| `withheld` | mapping | no | One version of the app is withheld by a maintainer or by the MDM check (see [When one version is withheld](#when-one-version-is-withheld)) | Neither install nor update to that version; keep the version that is installed; tell the user why and since when. Another version is not withheld |
| `withheld.version` | version | yes | The version that is withheld, as the recipe's source gives it | Compare it with the version the source gives, as versions are compared (`.`, `_` and `-` count as the same separator); only that version is withheld. When the installed app is that version, say so too |
| `withheld.since` | time | yes | When it was marked | Show it |
| `withheld.reason` | `not-notarised`, `signature`, `install-failing` or `broken` | yes | Apple's notarisation of the download is missing or was revoked; the download is not signed by the recipe's Team ID or its signature is broken; the version does not install or start on a current macOS; or it installs but is broken in use | Show it, in your own words. A reason you do not know still withholds the version |
| `withheld.issue` | whole number | no | The issue in the catalog's issues about it | Link to `<issues_url>/<issue>` when the file has `issues_url`; otherwise do not show it as a link |

## `mdm.json`

What an administrator needs to allow an app through MDM configuration profiles. The facts say what an app may need **at most**, never what an organisation should grant, and the file never holds a profile. Top level: the head, and `apps`, exactly one entry per recipe in order of `id`. Use an entry only for an `id` the trusted `recipes.json` lists, and only when its `code` names that recipe's bundle ID and Team ID.

Every entry has `id` and `status`, and `status` decides the rest:

| `status` | Other fields | Meaning |
| --- | --- | --- |
| `pending` | none | Not looked at yet. Says nothing about what the app needs |
| `failed` | `reason` | The analysis did not succeed. Says nothing about what the app needs |
| `analysed` | all of the fields below, always | The facts. An empty list means nothing of that kind was found |

`reason` is one of: `download-failed` (the check stopped before a file was downloaded), `not-verified` (the download did not pass every check of the recipe check, so it was not read), `requirement-refused` (reading the app stopped on a designated requirement that is not accepted), `inspect-failed` (reading the app stopped on anything else), `invalid-data` (the stored facts in `mdm/<id>.json` could not be read or did not pass the check).

### An analysed entry

| Field | Type | Meaning |
| --- | --- | --- |
| `analysed.version` | text or null | The app version the facts were read from when they were last written. Not the last version checked: a later version with the same facts leaves the entry as it is |
| `analysed.at` | time | When that was |
| `analysed.source_sha256` | SHA-256 or null | The downloaded file that was read |
| `analysed.method` | `static` or `install` | `static`: read from the download without installing. `install`: also installed on a throwaway Mac, so the launchd jobs the install added are included |
| `analysed.detector` | number, optional | Which detection read the facts. Absent: 1, which read privacy permissions from the Info.plist only. 2 and later also read them from the code (`detected_privacy`). 3 and later also read background items of helper apps inside the bundle and launchd property lists the app writes itself, and put package files at their component's `install-location`. 4 and later also read app extensions, the designated requirement and network provider types of system extensions, the Apple Music usage description (`MediaLibrary`), and which bundles post notifications. 5 and later also read camera, microphone, Bluetooth, location, local network, contacts, calendars, reminders, photos and speech recognition from the code, and count Qt, FFmpeg's `libavdevice` and SDL as bundled runtimes. Facts read with an older detection are read again, also without a new version |
| `analysed.platform` | `macos` or `linux`, optional | Where the facts were read. Absent in facts written before this was recorded; those were read on macOS |
| `analysed.privacy_reread` | `{ at, detector, platform }`, optional | Only `detected_privacy` was [read again](#privacy-read-again-on-linux) after the rest, with a newer detection, from the very file of `source_sha256`. The facts then count as read with that detection when `detector` is 4 or later |
| `code.identifier` | bundle ID | The app's bundle ID, always the recipe's |
| `code.team_id` | Team ID | Always the recipe's |
| `code.designated_requirement` | text | The designated requirement, as `codesign -d -r-` prints it |
| `code.requirement_from` | `app` or `catalog`, optional | `app`: the app's own requirement. `catalog`: the app's own is weaker (for example no Team ID), so this is the standard Developer ID requirement, published only after the app was checked to satisfy it |
| `helpers[]` | list | Code that may need a permission of its own: privileged helpers, login item apps, programs of launchd jobs. May carry another Team ID than the app |
| `helpers[].path` | path | Relative to the app bundle, or for a pkg recipe an absolute path where the package puts it |
| `helpers[].identifier_type` | `bundleID` or `path` | `bundleID`: the helper is a bundle. `path`: it is a bare executable, which has no bundle ID of its own |
| `helpers[].identifier` | text | The helper's signing identifier |
| `helpers[].team_id`, `helpers[].designated_requirement` | Team ID, text | The helper's own, as for `code` |
| `declared_privacy[]` | list of [services](#privacy-services) | The permissions the app declares through usage descriptions in its Info.plist, or from detection 6 only in its localized `InfoPlist.strings`: what it may ask for |
| `detected_privacy[]` | list of `{ service, level, evidence }`, optional | Permissions [read from the code](#privacy-read-from-the-code), with or without a usage description. Absent in facts read before this detection, which then say nothing about these permissions |
| `system_extensions[]` | list of `{ bundle_id, team_id, types }` | System extensions the app brings; `types` holds one or more of `network`, `endpoint_security`, `driver`, `other` |
| `system_extensions[].designated_requirement` | text, optional | Detector 4 and later, when it has an accepted shape: the extension's own requirement, which a content filter or VPN payload matches the provider by |
| `system_extensions[].network_providers` | list of text, optional | Detector 4 and later: the providers from `NEProviderClasses`, without `com.apple.networkextension.`: `packet-tunnel`, `app-proxy`, `filter-data`, `filter-packet`, `dns-proxy` and so on |
| `app_extensions[]` | list of `{ bundle_id, team_id, extension_point, path, designated_requirement? }`, optional | App extensions (`.appex` in `Contents/PlugIns` or `Contents/Extensions` of the app and its helper apps), with their `NSExtensionPointIdentifier` (or ExtensionKit's `EXExtensionPointIdentifier`): what NSExtension, File Provider and single sign-on payloads name. Absent in facts read before detector 4 |
| `kernel_extensions[]` | list of `{ bundle_id, team_id }` | Kernel extensions the app brings |
| `background_items[]` | list | Everything found that runs in the background |
| `background_items[].kind` | `agent`, `daemon`, `login_item` or `unknown` | `unknown`: a launchd label only the recipe names, made by a package script or by the app at run time |
| `background_items[].label` | text, optional | The launchd label; for a login item its bundle ID. Every item has a `label` or a `bundle_id` |
| `background_items[].bundle_id` | bundle ID, optional | The item's bundle ID, when it has one |
| `background_items[].program` | path, optional | The program the item runs, as its property list names it |
| `background_items[].team_id` | Team ID, optional | Who signed that program, when it could be read |
| `background_items[].found_in` | `app`, `package`, `template`, `install` or `recipe` | In the app bundle or a helper app inside it, in the installer package (at its component's `install-location`), as a launchd property list the app carries elsewhere and writes itself when it runs, on the Mac after the install test, or only in the recipe's `uninstall.launchd`. A `recipe` label was not found anywhere else: the app may make it later on, or it is left from an older version. The site lists those apart and does not count them as running in the background |
| `notifications` | true or false | Whether the app can post notifications: a guess from its Info.plist and binaries that errs towards true |
| `notification_senders[]` | list of bundle IDs, optional | Detector 4 and later: the bundles, the app and helper apps inside it, whose own executables, frameworks or dylibs can post notifications. A notifications profile is per bundle ID. `notifications` is true exactly when this list is not empty. Absent in facts read before detector 4 |
| `advice[]` | list of `{ service, target, reason }` | Notes a person added about a permission that cannot be read from the app. The analysis never writes these. `service` is the name of the permission (letters only), `target` is the word `app` or the path of a helper, `reason` is one sentence |

The file holds facts, never a profile: which of them go into a privacy, system extension, background item or notification profile, and how broad a rule is, stays the administrator's choice.

### Privacy services

`declared_privacy` holds only these, each the service name of the privacy profile (`com.apple.TCC.configuration-profile-policy`) or, for `Bluetooth`, `LocalNetwork` and `Location`, of the app settings declaration of macOS 27 (`com.apple.configuration.app.settings`, `Privacy.PermissionDefaults`); in the privacy profile `Bluetooth` is `BluetoothAlways`:

`AddressBook`, `AppleEvents`, `Bluetooth`, `Calendar`, `Camera`, `LocalNetwork`, `Location`, `MediaLibrary`, `Microphone`, `Photos`, `Reminders`, `SpeechRecognition`, `SystemPolicyDesktopFolder`, `SystemPolicyDocumentsFolder`, `SystemPolicyDownloadsFolder`, `SystemPolicyNetworkVolumes`, `SystemPolicyRemovableVolumes`.

Screen Recording, Accessibility, Input Monitoring, Full Disk Access and App Management have no usage description in an app, so they never show up in `declared_privacy`: macOS asks for them when the app calls a guarded API. They are read from the code instead, in `detected_privacy`. From detection 5 on, the code is read for the services with a usage description as well: the usage description says what the app may ask for, the code whether it does.

### Privacy read from the code

`detected_privacy` comes from every Mach-O file of the app (main executable, helpers, XPC services, login items, frameworks, Node and Python modules) and of everything its package installs, and from the JavaScript of an Electron app (`app.asar`). Nothing is run. Each item has one of these services: `Accessibility`, `ListenEvent` (Input Monitoring), `PostEvent`, `ScreenCapture` (Screen Recording), `SystemPolicyAllFiles` (Full Disk Access), `SystemPolicyAppBundles` (App Management), and from detection 5 on `Camera`, `Microphone`, `Bluetooth`, `Location`, `LocalNetwork`, `AddressBook` (Contacts), `Calendar`, `Reminders`, `Photos` and `SpeechRecognition`, at the strongest of these levels found for it:

| Level | Meaning | Examples |
| --- | --- | --- |
| `requested` | The app's own code checks or asks for the permission, or opens its pane in Privacy & Security. An app does that only when it means to use it | `CGRequestScreenCaptureAccess`, `CGPreflightScreenCaptureAccess`, `AXIsProcessTrusted`, `IOHIDRequestAccess`, `CGPreflightPostEventAccess`, `x-apple.systempreferences:…?Privacy_AllFiles`, Electron's `isTrustedAccessibilityClient` and `askForMediaAccess("camera")`, `requestWhenInUseAuthorization`, `requestFullAccessToEventsWithCompletion` |
| `used` | The app's own code calls an API that macOS only allows with the permission | ScreenCaptureKit (`SCShareableContent`, `SCStream`, `SCScreenshotManager`), `CGDisplayStreamCreate`, `CGWindowListCreateImage`, `AXUIElementSetAttributeValue`, `CGEventPost`, reading `com.apple.TCC/TCC.db`, Electron's `desktopCapturer`, `AVCaptureVideoDataOutput`, `AVAudioRecorder`, `CBCentralManager`, `CLLocationManager`, `NWBrowser`, `CNContactStore`, `PHPhotoLibrary`, `SFSpeechRecognizer` |
| `possible` | An API that needs the permission only for some uses, or a hit only inside a bundled runtime the app may not use that part of: a web engine (Electron, Chromium, CEF, Firefox, where a web page can ask to share the screen), Qt (its modules, their Python bindings and plugins), FFmpeg's `libavdevice`, SDL, a Java runtime, WebRTC | `CGEventTapCreate` (Input Monitoring only when it listens to keys), `addGlobalMonitorForEventsMatchingMask`, `SCStream` in `Electron Framework`, `CNContactStore` in `QtCore`, `EKEventStore` (calendars or reminders) |

`evidence` lists up to five places that showed that level, as `<path>: <name>`, so an administrator can check them. A name only counts as a whole word, and a name in a file is not proof the code runs: these are what the app may need at most, like `declared_privacy`. A person can still add what the code does not show in `advice`.

### Privacy read again on Linux

When a detection only changes the privacy an app shows (`tools/mdm.ts`: `DETECTOR` goes up, `FULL_DETECTOR` stays), the rest of the facts needs no new look: the signature, notarisation and install test were done on macOS for the file the facts were read from. Detection 5 changed what is read from the code; detection 6 added the usage descriptions an app has only in its localized Info.plist files (`Contents/Resources/<language>.lproj/InfoPlist.strings`), as Chrome, Edge, Brave and the other Chromium browsers do. `tools/mdm-reread.ts` then reads only the privacy again, on Linux: it downloads the app, reads it only when its SHA-256 is `analysed.source_sha256`, unpacks it with 7-Zip 25 or later (disk images, zips, flat packages and their payloads; nothing is mounted, run or installed) and reads the code the same way the macOS analysis does. It replaces `detected_privacy`, adds what the localized Info.plist files of the app and of its login items declare to `declared_privacy` (detection 6 only adds to what macOS read), sets `analysed.privacy_reread` (when, which detection, `linux`), and leaves everything else as macOS read it. Facts read before `FULL_DETECTOR`, a vendor that serves a newer file, an image 7-Zip cannot open, or an app whose code only exists after its package's scripts ran are left out; the hourly runs read those with the current detection at their next version, or a backfill does.

The workflow runs it by hand only: `.github/workflows/mdm.yml` with `linux_privacy`, every app it can in one run, 40 apps per Linux job with a read-only token and no secrets, into the one batch pull request (`mdm/_backfill`). Facts that came out the same are written as well, so each file says which detection read it; `analysed.platform` says where the rest was read (`macos`).

## What a profile can manage: `mdm-capabilities/capabilities.json`

The facts in `mdm.json` say what an app may need. Whether a configuration profile can grant it, and how, depends on the macOS version: Apple adds payload keys, deprecates them (in macOS 27 the privacy profile's `Camera`, `Microphone`, `Accessibility`, `BluetoothAlways` and `SpeechRecognition`, in favour of the `com.apple.configuration.app.settings` declaration) and limits some to a few values. `mdm-capabilities/capabilities.json` holds that half, read from Apple's own schemas ([apple/device-management](https://github.com/apple/device-management), branch `release`) for the keys `mdm-capabilities/mapping.yaml` names. A profile for an app follows from the two together. The file is in this repository and not published yet; it is not signed.

`.github/workflows/mdm-capabilities.yml` reads Apple's schemas every day and opens a pull request (branch `mdm-capabilities/apple`) when the file changes. The pull request lists the capabilities that changed, and the keys Apple added, deprecated or removed in a payload the mapping follows, so a person decides whether the mapping needs a line for them.

| Field | Meaning |
| --- | --- |
| `schema` | `oar.mdm-capabilities.v1` |
| `apple.version`, `apple.commit` | The release Apple's schemas were at (from the first heading of their `CHANGES.md`) and its commit |
| `capabilities[].id` | Stable name, for example `pppc.ScreenCapture` or `app-settings.privacy.Camera` |
| `capabilities[].kind`, `.type`, `.key` | `profile` with its `PayloadType`, or `declaration` with its `Type`, and the key as a dotted path below the payload (`ANY` for a dictionary keyed by app) |
| `capabilities[].macos` | `introduced`, and when present `deprecated` and `removed`: the key's own, else its payload's |
| `capabilities[].requires` | `supervised`, `user_approved_mdm` (profiles), and `channels`: `device`/`user` for a profile, `system`/`user` scope for a declaration |
| `capabilities[].values` | The values a profile can give. For the privacy profile these come from the mapping where Apple only says it in prose: `Camera` and `Microphone` only `Deny`, `ScreenCapture` and `ListenEvent` only `Deny` or `AllowStandardUserToSetSystemService`, the others `Allow` or `Deny` |
| `capabilities[].fact` | The field of `mdm/<id>.json` that says whether an app needs it, as `<field>` or `<field>:<value>`; `null` when the facts hold nothing for it yet |
| `capabilities[].gap` | What an administrator still has to know that the facts do not hold |
| `payloads.<type>` | Per followed payload its schema file, its macOS support, every key that exists on macOS and those deprecated there, to compare with the next release |

## A profile per app: `tools/profile.ts`

`node tools/profile.ts <id> --version <n> --date <YYYY-MM-DD> --out <dir>` makes the configuration profiles of one app from its facts (`mdm/<id>.json`) and `mdm-capabilities/capabilities.json`, for the release Apple's schemas are at: only the newest macOS is supported. The publish workflow publishes them with `tools/profiles.ts`, below.

- **Review before deploying.** The facts are what an analysis found in the app, not what an organisation needs, so the profiles can grant more than is wanted or necessary. The site says so above every download, and the privacy part carries `REVIEW` in its name and its description.
- **Three parts,** each a `.mobileconfig` an administrator deploys on its own, for the capabilities that exist on that release, deprecated ones included (they still work, also on a Mac that is not supervised). A part is only made when the facts give it something to grant, and the site names the parts an app does not have:
  - **`<App-Name>_Permissions_v<n>`** grants no access to data. System and kernel extensions by Team ID and bundle ID. Managed login items: one rule per background item something showed exists, `BundleIdentifier` for a login item and `Label` for a launchd job, each with `TeamIdentifier` set to the Team ID that signed it (the app's when that is unknown); never a rule for a whole Team ID, which would allow every item that vendor signs. Labels only the recipe names are left out. Screen Recording and Input Monitoring as `AllowStandardUserToSetSystemService`: a standard user may turn them on, nothing is turned on. That is the most Apple lets a profile do for these two; there is no `Allow` for them.
  - **`<App-Name>_Privacy-REVIEW_v<n>`** turns privacy services on without asking: each service the app's code shows (`detected_privacy`, at any level: `possible` too, since whether the organization wants it is for its administrator to decide), or that a person confirmed for the app in `advice`. A service that has a usage description (contacts, calendars, Bluetooth, location and the like) also needs it declared in the Info.plist (`declared_privacy`), since macOS ends an app that calls such an API without one; the usage description alone puts nothing in. Full Disk Access goes in like any other service the code shows. Services a profile can only deny (`Camera`, `Microphone`) and `AppleEvents`, which needs the receiving app, are left out. The description names the evidence of each service.
  - **`<App-Name>_Notifications_v<n>`** turns notifications on, as banners and not on the lock screen, for each bundle in `notification_senders`. Every key of that payload is enforced, so the user can change none of them while it is installed.
- **The app settings declaration.** The macOS 27 privacy defaults (`Camera`, `Microphone`, `Location`, `LocalNetwork`, `Bluetooth`, `Dictation`, `Accessibility`) are a declaration, not part of a `.mobileconfig`: on the same evidence as the privacy part, it is written as `<App-Name>_Privacy-REVIEW_v<n>.app-settings.json`, for an MDM that sends declarations to supervised Macs. The user sees one consent prompt and can decline it. Deploy either it or the privacy part for a service, not both.
- **Names.** `PayloadDisplayName` `<App Name> – <Part> v<n> (schema <Apple's version>, <date>)`; `PayloadIdentifier` `com.openapprepo.profile.<id>` for Permissions, `com.openapprepo.profile.privacy.<id>` and `com.openapprepo.profile.notifications.<id>` for the others, the same for every version so a new one replaces the old on the Mac, with `.privacy`, `.system-extensions`, `.kernel-extensions`, `.login-items` and `.notifications` per payload. Versions made before the parts were split have everything in the Permissions profile; deploying a newer Permissions profile replaces it and so takes away what moved to the other parts. Every `PayloadUUID` is derived from the identifier and the version, so the same input gives the same file byte for byte.
- **`hash`.** SHA-256 of what all parts grant, without version, date or UUIDs: it changes exactly when the profile does, whether through the app's facts or through Apple's schemas.

### Publishing them: `tools/profiles.ts`

Every hourly run of the publish workflow moves the profiles on from the branch `profiles` (never merged into main) and serves them on Pages:

| URL | Schema id | What it is |
| --- | --- | --- |
| `https://cdn.openapprepo.com/profiles/index.json` | `oar.profiles-index.v1` | Every app with a profile: `id`, `name`, `current` version, its `date` and `file`, and the Apple schema version |
| `https://cdn.openapprepo.com/profiles/<id>/index.json` | `oar.profiles.v1` | The app's last 10 versions, newest first |
| `https://cdn.openapprepo.com/profiles/<id>/<file>` | | A version's `.mobileconfig` files and `.app-settings.json`, never changed once published |

- **A new version** comes only when the `hash` changed. A run with the same facts and the same grants, also for a new app version or a new release of Apple's schemas that changes nothing for this app, keeps the current one.
- **Per version:** `version`, `date`, `file` (Permissions), `privacy_file`, `notifications_file` (absent in versions made before the parts were split), `declaration` (each `null` when there is nothing for it), `schema` (Apple's version), `app_version` (the version the facts were read from), `causes`, `added` and `removed` (grants, as `<capability> <value>`), `grants`, `hash`, and `facts_sha256` and `schema_commit` to tell the cause next time.
- **`causes`:** `app` when the app's facts changed, `schema` when Apple's schemas did, both, or `generator` when only how profiles are made changed.
- **Kept:** the last 10 versions per app, whatever macOS release they were made for, since only the newest is supported. An app whose facts are pending or failed keeps what it has, and so does an app that left the catalog. An app with nothing to grant has no profile.
- **Not signed.** An MDM signs a profile when it sends it; an administrator reviews a profile before uploading it.
- **On the app page.** `tools/site.ts` reads this run's `profiles/<id>/index.json` and puts the files under MDM configuration profiles, with a line that says they are for administrators and organizations (at the top of a wide page, and last on a narrow one such as a phone): always the same four rows, one per file of the current version (a file the app has none of keeps its row and says why), with what it does, what is in it and why (from `grants` and the MDM facts), and below it the versions kept, each with its `app_version`, `schema`, `causes` and what it grants differently. With `--checked <mdm-checked.json>` (the MDM check's state, which the publish workflow fetches) it also says for the app's latest version whether it was checked and the current profile applies (`facts: same`, or the checked facts are the ones in this build), whether it was not checked yet, whether its facts changed and are not in `mdm/` yet, or whether its check failed.

## Exceptions: files only CI reads

Folders next to `recipes/` that only this repository's CI reads. They are never published and a reader never needs them: what they decide shows up in the published files as ordinary data. Why they exist and how to add a new kind: [README](../README.md#exceptions-files-only-this-repositorys-ci-reads).

| Folder | Keys | Effect on the published files | Checked by |
| --- | --- | --- | --- |
| `deprecated/<id>.yaml` | `id`, `reason`, `successor`?, `last_day`?, `deprecated_by`, `deprecated_on`, `issue`?, `pull_request`? | `status.json` marks the app `deprecated`, after `last_day` when there is one | `tools/deprecated.ts` |
| `withheld/<id>.yaml` | See [When one version is withheld](#when-one-version-is-withheld) | `status.json` marks that one version `withheld` | `tools/withheld.ts` |
| `declined/<id>.yaml` | `id`, `name`, `homepage`, `reason`, `declined_by`, `declined_on`, `issue`?, `pull_request`?, `upstream`? | An app request for the same app waits for a maintainer, with this reason in its comment; the app must not have a recipe | `tools/declined.ts`, `tools/precheck.ts` |
| `accepted/<id>.yaml` | See the README | A finding of the recipe check is no longer asked; with `discontinued`, the daily check opens no issue for the app | `tools/accepted.ts`, `tools/discontinued.ts` |
| `ci-overrides/<id>.yaml` | `id`, `reason`, and at least one of `download_template` (an https link with `{version}`, `{digits}`, `{underscored}`, `{1}`..`{9}`) and `check` (`daily`) | `download_template`: the `download` of the recipe's entry in `versions.json` is built from the version. `check: daily`: the entry is confirmed at most once a day | `tools/ci-overrides.ts` |

## The other files

| File | Schema id | What it is | Described in |
| --- | --- | --- | --- |
| `<file>.sig` | `oar.signature.v1` | The detached signature of a file: one ECDSA P-256 and one ML-DSA-65 signature, both required | [README](../README.md#checking-a-published-file-yourself) |
| `catalog-keys.json` | `oar.catalog-keys.v1` | The public keys: per key `kid`, `alg` and `public_key_pem` | [README](../README.md#checking-a-published-file-yourself) |
| `icons-manifest.json` | `oar.icons-manifest.v1` | Per icon of an icon release its `id`, `size`, `sha256`, `offset` and `length` in the zip | [README](../README.md#icons) |
| `changes.json` | `oar.changes.v1` | The last 100 changes, for people. Not signed; no reader should act on it | [README](../README.md#where-the-catalog-is-published) |
