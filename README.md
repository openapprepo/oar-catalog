# oar-catalog

An open catalog of macOS apps, part of OpenAppRepo. For every app it records, as plain data, what the app is, where its vendor publishes it, how to find its latest version and how to install and **uninstall** it. The goal is one shared, reviewed source of good data about macOS apps that any tool can use: an update tool on a Mac, an MDM or a script.

The app updater mentioned in this repository is a separate app that reads this catalog. It is not part of the openapprepo project.

> **Beta: signing is not yet secure.** The catalog will be signed in Google Cloud KMS, so that the private key never leaves the key service. During the beta it is still signed on the CI runner itself, with a development key kept as a CI secret of this repository. That is not secure: anyone who can run a workflow here with that secret can sign a catalog. Do not rely on the signature for production use until signing has moved to Google Cloud KMS.

## Why

Projects such as [Installomator](https://github.com/Installomator/Installomator) and [Homebrew Cask](https://github.com/Homebrew/homebrew-cask) showed how much the Mac community gains from a shared, open list of apps and how to get them. This catalog is inspired by both and starts from their public data (see [NOTICE](NOTICE)). It adds what we missed for managing Macs:

- **Data, not scripts.** A recipe is a small YAML file with fixed fields and no shell, so any tool in any language can read it, and every change can be reviewed.
- **Identity you can check.** Every recipe names the bundle ID and the Team ID of the only developer whose signature counts.
- **Uninstalling, too.** Every recipe says which processes to quit and which files to remove, and keeps user data apart so that it is only removed when someone explicitly asks.
- **Signed.** The published files carry a detached hybrid signature (ECDSA P-256 and ML-DSA-65), so a reader can tell that what it fetched is what this project published.

## Principles

1. **A single Mac can check for updates with the recipe alone.** Every recipe names the smallest source that says the latest version: a GitHub release, a Sparkle appcast, a vendor's JSON feed or the file name a download redirects to. A Mac reads that source itself; it needs no server and never downloads an app only to learn its version.
2. **One list with every version and link.** On top of that, this repository publishes `versions.json`, a signed list of versions and download links, so a Mac can learn in one request what is current instead of asking every vendor. It lists every app in the catalog: the version this repository's own check read from the app and the link of the file it checked. For the apps whose vendor publishes the version nowhere but inside the app, or names the current link only on a web page, it is the only place a Mac can learn it; for the others it says the same as the vendor's own source, checked once for everyone.
3. **Small and stable.** The recipes change when a recipe changes, not when an app does. All recipes are in one file, `recipes.json`, that a Mac fetches whole.

## What is published

From the recipes CI builds signed files with the icons next to them:

- `recipes.json`: the full recipes, for anything that installs, updates or removes apps.
- `catalog.json`: the display data per app (name, vendor, bundle ID, Team ID, category, icon), for showing a list of apps.
- `versions.json`: the version list described above.
- `mdm.json`: per app what an administrator needs to allow it through MDM profiles (see [MDM facts](#mdm-facts)).
- `status.json`: the apps that are deprecated or have a version that is withheld, with why and since when (see the [field reference](docs/reference.md#statusjson)).

**Every field, in one place.** [`docs/reference.md`](docs/reference.md) lists every field of these five files: its type, its values, what it means and what a reader does with it. The same is in [`schemas/`](schemas) as JSON Schema, one per file, for a program that wants the format as data (see [Schemas](#schemas)). Start there when you write a tool, or point a language model at it.

## What a recipe looks like

```yaml
# recipes/google-chrome.yaml
id: google-chrome                 # the file name, lowercase with hyphens; never changes
name: Google Chrome
vendor: Google LLC                # as in the app's Developer ID signature
bundle_id: com.google.Chrome      # how a Mac recognises the installed app
team_id: EQHXZ8M8AV               # the only developer whose signature counts
homepage: https://www.google.com/chrome/
description: Web browser from Google.
category: browsers

install:
  format: dmg                     # dmg | pkg | zip | tar
  app: Google Chrome.app          # what to copy out of the dmg, zip or tar; "<folder>/<App>.app" installs into that folder of /Applications
  download: https://dl.google.com/chrome/mac/universal/stable/GGRO/googlechrome.dmg
  version_from:                   # how the latest version is found, without downloading the app
    type: json                    # the vendor's own JSON feed
    url: https://versionhistory.googleapis.com/v1/chrome/platforms/mac/channels/stable/versions/all/releases?filter=fraction%3E0.01,endtime=none&order_by=version%20desc
    version: releases[0].version  # where the version is in that feed
  blocking: [com.google.Chrome]   # ask the user to quit these first
  self_updates: true              # the app also updates itself

uninstall:
  quit: [com.google.Chrome]
  remove:
    - /Applications/Google Chrome.app
  remove_user_data:               # only when explicitly asked, never by default
    - ~/Library/Application Support/Google/Chrome

aliases: []
sources:                          # where the data came from; optional, to find the app quickly there
  installomator: googlechromepkg  # the matching Installomator label, when there is one
  homebrew: google-chrome
```

`install.app` is a path relative to the root of the dmg, zip or tar. A `tar` (a tar archive compressed with gzip, bzip2 or xz) always names an app and takes no package or installer; what it may hold is in [A tar archive](docs/reference.md#a-tar-archive). `install.pkg` is one too, for a package in a dmg or zip (in a zip only a flat package, a file: an unpacked folder is not read-only as a disk image is, so a reader refuses a bundle package there); where the vendor puts the version in the package's folder and name it may hold a `*` there, one per folder or name (Adobe Acrobat Reader: `AcroRdrDC_*_MUI/AcroRdrDC_*_MUI.pkg`), and a reader installs it only when exactly one package in the image or zip fits. A zip without `app`, `pkg` and `installer` installs the only package at its top, for a vendor whose package name changes in a way a `*` does not cover (`App(6.1.2).pkg`); with none or more than one there, a reader refuses. When `install.app` has exactly one folder (`KiCad/KiCad.app`), the app is installed in that folder of `/Applications` (`/Applications/KiCad/KiCad.app`), and `uninstall.remove` names that path; without a folder it goes to `/Applications/<App>.app`. A `pkg` is installed whole by macOS's installer; the recipe check finds the app in the expanded package by its bundle ID. When no `*.app` folder in the package has that bundle ID, a component's payload that is itself the bundle (`<component>.pkg/Payload/Contents/Info.plist`, as some vendors build it) counts as the app. The component's `PackageInfo` must give an install location in `/Applications` with at most two folders between (`/Applications/<App>.app`, `/Applications/<folder>/<App>.app`, or a temporary folder such as `/Applications/OpenVPN Connect/tmp/OpenVPN Connect.app` that the package's scripts move the app out of); it only names the app. Where the app ends up is checked after the install test at the same place the Mac looks: the `install.app` folder or the first `/Applications/*.app` in `uninstall.remove` (one folder at most). The checks of bundle ID, Team ID and notarisation are the same either way, with one difference for a `pkg`: notarisation counts for the package itself, not for the app inside the expanded package or the app it installed, which Gatekeeper refuses to assess as an app for some vendors ("the code is valid but does not seem to be an app"; Engine DJ). Their code signature, bundle ID and Team ID must still hold, and a Gatekeeper refusal is reported as a note. The app updater does the same: for a `pkg` it checks the package's notarisation before it runs it. The installed app is checked as root, as the app updater checks it, because some installs leave files only root can read. Some packages ship their app packed: the payload's app has no executable yet (Adobe Acrobat Reader: `Contents/MacOS.7z` instead of `Contents/MacOS`), and the package's scripts unpack it on install, sometimes under another name. Then the recipe check only matches the bundle ID in the payload, and reads the app's signature, version and MDM facts from the installed app, which Gatekeeper must accept as an app; such a recipe is only checked with the install test. A draft takes Team ID and vendor from the package's Developer ID Installer certificate and the installed name from the package's `PackageInfo`. The app updater needs nothing new for it: for a `pkg` it checks the package and reads the installed app's version.

A recipe is **data, never code**: there is no shell in it and every field has a fixed shape. `tools/recipe.ts` checks this and refuses unknown fields, paths with `..`, removal outside `/Applications`, `/Library` or `~/Library`, and any `version_from` that is not one of the fixed types. Paths have no wildcards, with one exception for apps that keep their data in a folder per version: a `remove_user_data` entry may have the shape `~/Library/<Application Support|Caches|Logs>/<folder>/<prefix>*`, such as `~/Library/Caches/JetBrains/GoLand20*`. It has exactly one `*`, at the end; one literal folder between the root and the name; a prefix of at least three characters that ends in a digit, so it never reaches a sibling edition with a longer name; and no `?`, `[]`, `\`, or empty, `.`, `..` or hidden path component. There is no wildcard under `Preferences`. A reader lists only that one folder, compares names as a literal prefix, skips links, removes nothing when a folder on the way is a link, and removes nothing when more than 20 entries match.

### Installer apps: `install.installer`

Some vendors ship only an installer app: a dmg or zip with `Install <App>.app` and no app or package to copy. Homebrew and Installomator run such an installer with a command line written in the cask or label. A recipe here holds no command line: it names the installer app and a **kind** from a fixed table in the code (`INSTALLER_KINDS` in `tools/recipe.ts`), and the kind fixes which program inside the installer runs and with which arguments:

| `kind` | Program inside the installer app | Arguments | For |
| --- | --- | --- | --- |
| `installbuilder` | `Contents/MacOS/installbuilder.sh` | `--mode unattended` | InstallBuilder installers (iZotope Product Portal) |
| `logitech-options` | `Contents/MacOS/logioptionsplus_installer` | `--quiet` | Logi Options+ (online and offline installer) |
| `autodesk-fusion` | `Contents/MacOS/Fusion Client Downloader` | `--quiet` | Autodesk Fusion |
| `expressvpn` | `Contents/MacOS/ExpressVPN` | none | ExpressVPN |
| `adobe-creative-cloud` | `Contents/MacOS/Install` | `--mode=silent` | Adobe Creative Cloud (`Install.app` in the offline disk image); always installs `/Applications/Utilities/Adobe Creative Cloud/ACC/Creative Cloud.app` |

```yaml
install:
  format: dmg
  installer:
    app: Install Product Portal.app
    kind: installbuilder
uninstall:
  remove:
    - /Applications/iZotope Product Portal.app   # the app the installer installs: this is what is checked
```

- **Before it runs:** the installer app must carry the recipe's Team ID and be notarised, and hold the program of its kind. Its bundle ID is not checked; it is not the app's.
- **How it runs:** as root, without questions, only the program and arguments of its kind. Nothing of the recipe ends up on the command line, so a recipe can only start code the vendor signed, in the one way the table allows. That is the same trust as a `pkg`, whose scripts also run as root.
- **After it ran:** the app at the first `/Applications/<App>.app` or `/Applications/<folder>/<App>.app` in `uninstall.remove` (required with an installer) is checked like any installed app (for a kind with a fixed place, that place; see below): bundle ID, Team ID, notarisation, version. The recipe check reads the app's version, MDM facts and icon there, before it uninstalls again.
- **With `extract`:** the version in `versions.json` is read from the installer app, so use `extract` only when the installer carries the app's version; otherwise use the vendor's feed.
- **A kind with a fixed place:** Adobe's Creative Cloud installer always puts the app three folders down, at `/Applications/Utilities/Adobe Creative Cloud/ACC/Creative Cloud.app`, deeper than the one folder a recipe may otherwise name. That place belongs to the kind in the code, not to the recipe: a recipe of the kind must name exactly it in `uninstall.remove`, and a reader checks the app there. It opens no deeper paths for any other recipe. The version in `versions.json` is, as for every app, the version of the app with the recipe's bundle ID, never of the installer: Creative Cloud's `Install.app` (2.14) carries `Creative Cloud.app` (6.11) packed in a zip archive in the image, and CI reads the version there.
- **Not `app` or `pkg` with it,** and not in a `pkg` download. A new kind is a reviewed change to the table, the schema and this README, never a recipe field. A reader that does not know `installer` or a kind leaves the recipe out.

### Packages without an app: `install.bundle`

Some vendors ship a signed installer package whose payload holds no app: macFUSE installs a file-system bundle (`/Library/Filesystems/macfuse.fs`), a framework and a preference pane. A recipe for such a package names, in `install.bundle`, the one bundle that stands in for the app: it carries the recipe's `bundle_id` in its Info.plist, the version under `version_key`, and a signature that satisfies the recipe's bundle ID and Team ID.

```yaml
id: macfuse
bundle_id: io.macfuse.filesystems.fs.macfuse   # the CFBundleIdentifier of the installed bundle
team_id: 3T5GSNBU6W
install:
  format: dmg
  pkg: Install macFUSE.pkg
  bundle: /Library/Filesystems/macfuse.fs
  version_from: {type: github, repo: macfuse/macfuse, asset: "macfuse-*.dmg", tag_prefix: "macfuse-"}
uninstall:
  remove: [/Library/Filesystems/macfuse.fs, /Library/Frameworks/macFUSE.framework, /Library/PreferencePanes/macFUSE.prefPane]
  pkgutil: [io.macfuse.installer.components.core, io.macfuse.installer.components.preferencepane]
  vendor_script: Contents/Resources/uninstall_macfuse.app/Contents/Resources/Scripts/uninstall_macfuse.sh
```

- **Where:** one bundle directly in one of a fixed list of places, with that place's extension: `/Library/Filesystems/` (`.fs`), `/Library/Frameworks/` (`.framework`), `/Library/PreferencePanes/` (`.prefPane`), `/Library/Java/JavaVirtualMachines/` (`.jdk`, a Java development kit), `/Library/Audio/Plug-Ins/HAL/` (`.driver`, an audio driver). The name is plain (not hidden, at most 100 characters, no `/`, `:` or control characters). The list is code (`BUNDLE_PLACES` in `tools/recipe.ts`), the same as the app updater's: a new place is a change on every reader first, never only a recipe. `/Applications` is not on it: an app there is an app recipe.
- **Only a package installs it:** `format: pkg`, a `dmg` or `zip` with `pkg`, or a `zip` with only a package; never with `app` or `installer`.
- **Before the package runs:** the package must be the vendor's (Developer ID Installer, the recipe's Team ID, notarised), and the bundle with the same name in the expanded package, a real folder outside any other bundle, must have the recipe's bundle ID and a valid signature by the recipe's Team ID. Gatekeeper assesses apps only (`spctl` says a file system or framework "does not seem to be an app"), so for a bundle the package's notarisation is what counts.
- **After the install:** the bundle at its path is checked like an installed app, and the reader finds it there only, never elsewhere.
- **Removal:** `uninstall.remove` holds only bundles in the same places (at most 20) and `uninstall.pkgutil` at most 20 receipts. `uninstall.vendor_script`, only for a bundle recipe, names the vendor's own uninstall script as a path inside the installed bundle: a reader runs it as root, with no arguments, a fixed environment and `/` as its folder, only after the bundle passed its full code requirement in place and only when every folder from `/` to the script belongs to root and nobody else may write it; its first line must be `#!/bin/bash`, `#!/bin/sh` or `#!/bin/zsh`. Then the reader removes the bundles itself, the recipe's own bundle last, and forgets the receipts. The recipe check does the same and flags every file of the added receipts that is still there afterwards.
- **Java and audio drivers:** a JDK's `.jdk` folder and a HAL audio driver are signed as bundles (measured on Temurin 25, Corretto 21, Zulu 21, Oracle JDK 27 and BlackHole, December 2026). Use the default `version_key`: their `CFBundleVersion` is a build number. Temurin uses the bundle ID `net.java.openjdk.jdk` for every major version, and Zulu and Oracle have no major version in theirs either, so the catalog holds one major version of such a JDK. Oracle's receipt ID holds the full version (`com.oracle.jdk-27.0.1.1`), so `uninstall.pkgutil` fits one version only. A new audio driver is used, and an old one let go, only after `coreaudiod` restarts.
- **Readers:** the app updater reads these fields and all these places; a reader that does not know them leaves the recipe out. A program without a bundle is a command-line tool, below.

### Command-line tools: `kind: tool`

A command-line tool from the vendor's signed installer package, such as 1Password CLI, has no app and no bundle. It is found by two things together: the package receipt macOS keeps (`install.receipt`), which also gives its version, and its main program at a fixed path (`install.binary`), signed with Developer ID by the recipe's Team ID.

```yaml
id: 1password-cli
kind: tool
component_type: cli
bundle_id: com.1password.op          # for a tool: its key in the catalog, best the receipt or signing ID
team_id: 2BUA8C4S2C
install:
  format: pkg
  receipt: com.1password.op
  binary: /usr/local/bin/op
  binary_identifier: com.1password.op
  version_from: {type: json, url: "https://app-updates.agilebits.com/check/1/0/CLI2/en/2.0.0/N", version: version, download: …}
uninstall:
  pkgutil: [com.1password.op]
  remove_user_data: ["~/.config/op"]
```

- **`kind` and `component_type`:** `kind` is `app` (the default), `bundle` (exactly when `install.bundle` is set) or `tool`. `component_type` (`cli`, `runtime`, `driver`) is a label for a bundle or tool, never for an app.
- **Receipt:** a full package ID, or a prefix of at least 8 characters with one `*` at the end, for a vendor whose receipt ID holds the version; exactly one installed receipt must fit. Its version is the tool's version: the recipe check reads it from the package and fails when it is not the version the source names. A reader never runs the program to read a version.
- **Program:** `/usr/local/bin/<name>`, or a path in the tool's own folder `/usr/local/<folder>/…` (2 to 10 plain names; the folder is not `bin`, `share`, `lib`, `etc` or another shared folder, nor Homebrew's). Never `/opt`. It must be a real file, not a symbolic link, and meet the requirement "Developer ID Application, the recipe's Team ID", plus `binary_identifier` when given (leave it out when the vendor's identifier changes per build, as the AWS CLI's does).
- **Only a package installs it:** `format: pkg`, a `dmg` or `zip` with `pkg`, or a `zip` with only a package; never with `app`, `installer` or `bundle`. Before the package runs: the vendor's package (Developer ID Installer, notarised), exactly one component whose receipt fits, and the program at its path in that component's payload (below the Distribution's `customLocation`, else the PackageInfo `install-location`), meeting the requirement. A package without an installer signature is not taken (GitHub CLI, see `declined/`).
- **Removal (option A):** a reader removes the files the receipt lists, but only directly in `/usr/local/bin`, below `/usr/local/share/man`, the zsh, bash and fish completion folders, or in the tool's own folder; never a file another receipt also lists; and nothing at all when one program among them is not signed with the recipe's Team ID. `uninstall.remove` names at most 20 symbolic links a package script made in those shared places, removed only when they point into the tool's own folder (so only for a tool with one). Then the empty folders of the own folder go, and `uninstall.pkgutil` (required, at most 20, naming `install.receipt`) is forgotten. The recipe check does exactly this and flags what stays.
- **User data:** besides `~/Library/…`, a tool's `remove_user_data` may name exactly `~/.config/<name>` or `~/.<name>`, never a path inside it and never shared folders such as `~/.ssh`, `~/.config` itself or shell files.
- **Updates:** a tool updates in the background like an app; nothing blocks, because a running program keeps its old copy while the package replaces the file.
- **Readers:** the app updater reads `kind`, `component_type` and the tool fields; a reader from before these fields existed leaves such a recipe out, also a bundle recipe that names `kind` or `component_type`. So a recipe with a new field is merged only after the app updater has a release that reads it.

### Informative data: `info`

Data that is only informative, which no reader acts on, goes under a top-level `info` mapping (free contents, at most 2000 characters as JSON), so it never needs a new field. Every other field is part of the format; all of them are in the [field reference](docs/reference.md#the-recipe). A reader should read a recipe whole or not at all: a recipe with a field or a `version_from` type it does not know is best left out, never half applied.

### How the latest version is found

`version_from` is one of seven types. Each type is a small piece of code, reviewed once, never per recipe: a recipe only fills in the fields. The principle behind them: **a client Mac never downloads an app only to learn its version.** So a recipe names the smallest source that says the version. The recipe check here uses it to test the recipe and a client on a Mac uses it to see whether there is something new.

| Type | Fields | Where the version comes from | Read | Used by |
| --- | --- | --- | --- | --- |
| `github` | `repo`, and `asset`: the file's name with a `*` where the version goes (`Rectangle*.dmg`), or a fixed name (`Stats.dmg`); optionally `tag_prefix`: the fixed text before the version in every tag (`core@`, `macfuse-`) | The latest GitHub release, from where `https://github.com/<repo>/releases/latest` redirects to: the tag, without a leading `v`. The download is `https://github.com/<repo>/releases/download/<tag>/<asset>` with the version in its `*`. With `tag_prefix` the tag must start with exactly that text and the version is the tag without it (then without a leading `v`); such a tag may hold `@` inside the prefix, which GitHub may send as `%40` and which is `%40` in the download URL (see below). One HEAD request, not GitHub's API (60 requests per hour per address without a login). A release is not offered before GitHub serves that file | On the Mac | MunkiAdmin, Rectangle |
| `sparkle` | `feed`: the appcast URL, optionally `version`: `shortVersionString` (default) or `version` | The first item of the vendor's Sparkle appcast. Without `install.download` it also gives the download, and the version from `sparkle:shortVersionString`, or with `version: version` from `sparkle:version` (then an item without it gives nothing). With a fixed `install.download` it only gives the version. `version: version` is for a vendor whose appcast names nothing else, or whose short version carries words or brackets (`1.60.1 (92169)`); `sparkle:version` is usually the build number, so such a recipe normally sets `version_key: CFBundleVersion` | On the Mac | iMazing Profile Editor; TeamViewer (fixed download, `version: version`) |
| `json` | `url` of the vendor's JSON, the `version` path in it and optionally the `download` path (field names joined by dots, each optionally with one `[n]`, such as `releases[0].version`, or with a choice from a list, such as `items[platform=mac][max:version].version`, see [Choosing from a list](docs/reference.md#choosing-from-a-list); a name may hold `-` after its first character, such as `build-version`) | The vendor's JSON feed. With a `download` path the feed also gives the download; without it `install.download` is a fixed URL that always serves the latest version | On the Mac | 1Password, Claude (with `download`); Google Chrome (without) |
| `electron` | `feed`: the app's electron-builder update file (`latest-mac.yml`, or a renamed one such as `EnreachContact-arm64-mac.yml`); optionally `asset`: the file's name with a `*` where the version goes, for an update file that lists several architectures; no `install.download` | The update file's top-level `version`, `path` and `sha512` lines, read line by line (not as YAML), each at most once. The download is the file `path` names, or with `asset` the entry of its `files` list with that name (and that entry's `sha512`; electron-builder may list one file several times, which counts as one entry only when every copy has the same `sha512`), because an update file for several architectures names the Intel file in `path`. It is a bare file name with the recipe's format as its extension, in the update file's own folder on the same server; it must have the `sha512` the file names, on the Mac and in the recipe check. For servers that give a new date on every request, where `extract` can never bind a file | On the Mac | Enreach Contact |
| `redirect` | none; `install.download` is a fixed URL | The file name that the download URL redirects to, read with one HEAD request; when a server refuses HEAD (403, 404, 405 or 501 on any hop) it is asked again from the start with a GET whose body is never read (UniFi Endpoint's redirector answers HEAD with 404). One built-in rule, no pattern in the recipe: the first run of numbers joined by `.`, `_` or `-` in the last part of the final URL (`Sonos_90.0-82050.dmg` gives `90.0-82050`) | On the Mac | Sonos |
| `extract` | none; `install.download` is a fixed URL | `versions.json`: the vendor publishes the version nowhere, so the CI of this repository reads it from the app itself and publishes it (see below) | Centrally, by this repository | Google Drive |
| `page` | `url`: the vendor's page that names the current download, optionally `version`: where that page names the version, optionally `folder`: a release folder on a listing (`Blender*/`, or `release-*/macos-arm64/` with literal folders below it); `install.download` is a **link pattern** | `versions.json`: the download link itself changes with every version and only a page of the vendor names it. The CI of this repository finds the link on that page and publishes the link and the version (see below) | Centrally, by this repository | Blender |

**No source at all is not a type.** The bare word `version_from: download` (nothing names the version; a Mac only watches the link for change) was an eighth way once. No recipe used it any more, so the recipe check refuses it now: an app with only a fixed "latest" link is `extract`, which gives it a version in `versions.json`.

**`tag_prefix`, exactly.** For a repository whose tags carry a fixed prefix (`core@13.5.0`, `macfuse-5.5.0`). The prefix is literal: a letter or digit, then letters, digits, `.`, `_`, `@`, `+` or `-`, at most 40 characters, never `..`. A reader on the Mac applies the same steps: in the tag from the redirect only `%40` is decoded to `@`, and any other `%` is refused; the tag must then match `^[A-Za-z0-9][A-Za-z0-9._@+-]{0,99}$` without `..`, start with the prefix (case counts), and have something after it with no `@` in it; that rest without a leading `v` or `V` must be a valid version. Without `tag_prefix` nothing changes: a tag with `@` or `%` is refused as before.

**Only versions made of numbers.** A reader puts two versions in order by their numbers, so every version in this catalog is numbers only: at most 12 of them, each of at most 12 digits, each two joined by exactly one `.`, `_`, `-` or `+` (`1.4.4`, `90.0-82050`, `0.4.30+2`), and nothing else: no spaces, no brackets, no empty part (`1..2`) and no separator at the start or the end (`1.2.`). The separators only separate: `0.4.30+2` is compared as 0.4.30.2. A Sparkle short version with the build in brackets (`1.60.1 (92169)`) does not fit; use the source's `version: version` and `version_key: CFBundleVersion`. A version with a word or a letter in it (`0.1.936-beta`, `2026.11.261430-latest`, `1.26b`, `v2.1.7`, `R 4.6.2 GUI 1.84`) can be installed but never updated, because a reader cannot tell whether another version is newer. The recipe check fails a recipe whose app (under its `version_key`) or source says such a version, the hourly source check warns about one, and `versions.json` never carries one. The way out is usually the app's other key (`version_key: CFBundleVersion`) or another source; the failure names both keys of the app.

**When the app writes a build number after its version.** Some apps put a build number after the version: LM Studio says `0.4.32+3`, RStudio `2026.12.0+298` while its download is named `2026.12.0-298`. Without a field the separators only separate, so `0.4.32+3` is compared as 0.4.32.3. A person may set `version_build: suffix` in such a recipe: then the version is numbers joined by `.`, and at most one build number after `+`, `-` or `_`. Both sides are split the same way, so `0.4.32+3` and `0.4.32-3` are the same version, the version numbers are compared first and the build numbers only when those are equal (`2.0+7` is below `2.0.1+1`), and a reader shows `0.4.32 (build 3)`. A version that does not fit gives no version and so no update, and a reader that does not know the field leaves the recipe out.

**When the app itself never says a plain number.** Some apps carry a word or a build tag in every version, under both keys and at every source: Zen (`1.27.1b`), REAPER (`7.86.0_f6d0464u`), Raspberry Pi Imager (`v2.1.0`), Hopper's public build (`6.7.0-demo`), Adobe DNG Converter (`19.1 (2837)`). For those a person may set `version_number: leading` in the recipe. Then only the number at the start counts, on both sides: at most one leading `v`, then numbers joined by `.` (`1.27.1`, `7.86.0`, `2.1.0`, `6.7.0`). What follows the number is one word of letters, digits, `.`, `-`, `_` and `+`: directly behind it when it starts with `-`, `_`, `+` or a letter, after one space when it starts with a letter (`4.8 R0004`), or in one pair of brackets with at most one space before it (`3.29.2(400)`). So `1.2.3.4b` is `1.2.3.4` and never `1.2.3`, a hash that starts with a digit is never read as part of the version, and a second number after a space (`1.2 3`) is never dropped. The whole version is at most 60 characters; anything else gives no version and so no update, never a guess. The rule is the same in this repository's checks and on the Mac, it gives the same answer when applied twice, and a reader that does not know the field leaves the recipe out. What it cannot do: see a new build of the same version (`19.1 (2837)` and `19.1 (2900)` are the same), or tell a beta from the release with the same number (`2.0b` and `2.0` are the same version), so it is only for an app whose source names releases, never betas, and the recipe check marks every change to the field for a person.

When a version is compared with what an installed app says, `.`, `_` and `-` count as the same separator, so `90.0-82050` from a file name equals the app's `90.0.82050`. For a recipe with a fixed `install.download`, a Mac that cannot get the version from the source falls back to watching the download for change with a HEAD request; it still does not download the app to look inside.

### Versions are not in the catalog, with one small exception

`catalog.json` and `recipes.json` hold recipes and icons, not app versions. That keeps them small and stable: they change when a recipe changes, not when an app does. The recipe check on a pull request makes sure a new or changed recipe finds, downloads, installs and removes its app; after that the [MDM check](#mdm-facts) installs every new version in turn. `catalog.json` carries only the display data: name, vendor, bundle ID, Team ID, category, icon and, when there is one, the Installomator label. The install and uninstall data is in `recipes.json`.

A Mac finds versions itself, through `version_from`. For some apps that is not possible: the vendor has one "latest" link and says the version nowhere but inside the app. A Mac must not download such an app just to look, so for these apps only (`version_from: {type: extract}`, and `page`, see [below](#a-download-link-that-changes-with-every-version)) this repository does it once for everyone and publishes the result in a separate signed file, **`versions.json`** (`oar.versions.v1`). The same file also lists the apps whose version a Mac can read at the vendor (`github`, `sparkle`, `json`, `electron`, `redirect`), checked the same way, so that one signed file names the current version and file of every app:

```json
{
  "schema": "oar.versions.v1",
  "catalog": "oar",
  "sequence": 1796467607,
  "generated_at": "2026-12-05T10:46:47Z",
  "versions": [
    {
      "id": "google-drive",
      "version": "134.0.1",
      "download": "https://dl.google.com/drive-file-stream/GoogleDrive.dmg",
      "size": 139128902,
      "last_modified": "2026-12-03T15:39:51Z",
      "app_signed_at": "2026-12-03T15:31:07Z",
      "first_seen": "2026-12-03T18:02:11Z",
      "last_seen": "2026-12-05T10:00:00Z"
    }
  ]
}
```

- **Every recipe that names a source has an entry.** For `extract` and `page` a Mac depends on it (see below). For a recipe whose source a Mac reads itself, the entry is what the catalog's check saw there: the link that source named, the version the app itself says under the recipe's `version_key` (which may be written differently from the version in the feed). A Mac still reads that source itself and takes neither the link nor the decision to install from the entry; it is for showing, for reporting and for anything that wants every current version in one request. An entry's link is always one its recipe's source can name: the recipe's fixed `install.download`, a link that fits a `page` pattern, a release file of a `github` recipe's own repository named as its `asset`, or a file with the recipe's format in an `electron` update file's own folder. Only where the vendor's feed names the link and nothing in the recipe bounds it (`sparkle` without `install.download`, `json` with a `download` path) is it any https link.
- **New apps come in a few at a time.** Of the apps that have no published entry at all, at most 40 per run are read (another part each run), apart from `extract` and `page` recipes, which always go. So when many recipes are added at once, or the file starts to list apps it did not list before, they fill in over a few runs instead of holding up one.
- **Built every hour** by [`publish.yml`](.github/workflows/publish.yml). For a `page` recipe the vendor's page is read first, to find the link. When that page is the GitHub API (`api.github.com`), the request carries the workflow's read-only token, and only that request: without it every runner shares the 60 requests an hour GitHub allows an IP address and the page answers 403. The token never goes to another host, also not after a redirect, and `tools/versions.ts` removes it from its environment at once. Only the plan job, which opens no vendor file, gets it; the extract job, which opens vendor files, has no token in its environment and reads such a page without one. The recipe check on a pull request does read such a page with the workflow's read-only token (`OAR_GITHUB_API_TOKEN`), since many pull requests share the hosted macOS runners' addresses: `tools/verify.ts` takes it out of its environment before it runs anything, so no installer inherits it, and sends it only to `api.github.com`. A HEAD request per app shows whether the file behind the download changed; only then a Linux runner opens it, without installing or running anything, and reads the version the app itself says under the recipe's `version_key`. It does not check the signature: a reader does that on the download it installs, and the [MDM check](#mdm-facts) does it for every new version on macOS.
- **For `extract`, an entry is something to show, not something to install.** It is the latest version CI saw, for showing and announcing. A Mac never installs because of it: an install downloads the recipe's own `install.download`, checks the app like any install (bundle ID, Team ID, Developer ID signature, notarisation), reads the version from the app itself and installs only when it is newer than what is there. A Mac whose download turns out to be older than the entry (a CDN that still serves the old file) should remember that for that file, so that it does not download it again every round.
- **Each entry describes the file CI saw, as far as the vendor's server tells:** the recipe's `install.download` (for a `page` recipe: the link CI found), and from a HEAD request of it the size (`Content-Length`), the `last_modified` date and a strong `etag`, each only when the server gives it. A server that gives none of them still gets an entry. With a size and a date, or with an ETag, a Mac's own HEAD request can tell whether the server still serves that file (with all three: the same size, and the same date or the same ETag, because the nodes of some CDNs disagree on the date of one file and those of others on its ETag); when it does not, the Mac knows the vendor released something since the last build and keeps watching the download for the version to be named. The HEAD request asks for the file as it is (`Accept-Encoding: identity`), because some vendors otherwise give the size of a compressed copy; such a size is left out.
- **Three dates say how old a version is and how fresh the entry, each only when it is known.** `app_signed_at` is when the vendor signed the app: the timestamp that Apple's timestamp service put in the app's signature, read with `codesign` from the app when the macOS check read it; a version read on Linux has none. It is the nearest thing to a release date that the file itself proves; a vendor usually signs an app minutes before publishing it, but may also publish it days later. A file date (such as that of `Info.plist`) says about the same, but any archive, copy or updater can change it, so it is not used. `first_seen` is the `generated_at` of the build in which this catalog first published this version of the app, so it is usually at most one build (an hour) later than the moment the vendor put the file up. It stays with the entry for as long as the version does, also when the file behind the download or the recipe changes without a new version. Only the job that signs sets it, never the job that opens vendor files. An entry that was already published before the catalog kept these dates has neither until its app gets a new version. `last_seen` is the `generated_at` of the last build that confirmed the entry: the download was reached and is still the file the entry describes, or was read again. Normally that is the file's own `generated_at`. When a download cannot be reached or read, or a page gives no link, the entry stays as that last build left it, with its `first_seen`, and an older `last_seen` shows since when nobody confirmed it; the run warns and opens an issue. For a `page` recipe that keeps the app installable: the entry still names the link and the version CI read there, and a Mac installs nothing older by it. Only an entry that no longer fits its recipe (the recipe changed) goes; the file then remembers the version and its `first_seen` in a short list `seen` (`id`, `version` and, when known, `first_seen`), which only the next build reads, so the same version comes back with the `first_seen` it had. The job that signs reads the published `versions.json` itself for this, and uses it only when its signature checks out with `keys/catalog-keys.json`, so a run whose `plan` job failed keeps the entries and the dates as well. All three dates are for showing; none decides anything, and none is later than the file's `generated_at`.
- **A version number, and for `page` recipes a link within the recipe's pattern.** `tools/versions.ts` (`checkVersions`) is the one place that decides what may be in the file: per entry `id`, `version` and `download`, and optionally `size`, `last_modified`, `etag`, `app_signed_at`, `first_seen` and `last_seen` (nothing else), and per line of `seen` only `id`, `version` and optionally `first_seen`, for a recipe that has no entry; an `id` of a recipe with `version_from` `extract` or `page`, a `version` of at most 60 characters from a small set of characters, and as `download` the recipe's own `install.download` or, for a `page` recipe, a link that fits the pattern there. The file cannot add an app, name another server or change how an app is installed: that is only in `recipes.json`. The job that signs treats what the download step made as untrusted and runs this check before it signs.
- **Own file, own sequence.** `versions.json` carries the `catalog` name and the `sequence` and `generated_at` of its own build, and its own detached signature. It is signed together with the `recipes.json` of that build; published, it may be newer than the `recipes.json` next to it, never older. It has no expiry of its own: for `extract` an entry is only shown, and a `page` entry names a link and the least version a Mac may install from it. A reader should refuse a `versions.json` with a lower sequence than the last one it accepted.

### A download link that changes with every version

Many vendors put the version in the download link (`.../releases/4.2/App-4.2.1.dmg`) and name the current link only on their download page. If the recipe held that link, the recipe would need a reviewed change with every release. So such a recipe holds a **link pattern** and the page, and `versions.json` carries the link:

```yaml
install:
  download: https://cdn.example.com/releases/*/App-*.dmg
  version_from:
    type: page
    url: https://example.com/download
    version: "App-*.dmg"   # only when the page names the version and not the link
```

- **The pattern** is an https URL with one to eight `*` in its path. The host is always written out, so a pattern names one server; there is no query and no fragment. A `*` stands for 1 to 100 letters, digits, `.`, `_`, `+` or `-` inside one path segment: it never takes a `/`, and no segment may be `.` or `..`.
- **A "latest" link that redirects.** Some vendors have a fixed link that redirects to the link of the current version (`https://example.com/download/latest` → `https://cdn.example.com/releases/4.2/App-4.2.1.dmg`). Then `url` is that fixed link and the pattern describes where it redirects to. When a redirect lands on a link that fits the pattern, that is the link; the file itself is not fetched. A Mac then downloads a link that names one version, so the file cannot change between its HEAD request and its download. A redirect to a link that expires (a signed link with a time in it) cannot be used this way; such an app stays `extract`.
- **Finding the link** is built-in code, the same for every recipe; a recipe never holds an expression that is run over the page. The page is read over https only, up to 2 MB. There are two rules:
  - **The page names the link** (no `version` field): the first link on the page that fits the pattern, in the order of the page. Links are the https URLs written out in the page and the `href` values, also relative ones.
  - **The page names only the version** (`version: "LightBurn-v*"`): `version` is the literal text around the version on the page, with one `*` where the version is. A space in it stands for any run of white space on the page, line breaks included, so `<h2 class=""> * Release Notes` also finds a version that stands alone on its own indented line. A version is numbers joined by `.`, `_` or `-` and nothing else, so a pre-release such as `2.1-beta` is never taken. Of every place where that text stands, the highest version is taken, and the link is the pattern with that version in every `*`. It only makes the link: the version in `versions.json` is still the one the app itself says, so the two may be numbered differently (Eclipse's `release.xml` names the release train `2026-12`, the app says `4.42.0`).
  - **A listing with a folder per release** (`folder: "Blender*/"`): some vendors publish every release in its own folder of a plain listing (`https://download.blender.org/release/` holds `Blender5.2/`, `Blender5.3/`, …) and name the file only inside that folder. Then `url` is the listing and `folder` is the folder's name with one `*` where the version is and a `/` at the end. The listing's folder with the highest version is read next (the folder must start a link: right after a quote or a `/`; a folder that is a bare `*/` only right after a quote, so a number in another link's path, such as a footer's `https://www.linkedin.com/company/29561/`, is never taken for a release), and the two rules above apply to that folder's page, with one difference: without `version` the link is the one that fits the pattern with the highest version in the pattern's last `*`, because such a folder usually lists every build of its release (`blender-5.3.0-…`, `blender-5.3.1-…`). Example: Blender, `url: https://download.blender.org/release/`, `folder: "Blender*/"`, `install.download: https://download.blender.org/release/Blender*/blender-*-macos-arm64.dmg`. Some vendors keep a release's builds one level or more down, per platform (KDE's CI builds: `release-26.12/macos-arm64/`). Then `folder` goes on with up to three literal folders after the one with the `*`, each with a `/` at the end and never `.` or `..` (`folder: "release-*/macos-arm64/"`): the listing is searched for the first folder only, and the builds are read from the folder below it. Example: Kate, `url: https://cdn.kde.org/ci-builds/utilities/kate/`, `folder: "release-*/macos-arm64/"`, `install.download: https://cdn.kde.org/ci-builds/utilities/kate/release-*/macos-arm64/kate-release_*-*-macos-clang-arm64.dmg`. Only one folder step, never more: one listing is searched, one folder is read; a Mac sees none of it, only the link in `versions.json`.
- **A vendor that names its download nowhere** (`download_template` in `ci-overrides/<id>.yaml`): some vendors publish only the version and build the link from it in their own tools, with the version written differently (Adobe Acrobat Reader: `current_version.txt` says `26.003.22210`, the installer is `.../AcrobatDC/2600322210/AcroRdrDC_2600322210_MUI.dmg`). Then the app's [CI override](#exceptions-files-only-this-repositorys-ci-reads) gets a `download_template`: the download link with placeholders for the version: `{version}` as it is, `{digits}` without its separators, `{underscored}` with each `.`, `_` or `-` made `_`, and `{1}` to `{9}` for its parts. The recipe stays an ordinary `page` recipe: `url` is the vendor's file with the version, with a `version` mark where that file says more than the version (Creative Cloud's `ccdConfig.json`) and without one where the file is the version alone. The link is built from the version and must fit the recipe's pattern, which is what a Mac checks; the host is always written out. A Mac sees the recipe and the link in `versions.json` and nothing else, so it needs no new field.
- **What a Mac does:** it takes the link from the signed `versions.json`, refuses it unless it fits the pattern of its recipe, and the app in the download must then have the recipe's Team ID and Apple's notarisation and be at least the entry's version, also for a new install. Unlike `extract`, the entry here decides which link is used, so it also sets that least version: a server cannot hand out an older build the vendor once signed. The entry has no hash of the file; see [why](docs/reference.md#versionsjson). Without an entry the app is listed but has no version and cannot be installed yet.
- **What this costs:** for these apps a Mac depends on this repository's job having seen the new version, about an hour after the vendor published it. Use `page` only when no feed (`github`, `sparkle`, `json`, `electron`) and no fixed link exists.
- **Check what the rule picks before you propose a recipe:** the recipe check downloads the link it finds and reports the app's version, but it has nothing to compare that with. A `*` also takes `-`, so a pattern can fit an older release, a beta or a build for another processor. Look at the reported version yourself.
- **What the rules cover:** tried on the download pages of 56 apps whose current link is only found by reading a version from the page, with the `version` text guessed from the file name, they gave a link that exists for 16 (8 named on the page, 8 through the version). A person who picks the `version` text gets further; a page that only shows the version after running JavaScript, or a link with two different numbers in it, is out of reach.

## MDM facts

Administrators who deploy apps through an MDM need, per app, what to allow in configuration profiles: the app's designated requirement, the privacy permissions it may ask for, its system and kernel extensions, its background items and whether it posts notifications. `mdm/<id>.json` holds those facts for one recipe. They are optional help: they never hold back a recipe or a release, and they say what an app may need at most, never what an organisation should grant.

- **Read from the signed app, never run.** `node tools/verify.ts --mdm <dir> <id>...` downloads and checks each app like the recipe check, then reads it with `codesign`, `plutil` and `otool` (`tools/mdm.ts`). For a pkg recipe it reads the whole expanded payload too. With `--install` the launchd jobs the install added are included. Facts are only read from an app that passed every check.
- **Every recipe is listed.** `npm run build` writes `mdm.json` (`oar.mdm.v1`) with one entry per recipe, in order of id: `analysed` (every field present, empty lists where nothing applies), `pending` (not looked at yet) or `failed` (with a fixed reason). A missing or broken `mdm/<id>.json` makes its app `pending` or `failed`, never a failed build. `node tools/mdm.ts check` reports what is pending.
- **Designated requirements are checked.** Only the shape Apple's tools make for a Developer ID app is accepted, for the recipe's own bundle ID and Team ID. When a vendor's own requirement is weaker (for example without a Team ID), the entry carries the standard Developer ID requirement instead, marked `"requirement_from": "catalog"`, and only after the app was checked to satisfy it.
- **Background items show everything found.** Each item has its label, bundle ID, program and the Team ID that signed the program, and says where it was found: in the app, in the package, after the install, or only in the recipe's `uninstall.launchd`. An administrator can then choose how broad a rule to make.
- **New recipes bring their own.** A drafted recipe (an app request) carries `mdm/<id>.json` from the same macOS run that checked it. The step that opens the pull request accepts it only when it passes the same check as the catalog, and writes it again from the checked entry; otherwise it is left out and the app stays `pending`. A recipe added by hand gets them from the re-analysis on app updates below. The fast check on every pull request runs `node tools/mdm.ts check` as a report only.
- **Read again on every app update, written only when the facts change.** Every hour `.github/workflows/mdm.yml` (`tools/mdm-refresh.ts`) reads the facts again of each app that got a new version or file since it was last checked. Whether there is something new is decided on Linux without opening a vendor file: for `extract` and `page` recipes from the version in the signed `versions.json` (only when its signature checks out), for every other recipe from the version its source gives, read as a Mac reads it and only when it is newer (so `25.2` is `25.2.0`, and a feed that lags behind is not new). A source that gives no version, or an app `versions.json` does not list, gets a HEAD request and, when that cannot show the same file, has its download hashed. A source that does not answer waits for the next run. Recipes without analysed facts (no file, `pending` or `failed`) are always taken, first; an analysis that failed is tried again after a week, or at once for a newer version. At most 2 apps per run, one macOS job each, the ones checked longest ago first: the daily macOS budget of about 48 apps, with at most 2 macOS runners for this background work so the others stay free for pull requests and app requests. By hand up to 24. When GitHub has no macOS runner free for a job, that app is taken again in the next run. Such a job still fails the run, so a scheduled or manual run only starts the real run with the workflow's own token (as `github-actions[bot]`, which gets no failure mail); a job that fails for any other reason opens an issue for its cause (the app, or the job plan or open-pr), closed again by the first later run in which that same app or job succeeds. Each app is downloaded, checked and installed again on a throwaway macOS runner with `tools/verify.ts --install --mdm`, in a job with a read-only token and no secrets; the step that opens vendor files has no token in its environment. Only the step after it may write: each file must pass `checkMdmEntry` against the recipe and is compared with the facts it would replace, the order of lists ignored. **When the facts are the same, nothing in `mdm/` changes**: `mdm.json` shares its sequence with `recipes.json`, so rewriting it on every update would make a new catalog release, and every Mac would fetch `recipes.json` again, for each app update. When they differ, the checked entry is committed straight on the default branch, all changed apps of a run in one commit that names per app the version and which facts changed, so the catalog publishes what it detected without waiting for a person (in the next daily catalog, like any change). The commit is made with a token of the catalog's own GitHub App, the one actor the rules of the default branch let commit there; its client ID and key are the variable `MDM_APP_CLIENT_ID` and the secret `MDM_APP_PRIVATE_KEY` of the environment `mdm-publish`, which only deploys from the default branch. An administrator sees on the app's page and in `history/<id>.json` what changed and from which version, and so when a profile has to change. Without that token, when the push is refused, or while it is open, the facts go to one pull request on the branch `mdm/_backfill` instead, which a maintainer merges; a backfill by hand also goes there, and so does a [privacy re-read on Linux](docs/reference.md#privacy-read-again-on-linux) (input `linux_privacy`). Analysed facts are never replaced by a failed analysis or by one whose install test did not finish, and advice a person added stays. What was last checked per app is kept in an artifact the workflow hands from run to run (`mdm-checked`), taken only from its own scheduled or manual runs on the default branch; without it the `analysed` block stands in. Per app it holds the version and file checked, when, the result and, after an analysis, whether the facts were the same (`facts: same`) or were written (`new`). The publish workflow fetches the same artifact so that an app's page can say whether its configuration profile still holds for the latest version. A pull request opened by a workflow does not start the other workflows: `tools/bot-pr.ts` starts its check. By hand the workflow takes recipe ids to read again whatever their sources say.
- **`analysed` says when the facts last changed.** Its `version`, `source_sha256` and `at` name the app version and file the facts were read from when they were written, not the last version that was checked. A later version with the same facts leaves the entry as it is.
- **Published and signed next to `recipes.json`.** `mdm.json` has the same `catalog`, `sequence`, `generated_at` and `expires_at` as the `recipes.json` of its build, is signed with the same key and is an asset of the same catalog release. It is only signed after `tools/mdm.ts` (`checkMdmIn`) has checked it against that `recipes.json`: exactly one entry per recipe, each exactly as `checkMdmEntry` returns it, so nothing unchecked rides along. A change in `mdm/` alone therefore makes a new catalog release, like a change to a recipe. The file holds facts, never a profile: what to grant stays the administrator's choice.

### Who may commit facts on `main`

Changed facts are committed on `main` by the catalog's own GitHub App, never by a person's token and never by the workflow's own `GITHUB_TOKEN`. The rules of `main` let nobody else commit there without a pull request, and the workflow token cannot be let past them on its own: every workflow on every branch has one.

- **What the app may do:** only the repository permission Contents: Read and write, installed on this repository alone, and private to the organisation (installable only on this account). It has no webhook, no code and no server: it exists only to sign in. It is the one bypass actor in the ruleset of `main`.
- **Where its key is:** only in the environment `mdm-publish` of this repository, as the secret `MDM_APP_PRIVATE_KEY`, with its client ID as the variable `MDM_APP_CLIENT_ID`. The environment only deploys from `main`, so a run on another branch or a pull request gets no key. The key is never stored anywhere else, and a service that only starts runs (an hourly trigger, for example) uses a token of its own that may start workflows and nothing more.
- **What a run does with it:** the `open-pr` job of `mdm.yml` makes a token from the key with `actions/create-github-app-token`, asking for `contents: write` only, for this repository only. It writes one commit through the API (GitHub signs it, nothing from the macOS run is checked out), and the token is revoked when the job ends. Every file in that commit passed `checkMdmEntry` against its recipe and was written again from the checked entry.
- **Without the key** (it was never set up, it was revoked, or the push is refused) nothing is lost: the facts go to the one batch pull request (`mdm/_backfill`), which a maintainer merges.

**Setting it up**, once, by an owner of the organisation:

1. Organisation settings → Developer settings → GitHub Apps → New GitHub App. Any name and homepage URL; webhook off; repository permissions: Contents, Read and write, nothing else; "Only on this account".
2. Install the app on this repository only.
3. Repository settings → Rules → the ruleset of `main` → Bypass list: add the app.
4. Repository settings → Environments → New environment `mdm-publish`, deployment branches: `main` only. Add the variable `MDM_APP_CLIENT_ID` (the app's client ID) and the secret `MDM_APP_PRIVATE_KEY` (a private key generated on the app's page). Delete the downloaded key file afterwards.

**Revoking it:** delete the app's private key on the app's page, or remove the app from the bypass list. The next run falls back to the batch pull request.

## Adding an app

Which apps belong in the catalog, which stay and how one is taken out again is in [`docs/app-policy.md`](docs/app-policy.md). In short: the vendor still maintains the app, and people use it or clearly will.

The importer drafts recipes from apps installed on a Mac. It only reads: nothing is downloaded or run. It combines three sources:

- **The installed app:** bundle ID, Team ID and vendor from its signature, and the icon.
- **The Installomator label** with the same app name and the same expected Team ID, when there is one. Labels are read as text and never executed. A fixed download URL is only taken when the label has one without shell in it. A recipe does not need a label: `sources.installomator` and `sources.homebrew` are only there to find the app quickly in those projects.
- **The Homebrew cask:** homepage, description, install artifacts and the `uninstall` and `zap` data.

```bash
node tools/import-local.ts --labels <Installomator>/fragments/labels "/Applications/Some App.app"
```

An app request (`tools/draft.ts`, on a macOS runner) also reads the real download and a few things around it. When the app names its own Sparkle feed, the draft looks at the file the appcast's first item offers: a zip where the request has a dmg or pkg makes the recipe `format: zip` with the app found in that zip; a file of another kind (a tar archive, which is often only the update archive, a delta, unknown) keeps the requested link as a fixed `install.download` with the appcast only for the version, when that link serves the latest version, and otherwise leaves `version_from` as `REVIEW`. A requested link that always serves the latest version, with no feed in the app, first gets a source a Mac reads itself: a `latest-mac.yml` in the folder the link ends in (`electron`, with the dmg or zip from its list), else the file name the link redirects to (`redirect`), each only when it says the version of the app just downloaded. Only without either does it become `extract`, so the version is published in `versions.json` and a Mac knows it without downloading. An uninstaller next to the installer (GPG Suite's `Uninstall.app` beside `Install.pkg`, or `Foo Uninstaller.app`) is never taken as the app. A dmg with no app or package at its top is searched one folder down: an app first (`KiCad/KiCad.app`), else a package (`Adobe Acrobat/Acrobat Installer.pkg`, which `install.pkg` then names with its folder). Only when there is neither does it take a package hidden at the top (Jump Desktop Connect's `.jdc.sparkle_guided.pkg`), and the report asks the reviewer to check it. A zip is searched for an app first, at its top and one folder down, and then for a package in the same places; only a flat package counts there. A package that holds more than one app gives the one named like the request (also when that app is a payload that is itself the bundle), else the one nearest the top of its payload, and the report names the others for the reviewer. For a GitHub source the report says when `releases/latest` redirects to another repository (it moved) and when the latest release has no file of the asset's name.

The draft's uninstall data comes from what the install test sees. Package receipts and launchd jobs that the install added go into `uninstall.pkgutil` and `uninstall.launchd`, and when the app landed somewhere else in `/Applications` than the recipe said, `uninstall.remove` names that place. A draft without `remove_user_data` from the sources gets only the folders macOS names after the bundle ID (preferences, caches, HTTP storage, saved window state, and the sandbox container of a sandboxed app); folders the app names itself, such as one in Application Support, are left to a person. After the test the runner also removes what the recipe missed, so the next app starts from a clean Mac.

Anything the sources do not settle is written as `REVIEW`, and the recipe check refuses `REVIEW` in any field, so a person has to decide it. At the top of each draft is a list of what to check. Always check these:

- **`category`:** pick one from the fixed list.
- **`description`:** rewrite it in our own words where needed.
- **`version_from`:** use the vendor's own feed where there is one (`github`, `sparkle`, `json`, `electron`). An Electron app often publishes `latest-mac.yml` (or `<name>-arm64-mac.yml`) next to its downloads; look for it before choosing `extract`. If there is none and the download redirects to a file with the version in its name, use `redirect`. If the version is nowhere but inside the app, use `extract`. If the vendor ships only an installer app, see [installer apps](#installer-apps-installinstaller): use a kind from the table, or the app inside the download when there is one (many installer dmgs also hold the app or a pkg). If the link itself changes with every version and only a page names it, use `page` with a link pattern; when the vendor keeps one folder per release in a plain listing, add `folder` (see [below](#a-download-link-that-changes-with-every-version)).
- **`remove_user_data`, `pkgutil` and `launchd`:** drop what other apps share, such as a vendor's updater. That is why Google's Keystone is not in the Chrome recipe. Add the app's own folders where the draft only has the ones macOS names.

Run the commands from the root of this repository. Existing recipes are left alone unless you pass `--update`.

**Two apps with the same name.** The recipe ID comes from the name (`Air` → `air`), and Homebrew finds a cask by the app's file name, so two vendors that both ship `Air.app` meet here. The rules:

- **The first app keeps the plain name.** AirLabs' Air is `air`. Because the request precheck finds the Installomator label by name, the app that has a label keeps the label's name.
- **A later app with the same name from another vendor takes the vendor-prefixed name Homebrew uses.** JetBrains' Air is `JetBrains Air`, id `jetbrains-air`, like its cask. The draft takes the name from the app file (`Air.app`), so for now a person sets that name and id by hand.
- **The draft refuses a cask that is evidently another vendor's.** When a cask's `uninstall` or `zap` data names bundle IDs (`quit`, `launchctl`, `pkgutil`, or reverse-DNS names such as `com.jetbrains.air.plist`) and none is the app's bundle ID or shares its vendor prefix (`com.jetbrains`), the draft leaves the cask out and says so at the top. A cask that names no bundle IDs is kept, since there is no evidence either way.

### What merges by itself

Most recipe pull requests are made by the maintainers' own agent, about apps a maintainer already decided on. The workflow [`merge recipes`](.github/workflows/merge-recipes.yml) (`tools/merge-recipes.ts`) approves and merges such a pull request when all of this holds:

- **Whose it is.** Opened by a maintainer or their agent (`TRUSTED`, by account number), from a branch of this repository, and everything on that branch was pushed by them. Who pushed is what GitHub recorded, not the name in the commit. The only exception is the icons the recipe check adds. A draft made from an app request is opened by `github-actions[bot]` and never merges by itself; when the agent has gone over it, it goes into a pull request of the agent's own.
- **What it changes.** Only recipes with their icons and MDM facts, and new files in `declined/` and `deprecated/`. Tools, docs, workflows, the format, `accepted/`, `withheld/`, `ci-overrides/`, and removing or renaming a file stay with a maintainer.
- **Ready, and to `main`.** A draft never merges, so a recipe that waits for a release of a reader stays a draft.
- **Checked.** Every check passed on exactly the commit that is merged, for this pull request and against `main`, with the install test, at most 7 days ago. Nothing merges while the last check of `main` itself failed.
- **No point for a person.** These points of the recipe check are settled without one; every other point, also one added later, waits for a maintainer:

| Point | Merges by itself when |
| --- | --- |
| New recipe | Always, with the other rules here |
| Changed install or uninstall data | The app keeps its name, bundle ID, Team ID, homepage and `major_upgrade`, and reads from no new place |
| The download is not on the homepage's site | Installomator expects the same Team ID, or the Homebrew cask downloads from the same place |

A recipe pull request that does not merge by itself gets one comment that says why. One such recipe holds back its whole pull request, so give it one of its own.

**To hold back one pull request,** add the label `hold`. Only a maintainer can undo it: taken off by anyone else, the pull request still waits for a maintainer. **To stop it all,** delete the variable `AUTO_MERGE` of the environment `recipe-merge`: the workflow then only says what it would do. What was merged is in the catalog after the next daily publish, so until then a revert reaches no Mac.

**Why this is safe enough, and what is left.** The workflow runs only `main`'s own code, reads a pull request as data and has a read-only token. It approves and merges as a GitHub App of its own that is not on the bypass list: the rules of `main` still ask for an approval of the last push, and the app's approval is that one. The app cannot merge a change to a workflow, as it has no permission for that. What is left is trust in the agent: whoever takes over its account can get a recipe in without a maintainer, for an app that is signed, notarised by Apple and passes the install test. A point the check finds only by running a vendor's installer can also be hidden by that installer, on the machine that writes the report.

**Setting it up**, once, by an owner of the organisation, and the environment before the workflow is on `main` (GitHub otherwise makes one without a branch rule):

1. Repository settings → Environments → New environment `recipe-merge`; deployment branches: Selected branches, `main` only.
2. Organisation settings → Developer settings → GitHub Apps → New GitHub App. Webhook off; repository permissions: Contents and Pull requests, both Read and write, nothing else; "Only on this account". Install it on this repository only. Do not add it to the bypass list.
3. In the environment: the variable `MERGE_APP_CLIENT_ID` (the app's client ID) and the secret `MERGE_APP_PRIVATE_KEY` (a private key generated on the app's page). Delete the downloaded key file afterwards.
4. Look at a run of `merge recipes`: it says what it would do. Then add the variable `AUTO_MERGE` with the value `on`.

### Many apps at once

This repository has no job that drafts a whole list of apps. Whoever wants to add many apps does so in their own fork and opens a pull request, which the recipe check checks like any other: every recipe it changes is installed, in groups of 8, each group in its own macOS job. Keep such a pull request small, a few apps at a time: macOS runners are the expensive part.

Every macOS job runs on GitHub's hosted image `xcode-27`: macOS 27 on Apple Silicon, the newest macOS GitHub offers as generally available, so apps are checked on the macOS a new Mac gets. `tools/workflows.test.ts` keeps every job on either `ubuntu-latest` or that one label; when a newer macOS image becomes generally available, change it there and in the workflows together.

**A change to the check itself** (`tools/recipe.ts`, `tools/verify.ts`, `tools/accepted.ts` or the workflow) is not run on every recipe on macOS. Every recipe is checked on Linux instead: its source still gives a version and a download, and a zip or pkg whose version CI reads still gives one from the file. On macOS a sample of 8 is installed, another 8 for each pull request. The run's summary lists what the Linux check found. By hand (`workflow_dispatch`) the check still takes any list of recipes, or all of them.

### What a person accepted

The recipe check marks some points for a person. Most are about the pull request itself (a new recipe, changed install data) and are asked every time. Some are about the app, and would come back unchanged with every check of that recipe: a signature that is valid, but that `codesign --strict` refuses, one version that the MDM check withheld because its signature or notarisation did not check out, or signs that the app stopped. When a maintainer has looked at it and accepts it, that is written down in [`accepted/<id>.yaml`](accepted):

```yaml
id: xmplify
findings:
  - finding: strict-signature
    kinds:
      - Disallowed xattr com.apple.FinderInfo
      - resource fork, Finder information, or similar detritus not allowed
    reason: Why this is accepted, as checked fact.
    accepted_by: a-maintainer    # GitHub login
    accepted_on: "2026-12-11"
    pull_request: 111            # optional: where it was accepted
  - finding: not-notarised       # or signature
    version: "4.2.0"             # the one version that is accepted, in quotes
    reason: Why this version is fine after all, as checked fact.
    accepted_by: a-maintainer
    accepted_on: "2026-12-21"
    reference_url: https://github.com/openapprepo/oar-catalog/issues/1234   # optional: the issue the check opened
  - finding: discontinued
    kinds:                       # the signs in the issue: homebrew, archived, repository-gone, statement, page or download
      - homebrew
    reason: Why the app stays, as checked fact (what the vendor says).
    accepted_by: a-maintainer
    accepted_on: "2026-12-23"
```

- **What is accepted is the kind of complaint, not the files.** `kinds` are `codesign`'s own words without paths. The files it names differ per version and per run; the report says how many there are.
- **The check then reports the point as "Accepted before"**, with the reason and who accepted it, and does not ask for a person. It asks again as soon as `codesign` complains about anything that is not in `kinds`, and for every complaint the check does not recognise.
- **A withheld version is accepted for that version only** (`not-notarised`, `signature`, with `version`). The MDM check then does not withhold it again, and the maintainer removes `withheld/<id>.yaml` in the same pull request ([reference](docs/reference.md#when-one-version-is-withheld)). The recipe check itself still fails such a version: a reader refuses it anyway.
- **An app that looks stopped stays** (`discontinued`) despite the signs in `kinds`, up to `accepted_on`. The daily check then opens no issue for them ([reference](docs/reference.md#when-an-app-may-have-stopped)); a later sign, such as a new statement of the vendor, asks for a person again. For an app that is only quiet, set `min_update_frequency` in its recipe instead.
- **Only these findings can be accepted** (`strict-signature`, `discontinued`, and `not-notarised` or `signature` for one version). Any other hard failure (wrong bundle ID, an install that fails) can never be.
- **Nobody accepts a finding unseen.** A pull request that adds, changes or removes a file in `accepted/` is checked for that recipe and gets the point "changed: accepted/&lt;id&gt;.yaml", which itself cannot be accepted. The merge by a maintainer is the acceptance; the file's history says who and when.

`npm test` checks every file in `accepted/` (`tools/accepted.ts`).

## Exceptions: files only this repository's CI reads

Some apps need handling that the recipe format does not have, and should not get, because every reader of the catalog would then have to learn it. Such an exception lives next to the recipe in a folder of its own, one file per app, and only this repository's CI reads it. A Mac, an MDM or any other reader sees ordinary recipes and entries, so an exception never needs a schema change or a new version of a reader. The two exceptions a reader does notice, `deprecated/` and `withheld/`, reach it only as a mark in `status.json`, which a reader that does not know a mark ignores.

| Folder | In one sentence | What it does | Read by | Apps now |
| --- | --- | --- | --- | --- |
| [`deprecated/<id>.yaml`](deprecated) | "This app goes out." | A maintainer took the app out of the catalog, with a reason from the [app policy](docs/app-policy.md); `status.json` marks it `deprecated` | `tools/deprecated.ts` | See the folder |
| `withheld/<id>.yaml` | "Do not install this one version." | The MDM check (for a bad signature or notarisation) or a maintainer withholds one version of an app that fails Apple's notarisation, its signature check or its install, or is broken in use, while the versions before it were fine; `status.json` marks it `withheld`, and a reader neither installs nor updates to that version until the vendor publishes another one or the file is taken away. Fields: [reference](docs/reference.md#when-one-version-is-withheld) | `tools/withheld.ts` | See the folder, when there is one |
| [`declined/<id>.yaml`](declined) | "This app does not get in, for now." | A maintainer decided not to add an app that was requested, with why, what would change it and where it was discussed (`issue`, `pull_request`, and `upstream` when the vendor was asked); a new request for the same app (id, name or homepage) is not drafted on its own but waits for a maintainer, with that reason in its comment | `tools/declined.ts`, `tools/precheck.ts` | See the folder |
| [`accepted/<id>.yaml`](accepted) | "We looked at this warning and it is fine." | A maintainer accepted a finding of the recipe check (such as a valid signature that `codesign --strict` refuses), so it does not come back with every check; or the app stays although there are signs that it stopped | `tools/accepted.ts`, `tools/discontinued.ts` | See the folder |
| `ci-overrides/<id>.yaml` | "Our CI handles this app differently." | Each difference is a field of its own, with the file's `reason` saying why; see the list below | `tools/ci-overrides.ts`, `tools/versions.ts` | Adobe Acrobat Reader, Adobe Creative Cloud |

They are kept apart on purpose. `deprecated/`, `withheld/`, `declined/` and `accepted/` record a maintainer's decision about the app or a finding; `ci-overrides/` changes how the CI works for the app.

**What a CI override can change.** A file has `id` (the recipe's ID, also the file name), `reason` (one line: why this app needs it) and at least one of these:

| Field | Value | What it does |
| --- | --- | --- |
| `download_template` | An https link with placeholders for the version | For a vendor that names its download nowhere: the link is built from the version the recipe's `page` reads. See "A vendor that names its download nowhere" above |
| `check` | `daily` | The vendor is asked at most once a day instead of every hourly run: once the entry is confirmed it is left alone for 23 hours, with the `last_seen` it has (`DAILY` in `tools/versions.ts`). Its `last_seen` can be up to a day old |

A new kind of difference in how the CI handles an app (another check frequency, its own runner, and so on) is a new field here, with a row in this table, a check in `tools/ci-overrides.ts` and a test, not a new folder.

**Adding a new kind of exception.** First see whether it is a new field of `ci-overrides/`. Only a new kind of maintainer decision gets a folder of its own, in the same shape, so it is as easy to find and to review:

- One folder `<kind>/`, one file `<id>.yaml` per app, named after the recipe it belongs to, with a `reason` of one line that says why this app needs it.
- One module `tools/<kind>.ts` that checks every file (unknown keys refused, the recipe must exist and fit), with a test, run by `npm test`.
- A row in the table above, starting with what the folder means in one plain sentence, and in [docs/reference.md](docs/reference.md#exceptions-files-only-ci-reads), and a short subsection below for the vendor when it needs explaining.
- A pull request that adds or changes such a file is reviewed and merged by a maintainer, like a recipe.
- Only when a reader really cannot do without it does it become a recipe field, with a schema change and a matching change in the readers.

### Adobe

Adobe is the only vendor with a CI override so far: both apps have a `download_template` and `check: daily`.

- **Only three Adobe apps have a recipe:** Adobe Acrobat Reader, Adobe Acrobat and Adobe Creative Cloud. Every other Adobe app (Photoshop, Illustrator, Premiere Pro, and so on) is installed and updated through Creative Cloud and gets no recipe of its own: a reader such as the app updater leaves them to Creative Cloud.
- **No page names the download:** Adobe publishes only the version (`current_version.txt` for Reader, `ccdConfig.json` for Creative Cloud), and its own tools build the link from it. A `download_template` does the same; see "A vendor that names its download nowhere" above.
- **Checked once a day, not every hour:** `check: daily`. The maintainers chose this, to keep the requests to Adobe's servers down. Its `last_seen` in `versions.json` can be up to a day old, which is normal for these two.
- **Nothing else is different:** the versions are numbers only, as for every app, and a Mac checks the download (pattern, Team ID, notarisation, version) as for every other `page` recipe.

## Build and sign

```bash
npm ci && npm test && npm run build
```

`npm run build` checks every recipe and icon and writes into `dist/`:

| File | Schema | What it holds | Read by |
| --- | --- | --- | --- |
| `catalog.json` | `oar.catalog.v1` | Per app the display data: name, vendor, bundle ID, Team ID, category, icon and the Installomator label (`labels` is empty when the recipe names none) | Anything that shows a list of apps |
| `recipes.json` | `oar.recipes.v1` | The full recipes, exactly as checked: also where to download an app and how to install and remove it | A tool on a Mac that installs, updates or removes apps |
| `mdm.json` | `oar.mdm.v1` | Per recipe the [MDM facts](#mdm-facts): designated requirement, privacy permissions, system and kernel extensions, background items, notifications; `pending` or `failed` where there are none yet | Anything that helps an administrator allow apps through MDM profiles |
| `icons/` | | A 512 and a 128 pixel AVIF per app; their path, SHA-256 and size are in `catalog.json` (see [Icons](#icons)) | Anything that shows the apps |

The three files carry the same `catalog` name, `sequence` (never goes down), `generated_at` and `expires_at` (14 days after the build). `versions.json` has the sequence of its own build, which is the same or higher: it is renewed more often than the others. `recipes.json` and `mdm.json` are separate files, each signed on its own, because a reader of `oar.catalog.v1` refuses unknown fields and a reader that only installs apps does not need the MDM facts.

**Size.** Every Mac fetches the whole `recipes.json` again after each change, so it is kept small on purpose: the build fails when `recipes.json` or `mdm.json` would be above 10 MB, and `versions.json` is not written above 2 MB. Readers can rely on these limits and refuse anything larger.

### Schemas

[`schemas/`](schemas) holds a JSON Schema (draft 2020-12) for each of the five files, named after the file's `schema`: `oar.catalog.v1.schema.json`, `oar.recipes.v1.schema.json`, `oar.mdm.v1.schema.json`, `oar.versions.v1.schema.json` and `oar.status.v1.schema.json`. Every field in them has a description, so a program, an editor or a language model can learn the format from the schema alone. `npm run build` copies them to `dist/schemas/`, and they are served at `https://cdn.openapprepo.com/schemas/<name>`, which is also their `$id`.

A schema describes the shape of a file; it is not the check and it is not signed. The checks are `checkRecipe`, `checkMdm`, `checkVersions` and `checkStatus`, which also enforce what a schema cannot say, such as which `version_from` types take an `install.download`. A reader should never fetch a schema to decide what to accept. `tools/schema.test.ts` keeps both in step: every file a build writes must fit its schema, and a field or fixed value that the checks know and the schema does not (or the other way round) fails the tests. So a change to the format changes the schema and [`docs/reference.md`](docs/reference.md) in the same pull request. To check a file by hand:

```bash
node tools/schema.ts schemas/oar.recipes.v1.schema.json dist/recipes.json
```

### Icons

Every app has two icons, `icons/<id>-512.avif` and `icons/<id>-128.avif`. AVIF keeps them small (about 11 KB at 512 pixels and 3 KB at 128, against 143 KB and 16 KB as PNG) and every current browser shows them. In `catalog.json` each app's `icon` names them: `avif_512`, `sha256_512` and `bytes_512`, and the same for 128.

**Only CI makes icons.** `tools/icon.swift` renders the icon of the real app, as macOS shows it, on a throwaway CI runner and writes it with Apple's AVIF encoder (quality 0.85, stepped down to at most 0.45 for a detailed icon that would otherwise exceed the size limit). The catalog never holds icon bytes that a vendor or a contributor supplied. An icon is encoded once and committed; it is not encoded again on later builds, because an encoder on another macOS version may write different bytes and so a different SHA-256.

**A recipe without icons gets them on its pull request, or after the merge.** An app request renders the icons together with the recipe. A recipe written by hand has none, and the build fails without them. On a pull request from a branch of this repository, the recipe check ([`recipes`](.github/workflows/recipes.yml)) renders them: its macOS job runs `node tools/verify.ts --icons-missing <dir>`, which renders the icon only of a changed recipe that lacks one and only of an app that passed, and its job `icons` adds both files to the pull request's own branch as one commit (`node tools/missing-icons.ts push-pr`). That job checks out the base branch, not the pull request, takes only `<id>-512.avif` and `<id>-128.avif` of a recipe without icons, each through `tools/icon-check.ts`, and only while the branch is still at the commit that was checked; it never writes to `main` or an `icons/` branch. GitHub holds the pull_request runs of a push with the workflow's token for approval, so it starts `check.yml` on the new commit itself and removes the held runs (`tools/bot-pr.ts`). Until then the recipe check's Linux job, which runs the tests, puts the test fixture in place of the missing icons in its own copy, so a recipe without icons still gets its format checked and reaches the macOS job; nothing of that stand-in is committed. Look at the icons in the Files tab before you approve. A recipe from a fork gets its icons after the merge: after every push to `main` that changes a recipe, the workflow [`missing icons`](.github/workflows/missing-icons.yml) (`tools/missing-icons.ts`) finds the recipes without both icons. On a macOS runner it downloads and checks each app as the recipe check does, with `node tools/verify.ts --icons <dir>`, and renders the icon only of an app that passed. It then opens one pull request per app, on the branch `icons/<id>`, with exactly its two icons, each through `tools/icon-check.ts`. An app whose branch already exists is skipped, and a run handles at most 20 apps. It can also be started by hand from `main`.

**Every icon is checked without decoding it.** `tools/icon-check.ts` reads only the structure of the file, on every pull request and in every build, and refuses anything that is not exactly what `icon.swift` writes: another format, another size, more than 64 KB (512) or 16 KB (128), an image sequence or grid, an ICC profile, a rotation, Exif, XMP or any other extra item, or data outside the file. `npm run build` also fails on a file in `icons/` that no recipe uses.

**What a reader should do before it shows an icon.** Check the signature of `catalog.json`, then the size and SHA-256 of the icon against `bytes_*` and `sha256_*`, and only then hand it to an image decoder, telling the decoder to accept AVIF only. A reader that decodes icons in a separate process without network or file access limits the damage a decoder bug could do.

**Icon releases.** Once a day, and only when the icons changed, the workflow `icons` makes a GitHub release `icons-YYYYMMDD` with every icon in two zips, `all-icons-128.zip` and `all-icons-512.zip`, and `icons-manifest.json` (`oar.icons-manifest.v1`) with its `.sig`, signed with the catalog key like `catalog.json`. The zips are reproducible and use no compression (AVIF is compressed already), so the bytes of each icon lie in one piece; the manifest names per icon its `id`, `size`, `sha256`, and its `offset` and `length` inside its zip. A mirror, or a build that ships the icons inside an app, checks the manifest's signature, the zip's SHA-256 and each icon's bytes at its offset, and never has to parse the zip. A reader that needs one icon can fetch exactly those bytes with an HTTP Range request. The SHA-256 in the signed `catalog.json` stays the source of trust: a wrong offset gives bytes with a wrong hash. Releases are not deleted, so a reader with an older `catalog.json` still finds its tag. Format and checks: `tools/icon-release.ts`.

`versions.json` is added after the build, by `tools/versions.ts` (`npm run versions -- <step>`), in three steps so that a vendor file is only read when its download changed and the step that reads vendor files never has the signing key. All three run on Linux; macOS is only for the install test, MDM facts and icons:

| Step | Runs on | What it does |
| --- | --- | --- |
| `plan --previous <versions.json> --out <plan.json>` | Linux | Per recipe the link it downloads from now: the fixed link, for a `page` recipe the link on the vendor's page, and for a recipe whose source a Mac reads itself what that source names (resolved as the recipe check does); then one HEAD request of it. Eight vendors are asked at a time. A source that names another link than the published entry puts the recipe on the todo list. Entries of the published `versions.json` whose HEAD still shows the same file (size and date, or ETag) are kept. When the HEAD cannot show that (only the date or the ETag moved, or the server gives neither), the version is read from the file here (`tools/measure.ts`: a few kilobytes of a zip or pkg by range, a dmg whole and opened with 7-Zip, nothing run): the same version keeps the entry with what the HEAD says now, so the extract step is only needed for versions it has not checked before. Reading has a budget of 15 minutes and 5 GB of whole downloads per run; an entry that only reading can confirm and that the budget did not reach stays as it was until a later run (each run starts at another recipe). The other recipes go on the todo list |
| `extract --linux --out <extracted.json> <id>...` | Linux | Reads the version of each app on the todo list from the file itself (`tools/measure.ts`): of a zip or pkg only the bytes that hold it, by range; a tar archive whole; a dmg whole, opened with 7-Zip, and for a recipe with `install.pkg` the version in that package, found the way a Mac finds it (a `*` in `install.pkg` included; more than one fitting package is an error). A package in a zip is read by range when it is stored in it, and from the whole file when it is compressed. For an installer app the version is only read from an app with the recipe's bundle ID: the installer itself when it is that app, else an app inside a zip archive in the image (found by its first bytes, not its name; two different ones give no version). Nothing is installed or run. A reader checks the developer's signature itself, so the entry is a version and a link. `publish.yml` runs it in groups of 8 recipes, at most 3 jobs at a time, sharing about 5 GB of whole downloads per run (at least 2.5 GB per group, the largest download of a group read first so it always fits); what does not fit keeps its entry and comes back the next run. Without `--linux`, on macOS, `tools/verify.ts` checks each download as a Mac would |
| `assemble [--plan <plan.json>] [--extracted <extracted.json or a folder of them>]` | Linux, before signing | Merges both, drops every entry that does not pass `checkVersions` and always writes a valid `dist/versions.json`. Without inputs the list is empty |

A problem at a vendor (a download that cannot be reached or read) is a warning, never a failed run: the app keeps the entry it had, with the `last_seen` of when it was last confirmed, and gets none if it had none; a Mac then falls back to watching its download.

`status.json` is made after `versions.json`, by `tools/status.ts`, from the files in `deprecated/` and `withheld/`, and has the same sequence.

**Statistics.** `plan` and `extract` write one line per app to `stats.jsonl` (`tools/stats.ts`): the step, the app, the outcome (such as `kept`, `read-same`, `read`, `failed` or `no-budget`), the bytes read from the vendor and how long it took. The `stats` job of `publish.yml` adds each run's lines to the file of the run before, keeps 8 weeks and shows the last 7 days in the run's summary. It is this repository's own bookkeeping: an artifact of the workflow, never signed or published.

The same run also checks the sources that a Mac reads itself (`github`, `sparkle`, `json`, `electron`, `redirect`), with `tools/sources.ts`: per recipe the source is resolved as the recipe check does, and the download it names is asked for with one HEAD request, over https on every hop; a server that refuses HEAD (403, 404, 405 or 501) gets a GET whose body is never read. Nothing is downloaded, so whether the app still passes its check is left to the recipe check. A feed that gives no version or a download that is gone (a vendor that renamed its release files) is a warning. On `main` every warning and error of a publish run is shown in its job, and becomes an issue with the label `run warning`: one open issue per app (`Version check: <id>`), and no new one while it is open. A problem with one app becomes an issue at once, except a problem below HTTP (no connection, a timeout, DNS), which only does once it has come back in 3 publish runs in a row, so a feed that did not answer once opens nothing. Every run rewrites the body of that issue (an edit notifies nobody): whether the app warned in the last run, since when, how many runs in a row, and the last message. Once the app has had no warning for 24 hours, the workflow closes the issue with one comment. When the app may also have [stopped](docs/reference.md#when-an-app-may-have-stopped), both are in one issue, `Discontinued? <app>`. The same goes for an extract group that GitHub found no macOS runner for ("The job was not acquired by Runner"): its apps are opened again in a later run, so that only becomes an issue once it has happened in every publish run for 24 hours. Any other warning that is not about one app becomes an issue at once.

To build everything by hand:

```bash
npm run build && node tools/versions.ts assemble
```

### Signing

The catalog has its own key (ECDSA P-256 + ML-DSA-65). Signing writes a detached signature next to each file (`catalog.json.sig`, `recipes.json.sig`, `mdm.json.sig` and, when they are there, `versions.json.sig` and `status.json.sig`; `oar.signature.v1`, one signature per algorithm and both required) and copies the public `catalog-keys.json` into `dist/`. An `mdm.json` that does not pass `checkMdmIn`, a `versions.json` that does not pass `checkVersions`, or a `status.json` that does not pass `checkStatus`, for the `recipes.json` next to it is refused, and then nothing is signed. For now all five are signed with the same key; when the key moves to Google Cloud KMS, `versions.json` gets a key of its own, so that the scheduled job that renews it cannot sign recipes.

**Signing is automatic.** The workflow [`publish.yml`](.github/workflows/publish.yml) builds, signs and checks the catalog every hour. `versions.json` and `status.json` are renewed every hour; the catalog (`catalog.json`, `recipes.json`, `mdm.json`) is published once a day, in the run of 05:23 UTC, when it says something new, so a recipe merged into `main` reaches readers with the next daily run. A maintainer can publish it sooner by starting the workflow by hand with the input `catalog`. The workflow [`watchdog`](.github/workflows/watchdog.yml) opens an issue when publish has not succeeded for 6 hours, or when the published catalog expires within 5 days.

**`recipes.json` is only published when it says something new.** Every Mac fetches the whole `recipes.json` again whenever the published file changes. A build that differs from the published one only in its sequence and dates is therefore not published: the published `catalog.json`, `recipes.json` and `mdm.json` stay, with their signatures, and only `versions.json` and `status.json` are renewed. They are published again when a recipe, an icon or the MDM facts changed, when the keys changed, or when less than 7 of their 14 days are left. So a Mac fetches the catalog when something changed and otherwise about once a week. On a pull request it builds, signs and checks, but does not publish, and no vendor downloads are opened.

**The key is a temporary development key.** Its public half is [`keys/catalog-keys.json`](keys/catalog-keys.json); its private half is kept as a CI secret (`CATALOG_DEV_KEY`) of the environment `catalog-signing`, which only `main` can use. That is not the final protection: whoever can change `main` can sign a catalog. The key will be replaced by a key in Google Cloud KMS, which signs without the private key ever being on a build machine. See [`keys/README.md`](keys/README.md).

After signing, CI checks the result the way a reader does, against the public keys in this repository:

```bash
npm run check-signature
```

It refuses a `.sig` that is not `oar.signature.v1`, that does not have exactly one ECDSA P-256 and one ML-DSA-65 signature, whose key IDs are not in `keys/catalog-keys.json`, or whose signatures are not valid over the exact bytes of the file. The content of `mdm.json` must pass `checkMdmIn`. When `versions.json`, `status.json` or their `.sig` is there it is checked the same way, and its content must pass `checkVersions` or `checkStatus`. To check another directory or other keys: `node tools/check-signature.ts <dist-dir> <keys-file>`.

### Where the catalog is published

Publishing is a release to the places below, and only there. `main` holds the recipes as they were reviewed and merged, unsigned; no branch of this repository holds the signed files. The publish workflow reads `main`, builds and signs the files, and releases them to two places, each chosen for how often its files change and how they are read.

**A GitHub Release for the catalog.** `recipes.json`, `catalog.json`, `mdm.json`, their `.sig` files and `catalog-keys.json` are the assets of a release. A new release is made only when a new catalog is published: when a recipe, an icon or the MDM facts changed, when the keys changed, or when less than 7 of the 14 days of validity are left (the same decision as above). Its tag is `catalog-<sequence>`. Releases in this repository are immutable: a release is created as a draft, gets its assets, and is only then published, after which its assets and tag can no longer change. A release can still be deleted, but its tag is never used again. A catalog is never withdrawn by deleting its release: a reader refuses a sequence lower than the one it already has, so a mistake is corrected by publishing a new catalog with a higher sequence. So the list of releases is the history of the catalog. Readers use the latest release through a fixed URL:

| What | URL |
| --- | --- |
| Recipes | `https://github.com/openapprepo/oar-catalog/releases/latest/download/recipes.json` |
| Their signature | `https://github.com/openapprepo/oar-catalog/releases/latest/download/recipes.json.sig` |
| App list | `https://github.com/openapprepo/oar-catalog/releases/latest/download/catalog.json` |
| Its signature | `https://github.com/openapprepo/oar-catalog/releases/latest/download/catalog.json.sig` |
| MDM facts | `https://github.com/openapprepo/oar-catalog/releases/latest/download/mdm.json` |
| Their signature | `https://github.com/openapprepo/oar-catalog/releases/latest/download/mdm.json.sig` |
| Public keys, for convenience | `https://github.com/openapprepo/oar-catalog/releases/latest/download/catalog-keys.json` |

These URLs redirect twice: first to the same file under the release's own tag (`releases/download/<tag>/<file>`), then to a signed, short-lived URL on `release-assets.githubusercontent.com`. A reader must follow redirects, over HTTPS only and to these two hosts only. A conditional GET (`If-None-Match` with the `ETag` it got last time) passes through the redirects and is answered with `304 Not Modified` when nothing changed. Only catalog releases are ever marked latest; any other release in this repository is made with "latest" turned off.

**GitHub Pages for what changes often or is fetched one by one.** `versions.json` and `status.json`, with their `.sig` files, are renewed every hour, and the icons are fetched one at a time, only the ones a reader shows. Both are served by Pages, deployed from an Actions artifact (no branch), on the domain `cdn.openapprepo.com`:

| What | URL |
| --- | --- |
| The current version of every app | `https://cdn.openapprepo.com/versions.json` |
| Their signature | `https://cdn.openapprepo.com/versions.json.sig` |
| The apps that are deprecated or have a withheld version | `https://cdn.openapprepo.com/status.json` |
| Its signature | `https://cdn.openapprepo.com/status.json.sig` |
| Icons | `https://cdn.openapprepo.com/icons/<id>-512.avif` and `-128.avif`, the paths `catalog.json` names |
| The catalog site, for people | `https://cdn.openapprepo.com/`: every app, searchable, with a page per app at `apps/<id>/` |
| Recent changes, for people | `https://cdn.openapprepo.com/changes.html`, a page with the last 100 changes, from `changes.json` |
| History of each app, for people | `https://cdn.openapprepo.com/history/<id>.json`, from the branch `history`; not signed |
| JSON Schemas of the five files | `https://cdn.openapprepo.com/schemas/oar.recipes.v1.schema.json` and the same for `catalog`, `mdm`, `versions` and `status` (see [Schemas](#schemas)); not signed |
| Configuration profiles of each app, for administrators | `https://cdn.openapprepo.com/profiles/index.json` (see [the reference](docs/reference.md#publishing-them-toolsprofilests)); not signed |

The page at the root lists every app in the catalog, with a search box that matches names, vendors, bundle IDs, Team IDs and helper IDs, and filters by category and by what an MDM has to allow (system and kernel extensions, background items, pkg installs, deprecated apps). The list shows each app's latest version with its release date. That date is when the developer signed the app, when the macOS check could read it, and otherwise the date of the file on the vendor's server (its `Last-Modified`); the page says which of the two it is, and shows when the catalog first saw the version apart from it. Each app has a page at `apps/<id>/` with its latest version and those dates, how it installs and updates, what its uninstall removes, and its MDM facts from `mdm.json`: bundle ID, Team ID, helpers, designated requirement, the privacy permissions it declares, background items, extensions and notifications. `tools/site.ts` makes these pages on every run from that run's `recipes.json`, `mdm.json`, `versions.json` and `status.json`; they work without JavaScript, which only adds the search and copy buttons. Like `changes.json` they are not signed and no reader should act on them.

Each app page also shows the app's history: every new version (when the catalog first saw it, and its release date as above; a version that was already out before the catalog began keeping first-seen dates is marked as such and placed by its release date) and every change in its MDM facts (what was added and what went, and from which version), newest first, so a version found on a Mac can be looked up. `tools/history.ts` keeps it in one file per app, `history/<id>.json` (`oar.history.v1`), on the branch `history` of this repository, which is never merged into `main`. Each run moves those files on from the branch and the publish job commits them only when something changed: a line is added only for a new version or new MDM facts, never on a schedule. Lines are kept for a year, and the newest 40 of an app always, however old. The files of an app that left the catalog stay. Like the pages they are not signed and no reader should act on them.

An app with a configuration profile (`tools/profiles.ts`, see [the reference](docs/reference.md#a-profile-per-app-toolsprofilets)) offers it for download at the top of its MDM facts, under a warning to review every permission before deploying: the current Permissions, Privacy (review) and Notifications profiles and, when it has one, the `.app-settings.json` declaration, with what it was made from (the app version its MDM facts were read from and the macOS release of Apple's schemas) and why it came, and below it the older versions that are kept, each with the same. Because the MDM check only rewrites `mdm/` when facts change, a new app version with the same facts gives no new profile; the card says per latest version, from the check state (`mdm-checked`), whether it was checked and the profile applies, whether it is not checked yet, whether its facts changed and wait for review, or whether its check failed.

The page `changes.html` lists the last 100 changes, newest first: apps added to the catalog, apps removed, and new versions of the apps in `versions.json` (every app, once the catalog's check has read it; an app's first entry is not listed as a change; its version is written into the app's "added" line when that line had none). `tools/changes.ts` makes `changes.json` on every run from the one on Pages and the new `catalog.json` and `versions.json`; an app whose version could not be read this time keeps its last known version and is not listed. `changes.json` and the page are not signed and no reader should act on them. Under the links the page also shows the last successful run of the publish workflow on `main`, which is when the versions were last read; the browser asks the GitHub API for it (`connect-src https://api.github.com`), because Pages is only deployed when `versions.json` changes and a time written into the page would go stale.

Pages serves only what is in the table above. An icon carries no signature of its own: its SHA-256 and size are in the signed `catalog.json`, so a reader checks the icon against that before it decodes it (see [Icons](#icons)). The site is replaced as a whole on every run; right after an icon changed, a reader can briefly hold a `catalog.json` that does not match the icon on Pages yet (or the other way round), refuses the icon and tries again later.

**What stays the same.** Everything is built and signed in the job that has the key, from `main` only, in the environment `catalog-signing`; the job that opens vendor files has no secrets; `npm run check-signature` runs before anything is published; and the job that publishes has no key and runs no code from this repository. The sequence never goes down: before it makes a release the workflow compares with the latest release, and before it deploys Pages with the `versions.json` on Pages, and it publishes nothing when either is newer than its own build. When it cannot read what is published (as opposed to: nothing is published yet), it publishes nothing.

**Readers.** Always fetch a file together with its `.sig` and check the signature against public keys you already have: the `catalog-keys.json` in a release is there for convenience and proves nothing by itself.

### Checking a published file yourself

Any program may read the published files. This is how to check them, in any language. Do it on every fetch, before the file is parsed or used; when a check fails, keep the last file that passed.

**What is signed.** Each of these files has a detached signature at the same URL plus `.sig`:

| File | Where | Signed with |
| --- | --- | --- |
| `catalog.json` | the latest catalog release | the catalog key |
| `recipes.json` | the latest catalog release | the catalog key |
| `mdm.json` | the latest catalog release | the catalog key |
| `versions.json` | `cdn.openapprepo.com` | the catalog key, for now (see [below](#when-the-keys-change)) |
| `status.json` | `cdn.openapprepo.com` | the catalog key |
| `icons-manifest.json` | each `icons-YYYYMMDD` release | the catalog key |

Icons and `changes.json` are not signed: an icon is checked against the size and SHA-256 that the signed `catalog.json` names, and `changes.json` is for people only.

**The keys you trust.** Take the public keys from [`keys/catalog-keys.json`](keys/catalog-keys.json) in this repository and build them into your program, or keep them where only an administrator can change them. Never trust a key because it was fetched next to the files: the `catalog-keys.json` in a release proves nothing by itself. The keys file is `oar.catalog-keys.v1`: per key a `kid`, an `alg` and a `public_key_pem` (SubjectPublicKeyInfo, PEM).

**The signature file** is `oar.signature.v1`:

```json
{
  "schema": "oar.signature.v1",
  "signatures": [
    { "alg": "ecdsa-p256-sha256", "kid": "catalog-oar-dev-ec-20261207", "sig": "<base64>" },
    { "alg": "ml-dsa-65", "kid": "catalog-oar-dev-mldsa-20261207", "sig": "<base64>" }
  ]
}
```

Accept it only when all of this holds:

1. It is JSON with exactly the fields `schema` and `signatures`, and `schema` is `oar.signature.v1`.
2. `signatures` has exactly two entries, one `ecdsa-p256-sha256` and one `ml-dsa-65`, each with exactly `alg`, `kid` and `sig`.
3. Each `kid` is a key you trust, with the same `alg`.
4. **Both** signatures are valid over the exact bytes of the file as fetched. Do not parse and re-serialise the JSON first, and do not strip whitespace or a trailing newline:
   - `ecdsa-p256-sha256`: ECDSA on P-256 over the SHA-256 of the bytes; `sig` is the base64 of the DER (ASN.1) signature.
   - `ml-dsa-65`: ML-DSA-65 (FIPS 204), the pure variant (not HashML-DSA) with an empty context, over the bytes themselves; `sig` is the base64 of the 3309-byte signature.

One valid signature is not enough: the pair is what keeps a file trustworthy when one of the two algorithms is broken, ECDSA by a quantum computer or ML-DSA by a flaw found later.

**Then the content.** A valid signature says the file is one this project published, not that it is the newest one or the kind you expect:

- `schema` is the one you expect (`oar.catalog.v1`, `oar.recipes.v1`, `oar.mdm.v1`, `oar.versions.v1`, `oar.status.v1` or `oar.icons-manifest.v1`), so a validly signed file of one kind is never taken for another.
- `catalog` is `oar`.
- `catalog.json`, `recipes.json`, `mdm.json`, `versions.json` and `status.json`: `sequence` is not lower than that of the last file of the same kind you accepted. `catalog.json`, `recipes.json` and `mdm.json` share a sequence; `versions.json` and `status.json` share another, which is the same or higher.
- `catalog.json`, `recipes.json` and `mdm.json`: `expires_at` has not passed.
- `mdm.json`: use an entry only for an `id` that the `recipes.json` you trust lists, and only when its `code` names that recipe's bundle ID and Team ID.
- `versions.json` and `status.json` have no expiry. Use an entry only for an `id` that the `recipes.json` you trust lists, and a link in `versions.json` only as the [field reference](docs/reference.md#versionsjson) says: to install from it only for a `page` recipe, and only when it fits that recipe's pattern.
- Refuse a `recipes.json` or `mdm.json` above 10 MB and a `versions.json` above 2 MB before you check anything else.

**Try it with OpenSSL.** OpenSSL 3.5 or later knows ML-DSA (the LibreSSL that comes with macOS does not). In an empty directory, fetch the files and the public keys:

```bash
curl -fsSL -O https://github.com/openapprepo/oar-catalog/releases/latest/download/catalog.json -O https://github.com/openapprepo/oar-catalog/releases/latest/download/catalog.json.sig -O https://github.com/openapprepo/oar-catalog/releases/latest/download/recipes.json -O https://github.com/openapprepo/oar-catalog/releases/latest/download/recipes.json.sig -O https://github.com/openapprepo/oar-catalog/releases/latest/download/mdm.json -O https://github.com/openapprepo/oar-catalog/releases/latest/download/mdm.json.sig -O https://cdn.openapprepo.com/versions.json -O https://cdn.openapprepo.com/versions.json.sig -O https://cdn.openapprepo.com/status.json -O https://cdn.openapprepo.com/status.json.sig -O https://raw.githubusercontent.com/openapprepo/oar-catalog/main/keys/catalog-keys.json
```

```bash
jq -r '.keys[] | select(.alg == "ecdsa-p256-sha256") | .public_key_pem' catalog-keys.json > ec.pem && jq -r '.keys[] | select(.alg == "ml-dsa-65") | .public_key_pem' catalog-keys.json > mldsa.pem
```

```bash
for f in catalog.json recipes.json mdm.json versions.json status.json; do
  jq -r '.signatures[] | select(.alg == "ecdsa-p256-sha256") | .sig' "$f.sig" | base64 -d > "$f.ec.sig"
  jq -r '.signatures[] | select(.alg == "ml-dsa-65") | .sig' "$f.sig" | base64 -d > "$f.mldsa.sig"
  openssl dgst -sha256 -verify ec.pem -signature "$f.ec.sig" "$f" &&
    openssl pkeyutl -verify -pubin -inkey mldsa.pem -rawin -in "$f" -sigfile "$f.mldsa.sig" ||
    echo "$f: NOT VALID"
done
```

Each file should give `Verified OK` and `Signature Verified Successfully`. This only checks the two signatures, not the key IDs, the envelope or the content as above. A keys file fetched from `main` is fine for a try, not for a program.

**Or with this repository's own check.** Put `catalog.json`, `recipes.json`, `mdm.json`, `versions.json`, `status.json` and their `.sig` files in one directory and run, in a clone after `npm ci`:

```bash
node tools/check-signature.ts <that-directory> keys/catalog-keys.json
```

It does the full signature check of each file, as CI does before publishing, and checks the content of `mdm.json`, `versions.json` and `status.json` against the `recipes.json` next to it. It does not check the sequence or the expiry, because it does not know what you accepted before. `node tools/icon-release.ts verify <dir>` does the same for a downloaded icon release.

#### When the keys change

The key is a development key now and will move to Google Cloud KMS (see [`keys/README.md`](keys/README.md)). Then `keys/catalog-keys.json` gets new public keys, and `versions.json` gets a key of its own, so its signature will name another `kid` than that of `catalog.json`, `recipes.json` and `mdm.json`. A program with the keys built in needs the new ones before files signed with them are published; one that meets a `kid` it does not know must refuse the file and keep its last good copy. Watch this repository for that change; the steps are in [Changing the catalog keys](SECURITY.md#changing-the-catalog-keys).

### Signing by hand

To try signing on your own machine, make a throw-away key. Keep the key directory outside this repository:

```bash
node tools/sign.ts keygen "$HOME/oar-catalog-key" dev
```

```bash
node tools/sign.ts sign "$HOME/oar-catalog-key"
```

```bash
node tools/check-signature.ts dist "$HOME/oar-catalog-key/catalog-keys.json"
```

## Open source, signed, maintained by the community

OpenAppRepo is an open-source project. The recipes in this repository are written and reviewed by the community and are provided as is, without warranty of any kind.

**What the signature means.** The published catalog is signed with the catalog key (ECDSA P-256 and ML-DSA-65, both required). The signature is a basic security measure against a catalog that was modified or injected on the way: a reader that checks it refuses a catalog whose bytes changed, one that is older than the last one it accepted (the sequence never goes down) and one that has expired. The signature proves that the catalog is what this project published. It does not prove that every recipe, or every app a recipe points to, is safe.

**What a reader should check.** The signature, schema, catalog name, expiry and sequence before it uses `catalog.json`, `recipes.json` or `mdm.json`, and the size and hash of each icon against `catalog.json` before decoding it; otherwise it keeps the last good catalog. A link in `versions.json` should only be installed from for a `page` recipe, and only when it fits that recipe's pattern. Before installing, a download should be checked against its recipe: the Team ID, Apple's notarisation and never an older version than the one installed.

**How a change gets in.** Every recipe change goes through a pull request. A maintainer reviews it, except a recipe of the maintainers' own agent that passes every rule under [What merges by itself](#what-merges-by-itself); contributors cannot publish. After the merge, CI signs and publishes the catalog automatically (built). For now it signs with a temporary development key that is kept as a CI secret of this repository. That is not the final protection: whoever can run a workflow here with that secret can sign. Moving the key to Google Cloud KMS is decided but not built.

**Our advice.**

- Review the recipes of the apps you use. Every change is public in the history of this repository.
- Organisations should not trust a community catalog blindly. Choose which apps your Macs get, review recipe changes before you take them, and add your own checks where you need them.

To report a vulnerability or a malicious recipe, see [SECURITY.md](SECURITY.md).

## Licence

This repository, code and recipe data alike, is licensed under the [Apache License 2.0](LICENSE). Database rights in the recipe data are licensed under the same terms, and the app icons are not covered; see [NOTICE](NOTICE), which also credits the projects whose data this catalog starts from. Keep the NOTICE when you reuse the recipes.
