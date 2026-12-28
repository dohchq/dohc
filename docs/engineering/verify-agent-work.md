# Verify desktop work

Commands and rules for worktree setup, local QA, previews, and PR verification.

## Prepare the checkout

1. Work in a worktree from your target base with isolated dependencies, builds, and profiles. (Windows requires PowerShell 7 `pwsh.exe` on `PATH`.)
2. Run `pnpm setup:worktree`. On Linux, also run `pnpm exec playwright install-deps chromium` once (requires admin).
3. Run `pnpm run doctor` (`pnpm doctor` is pnpm's own command).
4. Run `pnpm qa:prepare` to build the native engine and desktop (desktop tests reject missing or stale builds).

For local Rust checks, install versions matching `.github/workflows/pr-checks.yml` within the [Rust build budget](../../.agents/skills/rust-gate/SKILL.md#cargo-outside-the-gate):

```sh
cargo install cargo-deny --locked --version 0.20.2
cargo install cargo-audit --locked --version 0.22.2
cargo install cargo-nextest --locked --version 0.9.143
```

## Prove the change

While you edit, run only the checks for what you changed. Run the full `pnpm test:repo` once, after your last edit.

Save a long command's full output to a file and search the file. Don't rerun the command to filter its output differently:

```sh
pnpm test:repo > .agent-artifacts/test-repo.log 2>&1
```

- `pnpm qa:smoke`: launches desktop canvas, creates a canvas, edits a note, verifies disk state, restarts.
- `pnpm qa:e2e -- --grep <test-name>`: runs one desktop flow.
- `pnpm qa:e2e -- --grep "@two-computer-conflict|@two-computer-drag|@canvas-cutover"`: two-computer sync/conflict and canvas cutover proofs.
- `pnpm test:together`: shared-editing tests (see [Editing together](#editing-together)).
- `pnpm --filter desktop capture:ui-audit`: builds committed worktree and captures light/dark screenshots to `.agent-artifacts/ui-audit/<12-char commit>/` (or empty `UI_AUDIT_SHOT_DIR`). Single `@ui-audit` spec: set `UI_AUDIT_SHOT_DIR` and run `pnpm qa:e2e -- --grep <test-name>`.
- `pnpm qa:debug`: isolated desktop with debugger addresses in `instance.json`. Pass `-- --native-dialogs` for manual native folder-picker checks.

Artifacts, logs, and Playwright traces land in `.agent-artifacts/verification/<run>`. Keep traces private (they can contain document text and credentials).

## Editing together

Run `pnpm qa:prepare` first, then `pnpm test:together` (supports `TOGETHER_MINUTES`, `TOGETHER_PEOPLE`, `TOGETHER_SEED`).

[`knownFaults.ts`](../../apps/desktop/e2e/together/knownFaults.ts) tracks expected failures: remove a fixed fault in the same PR; only add an entry with a linked issue. PR checks run these in the `editing together` job and `pnpm --filter @dohc/share-web test:e2e` in the `share page` job. Both must pass. `pnpm verify:pr` skips them. The editing job uploads `test-results/together-report.json`.

## Hand someone a fixed preview

1. Check out a clean commit and run `pnpm qa:preview --commit <full SHA> --base <target-ref> --pr <number>` (repo branches only).
2. Share the printed `Try it` text.

The unsigned build lands in `~/dohc-previews/<id>`. Launch only via `Try it.cmd` (`app/dohc.exe` opens the installed profile). It isolates its profile but runs unsandboxed as the user; open only a fresh or copied workspace.

## Verify a pull request

A merge requires every selected job to pass on a commit covering the change. See [verification-queue.md](verification-queue.md) for the shared host queue.

- Reuse a passing run after a rebase if unchanged; rerun only what new edits affect.
- Check platform-specific behavior on that platform. Windows screenshot differences do not block merge (note them for follow-up).
- **Cloud PR checks** ([pr-checks.yml](../../.github/workflows/pr-checks.yml)) run on ready repo PRs (not drafts or forks) and replace local `pnpm verify:pr`. Android, Windows package, `editing together`, and `share page` run in the cloud only. iOS UI tests are advisory. When main's cache has no matching engine, Windows package builds the engine without optimizing dohc's own crates, on pull requests and on main; its job summary says which engine it used. Warm CI caches builds the optimized one after the merge, and later runs use that. A desktop release always smoke-tests the optimized engine. If a confinement job fails, use **Re-run all jobs**, not **Re-run failed jobs**. Timing targets/limits: 300 s / 400 s JS, 600 s / 700 s Rust; receipt `timing` is `within budget`, `over target` (passes with warning), `over budget` (fails), or `unmeasured` (>30 s runner wait).
- The JS budget counts up to 30 s of each worker's successful initial checkout. The last adjusted finish determines the gate time (`seconds`). The receipt keeps the actual elapsed time (`spanSeconds`) and each worker's excluded `checkoutDelaySeconds`. Failed checkouts still fail the gate.
- Each push to main runs every gate as `Main verification`. When merges land close together, a waiting run gives way to the newest.

### Run the gates locally

1. Fetch target base, inspect `pnpm verify:plan --base <target-ref>`, commit, and run `pnpm verify:pr --base <target-ref>` without editing the checkout.
2. Read `result.json` before reporting a pass (`stopped.after` names the first failing step; treat any `flaky` entry as a real bug until investigated).

Flags: `--job js|rust`, `--full`, `--keep-going`, `--reuse-rust <result.json>` (renderer-only fixes).

### Affected packages

The JS gate tests changed packages plus dependents; root/lockfile/crate changes test all; most Markdown changes test none (site docs, `docs/reference/`, and `skills/` are exceptions; run `pnpm verify:plan`; rules in [selection.mjs](../../scripts/verification/selection.mjs)).

### Repository tests

`pnpm test:repo` runs all repo tool tests when files in `pr-checks.yml`'s `repository` filter change; other JS changes run `pnpm test:repo:tree`. If a new repo test reads outside `scripts/`, `tools/`, `.github/`, and root, update `repository` (and `test:repo:tree` if it reads package source).

## Measure performance

Run `node tools/perf-profiling/run-profiles.mjs --output <directory> --seed <uint32>` on base and head with identical settings and keep both reports (`--tiny` only checks the harness).
