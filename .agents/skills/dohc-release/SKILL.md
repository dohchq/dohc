---
name: dohc-release
description: Prepare, build, or publish a dohc desktop nightly or versioned release.
---

# Release dohc

Read the [release procedure](../../../docs/engineering/desktop-release.md) and check the live workflow inputs.
Establish the channel, commit, platforms, and permission to publish from the conversation.
Preparation allows a dry run. A request to cut or publish covers that build and its macOS files.
Keep any broader authorization already given.

## Choose the build

Default to `latest` and `platforms=windows-linux`. Only dry runs may target Windows or Linux alone.

- **Versioned release.** Check channel history and changes since the previous release. Follow [versioning](../../../docs/engineering/desktop-release.md#choose-versions). Review the version bump and notes in a PR. Match the committed desktop version and check [signing requirements](../../../docs/engineering/desktop-release.md#publish-a-versioned-release).
- **Nightly.** Before starting, check `~/dohc-release/nightly.log` on the macOS release host, `gh release list`, and `gh run list --workflow desktop-release.yml`. Follow the [nightly publication rules](../../../docs/engineering/desktop-release.md#publish-a-nightly). Leave versioning to the generator. When the scheduled job is installed, dispatch manually only when the release owner asks. Test on the macOS release host with `node scripts/release-nightly.mjs run --dry-run`.

## Dispatch

Use only reviewed code on `main`. Record the commit and inputs first.
Run `gh workflow run desktop-release.yml --ref main` with explicit channel, platforms, and dry-run values.
Save the run URL and watch through completion. If dispatch is uncertain, look for a matching run before retrying. Inspect failed steps before starting another run.

## Finish publication on macOS

The workflow builds Windows and Linux. Until the Mac files arrive, Macs silently miss the update.
Immediately [add the macOS files](../../../docs/engineering/desktop-release.md#add-the-macos-files) on the Apple silicon Mac with the release keychain.
The scheduled job does this itself. If it fails, use the command in its report.

- The release owner enters the keychain password or the command retrieves it. Never request, read, pass, create, change, or delete it. If unlocking fails, report and stop.
- Resume interrupted uploads with the same command. It reuses the saved files. If it refuses, report why and stop. Run printed asset deletion commands only when the release owner asks.
- Publication remains unfinished until `pnpm release:macos` reads back the files and confirms they are present.

## Verify and report

Verify selected installers and update manifests with the [artifact verifier](../../../docs/engineering/desktop-release.md#verify-a-downloaded-artifact).
Test packaged apps in an isolated profile and workspace. Claim working updates only after checking the feed and completing an upgrade.

Report version, full commit, platforms, signing status, download or artifact URL, access requirements, and Mac read-back.
Separate artifact checks from installer and upgrade rehearsals. Name outstanding checks.
Preserve the installer and evidence before cleanup.
