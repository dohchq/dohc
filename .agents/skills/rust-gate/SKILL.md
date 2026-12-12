---
name: rust-gate
description: Run dohc Rust checks, verify a Rust PR locally, or budget a long Cargo build.
---

# Rust checks

One owner runs the full gate. Reuse a passing result that covers the change.

- For local PR verification, run `pnpm verify:pr --base <target-ref> --job rust` to include tool checks and evidence.
- For the engine gate alone, run `node tools/rust-engine-program/run-rust-checks.mjs` from the worktree root.
- If Cargo cannot find nextest, follow [tool setup](../../../docs/engineering/verify-agent-work.md#prepare-the-checkout). Match `CARGO_NEXTEST_VERSION` in [PR checks](../../../.github/workflows/pr-checks.yml).

## Verify the result

Require a complete `== summary ==` with every row passing. Exit status alone is insufficient.
Check for both `doctests` and `reader tests`. The workspace run covers neither.
Paste the `EVIDENCE` line into the PR. The [verifier](../../../tools/rust-engine-program/require-ci-pass-verdict.mjs) parses that line.
For gate or build changes, include before and after seconds per step.

## If the gate stalls

- Waiting for a build slot is normal. Let it queue. Leave other owners' slots and processes alone.
- Below the disk floor (40 GB by default), free space from your own unused build output and retry.
- After 30 minutes without output in one step, investigate a possible deadlock.

## Cargo outside the gate

On shared hosts the gate checks disk, takes a slot, and caps parallelism. Hosts without a slot root run uncapped.
For long builds outside the gate, set `CARGO_BUILD_JOBS` to the same share (one quarter of cores, rounded down, minimum one).
[build-slot.mjs](../../../tools/rust-engine-program/build-slot.mjs) defines the budget, slot roots, and overrides.
