# Verify a change

Work in a separate checkout or worktree for each change. Keep its dependencies, builds, profiles and test data isolated. Run commands from the repository root.

## Prepare the checkout

### Run a focused check

Start with [one unit test](../../CONTRIBUTING.md#run-one-test). Choose the command that matches the file.

| Goal | Command |
| --- | --- |
| One workspace Vitest file, with its package configuration and runtime build if needed | `pnpm test apps/desktop/src/renderer/canvas/useCanvasLayouts.test.tsx` |
| An example included in [desktop Vitest](../../apps/desktop/vitest.config.ts) | `pnpm test examples/family-supper/supper.test.mts` |
| One named test, using a package-relative path | `pnpm --filter @dohc/workspace-core exec vitest run src/paths.test.ts -t "reserves the top-level"` |
| Repository tooling (Node test runner) | `node --test scripts/verification/js-tests.test.mjs` |
| All test steps for a package | `pnpm test --package @dohc/workspace-core` |
| See which checks a branch and local edits select, including untracked files | `pnpm verify:plan --base origin/main` |

Direct Vitest commands skip the build. For tests importing the app runtime, run `pnpm --filter @dohc/app-backend-runtime build` first and after runtime changes. Check the summary for skipped tests. For tests that need the native engine, prepare it below and set `DOHC_REQUIRE_ENGINE_E2E=1` to fail if it's missing.

### Prepare desktop and native tests

1. Install the [pinned Rust toolchain](../../rust-toolchain.toml) in addition to the [unit test prerequisites](../../CONTRIBUTING.md#run-one-test).
2. Run `pnpm setup:worktree`. This installs dependencies, checks Electron and runs the doctor. To repeat diagnostics use `pnpm run doctor` (`pnpm doctor` is pnpm's own command). On Linux, also run `pnpm exec playwright install-deps chromium` once (requires admin).
3. Run `pnpm qa:prepare` for tests that use a built engine or desktop. `pnpm qa:smoke` and `pnpm qa:e2e` handle preparation themselves.

For local Rust checks, install versions matching `.github/workflows/pr-checks.yml` within the [Rust build budget](../../.agents/skills/rust-gate/SKILL.md#cargo-outside-the-gate):

```sh
cargo install cargo-deny --locked --version 0.20.2
cargo install cargo-audit --locked --version 0.22.2
cargo install cargo-nextest --locked --version 0.9.143
```

## Prove the change

For a bug fix, show the focused test failing before the fix and passing afterward. After the last edit, run `pnpm fmt` on the changed JS/TS files, typecheck affected packages and run `pnpm test:repo:source`. For repository tooling, run `pnpm test:repo` instead, which includes the source checks. See [repository tests](#repository-tests) for how the gate selects these.

Save a long command's full output to a file and search the file. Don't rerun the command to filter its output differently:

```sh
node -e "require('node:fs').mkdirSync('.agent-artifacts', { recursive: true })"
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
- `new tests explained` fails when a pull request adds over 10 more tests than it removes and its description has no `## New tests` section. Cut tests and push, or add the section and use **Re-run failed jobs** once the run finishes. The job reads the description again, and passed gates don't rerun.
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
