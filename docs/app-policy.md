# Which apps are in the catalog

This page says which apps get into the catalog, which stay, and how one is taken out. The [README](../README.md) explains how a recipe is made; this page is about whether there should be one.

Every recipe has a cost. A person reviews it, the checks download and install the app on macOS runners that are in short supply, and a user who finds an app here expects that the recipe works. An app that nobody maintains also stops getting security fixes, and a catalog that keeps offering it suggests otherwise. So the catalog holds apps that are maintained and that people actually use, and lets go of the rest.

## Getting in

**What every app needs.** These are checked by the tools, and no vote or judgement replaces them:

- The vendor's own download, over https, signed with the vendor's Developer ID and notarised by Apple.
- A source that says the latest version (see [How the latest version is found](../README.md#how-the-latest-version-is-found)).
- It installs and is removed again in the recipe check.
- It supports the latest macOS, as a build for Apple silicon. An app that only has an Intel build, or that its vendor has not made to work on the latest macOS, is not added.

**It is maintained.** The vendor has not discontinued it, and one of these holds:

- its latest release is less than 12 months old;
- it is older, and the vendor still supports it: the vendor says so, or still answers and fixes problems.

A recipe for one major version (`nvivo-14`) is only added while the vendor still maintains that version. When there is a successor, the request is for the successor.

**People use it, or will.** An app with a track record shows this by itself: it has existed for more than a year and is installed widely. Signs that count are a cask in Homebrew or a label in Installomator (another community already reviewed it), and 👍 on the request.

For an app without a track record, the maintainers judge two things:

- **The developer.** Someone who has shipped and maintained other apps is likely to maintain this one.
- **The app.** It is popular or is clearly becoming so: public interest outside this project, a busy repository, requests from more than one person.

This is a judgement and not a count. The maintainers say in the request why they accept or decline, so that the next request is judged the same way.

**Not added.** Apps that need Gatekeeper or System Integrity Protection switched off, builds that the developer did not publish or endorse, and apps that only exist in the Mac App Store.

## Staying in

An app leaves the catalog for one of three kinds of reason. They are handled differently.

### 1. It is not safe

The app has become malicious, the vendor's signing identity was compromised, or the download no longer belongs to the vendor the recipe names. A maintainer removes the recipe at once, without the waiting time below, and explains afterwards. Report these privately, as [SECURITY.md](../SECURITY.md) says.

### 2. The recipe no longer works

The download is gone, the signature or notarisation no longer passes, or the source gives no version. The publish run already opens an issue for an app that has had a warning in every run for 24 hours.

This is first a reason to fix the recipe: the vendor moved the download or changed its feed. A recipe that still reports an old version while the vendor has a newer one is the same case. Only when nobody has fixed it 30 days after the issue was opened is the app proposed for removal.

### 3. The app is no longer maintained

| What is seen | What happens |
| --- | --- |
| The vendor says the app is discontinued | Proposed for removal |
| Homebrew marks its cask as discontinued | A sign, not a reason by itself: a person checks it with the vendor first |
| A major version that the vendor no longer supports, with a successor | The successor gets a recipe, the old one is proposed for removal |
| It does not support the latest macOS, or only has an Intel build | Proposed for removal. After a new macOS comes out, vendors get three months before this counts |
| No release for 12 months | Nothing yet; the app is on the list for the next review |
| No release for 24 months | Reviewed. It stays when it has no known vulnerability that will not be fixed, and people still use it. Otherwise it is proposed for removal |

**Why a date and not a number of releases per year.** A rule such as "at least four releases a year" removes finished software that works. Measured on 11 December 2026 for the 128 apps whose source is GitHub: 50 had fewer than four stable releases in the past 12 months, and 22 had none. That group includes Hex Fiend, DB Browser for SQLite, KeepingYouAwake, MunkiAdmin, KeePassXC, HandBrake and Hammerspoon. How often a vendor releases says little about whether an app is safe to offer; whether it is still supported does.

**The review.** Twice a year, in January and July, a maintainer goes through the apps with no release for 12 months and opens the removal proposals that follow from the table.

## How an app is taken out

1. **A proposal.** Anyone opens an issue titled `Removal: <app>` that names the reason from this page. A maintainer does the same for what the review finds.
2. **Two weeks to respond.** The issue stays open for at least 14 days. Whoever uses the app can say so, with a 👍 or 👎 and preferably with a reason: that it still works, or that the vendor is still there.
3. **A decision.** A maintainer decides and writes down why. Removal is a pull request that takes out the recipe, reviewed like any other change.
4. **Coming back.** A removed app can be requested again as soon as the reason is gone. Its recipe is still in the history of this repository.

**On a Mac.** Removing a recipe never removes an app. The app stays where it is; a tool that reads the catalog simply no longer knows it, so it is not updated or removed through its recipe any more.

## Who decides

The maintainers decide: the people who can merge in this repository. They decide in the open, in the issue or pull request, with their reason.

Votes on requests and removal proposals are advice. They tell the maintainers what people use, and a maintainer who decides against a clear majority says why. A vote never replaces the checks under "What every app needs", and never delays a removal for safety.

**Open: a formal vote.** With one or two maintainers a voting rule adds nothing. Once there are three or more, the proposal is: a decision stands when no maintainer objects within 72 hours, and when one does, a majority of the maintainers decides. Whether people outside the maintainers get a binding vote, and who counts, is not decided.

A change to this page is a pull request that stays open for at least 14 days.

## What is not measured yet

- **The date of the latest release** comes from `app_signed_at` in `versions.json` (when the vendor signed the app), and from the download's `Last-Modified` where that is missing. Some apps have neither. There is no report that lists the apps past 12 or 24 months; the review makes that list by hand for now.
- **Releases per year** cannot be read from the catalog: `versions.json` holds one entry per app.
- **Support for the latest macOS.** The recipe check installs every app on a macOS runner, which is the version GitHub offers and not always the latest. Nothing reads which architectures an app is built for, so an Intel-only app is found by a person for now.

## What a person accepted is written down

The recipe check marks some findings for a person. One of them is about the app and not about the pull request: a signature that is valid but fails `codesign --strict`. Without a record, the answer lives only in the pull request where it was given, and the same finding comes back the next time that recipe is checked.

So an accepted finding is written down in `accepted/<id>.yaml` in this repository: the kinds of complaint that were seen, the reason, who accepted it and when. The check then reports it as accepted, and asks for a person again when it sees a kind of complaint that was not accepted. Every exception is public, and adding or changing one is itself marked for a person in the pull request. How it works is in the [README](../README.md#what-a-person-accepted).

## Proposed, not decided

**A removed app stays known for three months.** Today a removed recipe is simply gone, and with it what a tool needs to remove the app cleanly. The proposal: a removed app moves to a separate signed list for three months, with its identity (name, bundle ID, Team ID), its `uninstall` data, the reason and the date it leaves for good. Its download, version source, `versions.json` entry and MDM facts go at once. A tool can then still remove the app and tell the user why it is no longer updated. A separate list, and not a mark in `recipes.json`, because a recipe without `install` does not fit the format that readers check today.
