# Which apps are in the catalog

This page says which apps get into the catalog, which stay, and how one is taken out. The [README](../README.md) explains how a recipe is made; this page is about whether there should be one.

Every recipe has a cost. A person reviews it, the checks download and install the app on macOS runners that are in short supply, and a user who finds an app here expects that the recipe works. An app that nobody maintains also stops getting security fixes, and a catalog that keeps offering it suggests otherwise. So the catalog holds apps that are maintained and that people actually use, and lets go of the rest.

## Getting in

**What every app needs.** No vote or judgement replaces these. The tools check them, except whether there is a build for Apple silicon, which a person looks at (see [What is not measured yet](#what-is-not-measured-yet)):

- The vendor's own download, over https, signed with the vendor's Developer ID and notarised by Apple. A Developer ID in another name counts when the vendor itself publishes its app signed that way, such as the personal ID of a founder or employee, or one of a build service the vendor uses; the recipe's `vendor` is then that name, as the signature says. A new Team ID for an app in the catalog is a change to its recipe, reviewed like any other: the reviewer checks that the vendor publishes the app under it.
- A source that says the latest version (see [How the latest version is found](../README.md#how-the-latest-version-is-found)), or a download from which the version can be read without installing the app. An app whose version can only be learned by installing it is not added. The version, in the app (under the recipe's `version_key`) and at the source, is numbers only (`1.4.4`, `90.0-82050`, `0.4.30+2`), so that a reader can tell which of two versions is newer; see [only versions made of numbers](../README.md#how-the-latest-version-is-found).
- It installs and is removed again in the recipe check.
- It supports the latest macOS, as a build for Apple silicon. An app that only has an Intel build, or that its vendor has not made to work on the latest macOS, is not added.

**It is maintained.** The vendor has not discontinued it, and one of these holds:

- its latest release is not older than 180 days;
- it is older, and the vendor still supports it: the vendor says so, or still answers and fixes problems.

For a new recipe, the recipe check asks a person to check this when the newest version was signed more than 180 days ago.

A recipe for one major version (`nvivo-14`) is only added while the vendor still maintains that version. When there is a successor, the request is for the successor (see [A new major version](#a-new-major-version)).

**People use it, or will.** An app with a track record shows this by itself: it has existed for more than a year and is installed widely. Signs that count are a cask in Homebrew or a label in Installomator (another community already reviewed it), and 👍 on the request.

For an app without a track record, the maintainers judge two things:

- **The developer.** Someone who has shipped and maintained other apps is likely to maintain this one.
- **The app.** It is popular or is clearly becoming so: public interest outside this project, a busy repository, requests from more than one person.

This is a judgement and not a count. The maintainers say in the request why they accept or decline, so that the next request is judged the same way. A decline is also written down in `declined/<id>.yaml` (`id`, `name`, `homepage`, a one-line `reason` that says what would change it, `declined_by`, `declined_on`, and optionally `issue`, `pull_request` and `upstream`, where the vendor was asked): a new request for the same app then waits for a maintainer, with the earlier reason in its comment, instead of being drafted again. Taking the file away ends the decision.

**Not added.** Apps that need Gatekeeper or System Integrity Protection switched off, builds that the developer did not publish or endorse, apps that only exist in the Mac App Store, and server software that hosts a service for a whole network or team (such as UniFi OS Server or Home Assistant itself), because the catalog is for apps on users' Macs. A client or admin app for such a service, such as a companion app, can be added.

**Not an app.** A package whose payload holds no app can be added when it installs one signed bundle in a fixed place, such as macFUSE's file system in `/Library/Filesystems/` (README, "Packages without an app"). A JDK in `/Library/Java/JavaVirtualMachines/` or an audio driver is such a bundle too. A command-line tool (such as 1Password CLI) can be added as `kind: tool` (README, "Command-line tools"), only from the vendor's own signed and notarised installer package, which leaves a receipt that says what is installed and what to remove, and only when that receipt's version is the version the source names. A package without an installer signature is not added (GitHub CLI). A tool that the vendor ships only as a bare program in a zip or other archive is not added, also then: a reader would have to place the files itself, with nothing that records them.

**Update managers.** An update manager is an app whose main job is to install and update other software from a source of its own, such as Setapp, JetBrains Toolbox or a graphical front end for Homebrew. Installing one says nothing about whether the software it manages is up to date, and this catalog cannot tell either. So one is added only when all of these hold:

- The version of the manager itself can be checked, and it meets everything else on this page, like any other app.
- A reader of this catalog can show which installed apps belong to the manager, through support for the manager itself or for the source it works with (support for Homebrew covers its front ends). A request for a manager without that support waits until there is some.
- Its recipe is marked as an update manager (`info.role: update-manager`), so that the site shows it as one and nobody takes it for the software it installs.

Software that can only be had through an update manager, such as Photoshop or Vectorworks, gets no recipe of its own: the manager keeps it up to date. A maintainer can also leave a vendor's long list of small products to the vendor's own manager when that manager is in the catalog, even if each product has a download of its own; Cherry Audio's instruments were deprecated for this reason, with Cherry Audio Sync as their successor. An app that replaces itself with versions that this catalog cannot read is not an update manager, and is not added.

Update managers that were in the catalog on 23 December 2026 without that support, such as the installers of audio plug-in makers, Unity Hub and Xcodes, stay. They get the same mark. Stores and launchers for games, such as Steam, follow the rule below: they get the mark, but do not need that support.

**Games are not added.** The catalog is for apps that people use for their work and that an organisation manages on its Macs, and a game is not one of them, however well made. A store or launcher that installs and runs games, such as Steam or the Epic Games Launcher, can be added, because an organisation may need to allow or manage it. So can a tool for making games, such as a game engine, and a compatibility layer such as CrossOver. A game that is in the catalog is deprecated by a maintainer.

## A new major version

**A recipe follows the vendor's latest version**, also when that is a new major version, and also when the vendor asks money for the upgrade. The one exception is Java, below. This is by design: the catalog says what the latest version is, and does not keep track of who has a licence for which version.

What happens depends on the bundle ID, because that is how a Mac recognises the installed app:

| The new major version has | What happens |
| --- | --- |
| The same bundle ID | The recipe moves on to the new version. A reader offers it as an update to whoever has the old one, unless the recipe says to ask first or to leave the old one alone (`major_upgrade`, below) |
| Another bundle ID | It gets a recipe of its own, and the old one is deprecated with the new one as its `successor`. Nobody is moved to the new version by an update |

**Java follows the latest long-term support (LTS) version.** For a Java development kit the catalog follows the latest LTS version (25 in December 2026) and not the latest major version, because the versions in between get updates for only about half a year. When the next LTS version is out, the table above applies to it: with another bundle ID it gets its own recipe and the old one is deprecated.

**A new licence may be needed.** With the same bundle ID, an update can replace a version the user paid for with one that asks for a new licence or a paid upgrade. The catalog does not check who has a licence. What it can do is say in the recipe that a new major version must not go over the old one unasked, with [`major_upgrade`](reference.md#a-new-major-version-of-an-installed-app): `confirm` for an app sold per major version, so that a reader warns first and waits for the user, or `hold` when the installed major version must stay and the vendor still publishes updates for it. An app whose major versions are free, such as a browser, does not get the field. An app whose licence covers a period of updates, a subscription included, does not get it either: there the major version says nothing about what the user may install. A reader that does not know the field leaves the app out, so such a reader has to be updated first. Not every app was looked up, so whoever manages Macs with a paid app checks the vendor's terms before a new major version is installed.

## Staying in

An app leaves the catalog for one of three kinds of reason. They are handled differently.

### 1. It is not safe

The app has become malicious, the vendor's signing identity was compromised, or the download no longer belongs to the vendor the recipe names. A maintainer removes the recipe at once, without the waiting time below, and explains afterwards. Report these privately, as [SECURITY.md](../SECURITY.md) says.

### 2. The recipe no longer works

The download is gone, the signature or notarisation no longer passes, or the source gives no version. The checks open an issue for an app whose source fails (a connection problem once it comes back in 3 hourly runs in a row), and close it after 24 hours without a problem or once the app is deprecated (a deprecated app is still checked but gets no such issue), and the maintenance report lists every open problem with its age.

This is a reason to fix the recipe: the vendor moved the download or changed its feed. A recipe that still reports an old version while the vendor has a newer one is the same case. A recipe that stays broken stays in the report until a person fixes it or takes the app out.

When the recipe is fine and only one new version is bad (the versions before it passed, and this one is not notarised, is signed by someone else, does not install or is broken in use), the app does not leave: that version is withheld in `withheld/<id>.yaml`, by the MDM check itself for a signature or notarisation that fails, else by a maintainer ([reference](reference.md#when-one-version-is-withheld)). Readers then keep the version that is installed and install nothing until the vendor publishes another version.

### 3. The app is no longer maintained

**Only a person takes an app out.** No check does it by itself. The checks look at every app, also one that has been quiet for years, and report what a maintainer has to look at:

| What is seen | What happens |
| --- | --- |
| No new version for more than 180 days | The weekly report names the app, every week until a new version comes or a person decides. The app stays |
| Much quieter than it normally is | The weekly report names it sooner |
| Signs that the vendor stopped, such as an archived repository or a sentence on its website | One issue with the evidence |
| The current version no longer installs on the current macOS | Not built yet: `status.json` will say so. The app stays until a person decides |

How the checks do this is in the [field reference](reference.md#when-an-app-may-have-stopped). A maintainer then decides:

| What is seen | What happens |
| --- | --- |
| Quiet for long | Not a reason by itself. When the app still works and the vendor still supports it, it stays. When it does not, a maintainer deprecates it |
| The vendor says the app is discontinued | A maintainer deprecates it |
| Homebrew marks its cask as discontinued | A sign, not a reason by itself: a person checks it with the vendor first |
| A new major version has another bundle ID | The new version gets a recipe, the old one is deprecated (see [A new major version](#a-new-major-version)) |
| Only an Intel build | A maintainer deprecates it |
| It is a game, not a store or launcher for games | A maintainer deprecates it, without a `Removal:` issue |

**Why quiet is not a reason by itself.** Taking out every app that is quiet for long removes finished software that works. Measured on 11 December 2026 for the 128 apps whose source is GitHub: 50 had fewer than four stable releases in the past 12 months, and 22 had none. That group includes Hex Fiend, DB Browser for SQLite, KeepingYouAwake, MunkiAdmin, KeePassXC, HandBrake and Hammerspoon. For such an app a maintainer can set `min_update_frequency` in its recipe: the number of days after which the report names it again, instead of 180. That is a change to the recipe, reviewed like any other.

## How an app is taken out

**Deprecated first.** An app is not taken out from one day to the next. It is first marked deprecated in `status.json`, by a maintainer, with the reason and the date. What that means exactly is in the [field reference](reference.md#how-the-catalog-keeps-itself-current):

- the recipe stays for 90 days, with its `install` and `uninstall`, so a tool can still remove the app;
- its version is still read, but it is no longer tested on macOS;
- a tool that reads the catalog no longer checks it for updates, no longer offers to install it, and uses the recipe only to remove it.

**Then removed.** After 90 days a pull request takes out the recipe, its MDM facts and its icons. Only a maintainer ends the mark before that, by taking `deprecated/<id>.yaml` away, for example when the vendor publishes a new version after all.

**A maintainer's decision.** Anyone can propose one in an issue titled `Removal: <app>` that names the reason from this page. A maintainer may decide at once, and writes down why, in a file `deprecated/<id>.yaml` with the reason and, when there is one, the recipe that replaces the app (its `successor`); the [field reference](reference.md#how-the-catalog-keeps-itself-current) has its fields. Whoever uses the app can object, before the decision and for at least 14 days after it, in the issue or in a new one. When a maintainer agrees, the file is taken away and the app is back as it was: its recipe is still there, because it stays for 90 days. A major version whose successor already has a recipe in this catalog needs no such issue: the maintainer adds the file directly, because the successor is one install away. A game needs no such issue either, because games are not added at all (see "Getting in"). A reason under "It is not safe" needs none either.

**Coming back.** A removed app can be requested again as soon as the reason is gone. Its recipe is still in the history of this repository.

**On a Mac.** Neither the mark nor the removal of a recipe removes an app. The app stays where it is until the user or the administrator removes it.

## Who decides

The maintainers decide: the people who can merge in this repository. They decide in the open, in the issue or pull request, with their reason.

Votes on requests and removal proposals are advice. They tell the maintainers what people use, and a maintainer who decides against a clear majority says why. A vote never replaces the checks under "What every app needs", and never delays a removal for safety.

**Open: a formal vote.** With one or two maintainers a voting rule adds nothing. Once there are three or more, the proposal is: a decision stands when no maintainer objects within 72 hours, and when one does, a majority of the maintainers decides. Whether people outside the maintainers get a binding vote, and who counts, is not decided.

A change to this page is a pull request. A maintainer may merge it at once, and an objection afterwards is an issue like any other.

## What is not measured yet

- **Architectures.** Nothing reads which architectures an app is built for, so an Intel-only app is found by a person for now.
- **Whether a quiet app still installs.** Only a new version is installed and checked for its signature and notarisation. An app without a new version is not tested again on a newer macOS.

## What a person accepted is written down

The recipe check marks some findings for a person. One of them is about the app and not about the pull request: a signature that is valid but fails `codesign --strict`. Without a record, the answer lives only in the pull request where it was given, and the same finding comes back the next time that recipe is checked.

So an accepted finding is written down in `accepted/<id>.yaml` in this repository: the kinds of complaint that were seen, the reason, who accepted it and when. The check then reports it as accepted, and asks for a person again when it sees a kind of complaint that was not accepted. Every exception is public, and adding or changing one is itself marked for a person in the pull request. How it works is in the [README](../README.md#what-a-person-accepted).
