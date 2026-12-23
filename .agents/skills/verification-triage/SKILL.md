---
name: verification-triage
description: Run or triage nightly verification, or investigate the week's flaky and slow tests.
---

# Verification triage

Use the host's [queue root](../../../docs/engineering/verification-queue.md#how-it-works). Leave other runs, files, and locks alone; follow [queue ordering](../../../docs/engineering/verification-queue.md#move-a-waiting-request) for priority changes.

- **Start a nightly:** Run `pnpm verify:queue nightly` from `origin/main` (`pnpm verify:queue install` restores Windows task `dohc-verification-nightly`).

## Triage the latest nightly

Inspect the newest `requests/<id>/request.json` with `"nightly": true`, its `status.json`, and `result` (`result.json`):

| State | Action |
| --- | --- |
| Missing, queued, or running | Report and stop. |
| Cancelled or superseded | Submit a fresh nightly, report, and stop. |
| Error | Report `reason` and stop without changing code. |
| Passed | Report commit, duration, `flaky` (flag any recurring in 7d `history.jsonl`), `slowest`, and Windows `desktopSuite` counts. Stop. |
| Failed | Reproduce failing tests at `head` (`rust-linux` in own WSL clone; Windows `desktop-suite` uses `failed`, `rerun`, and traces in `desktop-suite/`), `git bisect` between `head` and `base`, revert the squash commit or make a small fix, comment on the culprit PR, and submit a fresh nightly. |

## Weekly review

From 7-day `"event": "finished"` entries in `history.jsonl`, report top 5 each for:

- `flaky` count (>= 2 runs)
- Estimated total seconds in `slowest` (`appearances x median seconds`)
- Median step seconds in `steps` (> 10% growth vs prior week)

Compare idle median PR gate against the 15-minute target. Fix up to three costliest root causes (no sleeps or raised timeouts), measure before and after on the same host, and report PR links and time saved.
