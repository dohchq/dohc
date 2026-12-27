---
name: rust-gate
description: Run dohc Rust checks, verify a Rust PR locally, or budget a long Cargo build.
---

# Rust checks

- Local PR verification: `pnpm verify:pr --base <target-ref> --job rust`.
- Engine gate alone: `node tools/rust-engine-program/run-rust-checks.mjs` from the worktree root.
- Missing `nextest`: install per [tool setup](../../../docs/engineering/verify-agent-work.md#prepare-the-checkout) matching `CARGO_NEXTEST_VERSION` in [PR checks](../../../.github/workflows/pr-checks.yml).

## Pass criteria

- Require a complete `== summary ==` with every row passing, including both `doctests` and `reader tests` (the workspace run covers neither). Exit status alone is insufficient.
- Paste the `EVIDENCE` line into the PR ([verifier](../../../tools/rust-engine-program/require-ci-pass-verdict.mjs) parses it).
- Let queued build slots wait (leave other owners alone); respect the configured disk floor (40 GB default; see [build-slot.mjs](../../../tools/rust-engine-program/build-slot.mjs)); investigate > 30 min without output as a possible deadlock.

## Cargo outside the gate

Shared hosts enforce disk floor, build slots, and parallelism caps via [build-slot.mjs](../../../tools/rust-engine-program/build-slot.mjs). While another build runs and under 6 GB of memory is free (a fifth of the memory on a machine under 30 GiB), a build waits up to 10 minutes, then starts anyway. For long Cargo builds outside the gate, set `CARGO_BUILD_JOBS` to `floor(cores / 4)` (minimum 1).
