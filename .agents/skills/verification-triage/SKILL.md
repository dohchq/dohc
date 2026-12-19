---
name: verification-triage
description: Run or triage nightly verification, or investigate the week's flaky and slow tests.
---

# Verification triage

Use the host's [queue root](../../../docs/engineering/verification-queue.md#how-it-works) for paths below.
Leave other agents' runs, files, and locks alone. Follow [queue ordering](../../../docs/engineering/verification-queue.md#move-a-waiting-request) for priority changes.

For fixes, work in an isolated worktree. Keep one concern per PR. Get independent review. Use passing PR checks on the head or verify missing coverage with `pnpm verify:pr --base origin/main`. Clean up your processes and worktrees afterward.

## Start a nightly

Run `pnpm verify:queue nightly` from a checkout of `origin/main`.
If the Windows scheduled task `dohc-verification-nightly` is missing, restore it with `pnpm verify:queue install`.

## Triage the latest nightly

Find the newest `requests/<id>/request.json` with `"nightly": true`. Read `status.json` beside it.
For completed tests, `result` points to the last attempt's `result.json`.

| State | Action |
| --- | --- |
| Missing, queued, or running | Report the state and stop. |
| Cancelled or superseded | Submit a fresh nightly, report it, and stop. |
| Error | Report the host failure from `reason` and stop without changing code. |
| Passed | Report commit, duration, `flaky`, and `slowest`, and on Windows the `desktopSuite` counts. Flag flakes seen in another run in the past 7 days of `history.jsonl`. Stop. |
| Failed | Trace the failure below. |

1. Read the failing step's log and reproduce only the failing tests at the request's `head`. For `rust-linux`, use your own WSL clone.
   For `desktop-suite`, the Windows nightly's run of every desktop test the proofs leave out, `failed` names each test and `rerun` its `pnpm qa:e2e` command. Its traces and screenshots are in the attempt's `desktop-suite/` folder.
2. Use the request's commits for `git bisect start <head> <base>`. Run `git bisect run <focused-command>`, record the first bad commit, then `git bisect reset`.
3. Revert that squash commit with `git revert <sha>` or make a small, clear fix. Explain the failure and link the original PR. Treat a pure revert as routine.
4. Once reviewed and verified, merge the fix. Comment on the original PR with the failure and fix link.
5. Submit a fresh nightly. Report its commit and verdict, PR links, and any decisions needed.

## Review the week

Read `"event": "finished"` entries in `history.jsonl` for the last 7 days. Report the top five in each table, even if nothing needs fixing.

| Rank by | Candidates |
| --- | --- |
| `flaky` count per test | Flaky in at least two runs |
| Estimated total seconds per test in `slowest` (appearances × median seconds) | Test or suite dominates its step |
| Median seconds per step in `steps`, compared with last week where available | Median grew by more than about 10% |

Compare the median PR gate on an idle lane with the 15-minute target.
Fix up to three causes, costliest first. Wait for the actual condition, split unrelated scenarios, or cut repeated setup.
Preserve coverage. Never hide a race with sleeps or longer timeouts.
Measure before and after on the same host. Merge verified, reviewed fixes. Report PR links, time saved, and open decisions.
