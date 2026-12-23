---
name: dohc-release
description: Prepare, build, or publish a dohc desktop nightly or versioned release.
---

# Release dohc

Follow [desktop-release.md](../../../docs/engineering/desktop-release.md) and check live workflow inputs. Preparation or rehearsal means `dry_run=true` and stops after reporting (adds no macOS files). Publish only when explicitly authorized in the conversation.

## Choose and dispatch

Default to `channel=latest`, `platforms=windows-linux` (Windows or Linux alone is dry-run only). Dispatch only from reviewed `main`: `gh workflow run desktop-release.yml --ref main` with explicit channel, platforms, and dry-run inputs. Check existing runs before retrying an uncertain dispatch.

- **Versioned:** Follow [versioning](../../../docs/engineering/desktop-release.md#choose-versions), review version bump and notes in a PR matching the committed desktop version, and check [signing requirements](../../../docs/engineering/desktop-release.md#publish-a-versioned-release).
- **Nightly:** Check `~/dohc-release/nightly.log` on the macOS release host, `gh release list`, and `gh run list --workflow desktop-release.yml`. Follow [nightly rules](../../../docs/engineering/desktop-release.md#publish-a-nightly). Test with `node scripts/release-nightly.mjs run --dry-run`. Dispatch manually only when asked.

## macOS upload and verification

For published releases, `desktop-release.yml` builds Windows and Linux only: complete publication immediately via [macOS upload](../../../docs/engineering/desktop-release.md#add-the-macos-files) on the Apple silicon release Mac (`pnpm release:macos`). Publication is unfinished until read-back confirms the Mac files.

- Never request, read, pass, create, change, or delete the release keychain password. Stop on unlock failure or upload refusal. Run asset deletion commands only when the release owner asks.
- Verify artifacts per [artifact verifier](../../../docs/engineering/desktop-release.md#verify-a-downloaded-artifact) and test packaged apps in an isolated profile and workspace. Report version, commit, platforms, signing status, URLs, Mac read-back (for published releases), and any unverified checks.
