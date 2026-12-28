# Renderer profiling harness

## Measure small apps on one canvas

Use an idle Windows desktop. Prepare an isolated checkout with `pnpm setup:worktree` and
`pnpm qa:prepare`, then run from the repository root.

```powershell
pnpm exec playwright test -c tools/perf-profiling/interactive-views.playwright.mjs --max-failures=1
```

Add `--grep "10 (static|apps)$"` for one pair or `--repeat-each=3` for three passes.
The run uses the checkout's built Electron desktop and debug engine with desktop test isolation.
Each case seeds a fresh home, relaunches on a blank canvas and opens a five-column grid of
5, 10 or 20 widgets. Both arms have the same local HTML counters, local approvals and tiny PNGs.
The grid references either the PNGs or the counters. Counters have no background work or storage.
The profiling slot checks registered builds, verification and heavy JS checks throughout each case.
An overlapping job fails the case. Rerun when clear. Other host activity can still affect timings.

Each case prints its `metrics.json` path under `.agent-artifacts/interactive-views`. Keep sibling
desktop logs, profiles and screenshots private. Compare cases at the same size, viewport, render tier
and view budget. Check the test result before interpreting the measurements.

- `initial` counts resolved placements, mounted webviews (cross-checked against live Electron guests)
  and explicit **App paused** cards. `interactive` counts guests that advanced their own counter after
  a trusted pointer click. These sequential probes test the resident set without rotating it.
- A first click without an acknowledged change in two seconds leaves `after` and its timing null.
  The harness warns, recomputes the hit point and records a separate `delayed` click. Two misses
  fail the case. Delayed actions never contribute to first-click counts or latency statistics.
  Check for misses even on passing runs. Timing distributions include successes only.
- `inputFramesMs` spans the guest click event timestamp to its second animation frame after changing
  the count, before and after switching. `zoomFrames` covers renderer frame intervals during two
  zoom-out and two zoom-in commands. Frame callbacks approximate presentation.
- `firstSwitchMs`, `awayMs` and `backMs` time the tab click to a frame after the stage and card shells
  appear. `firstReadyObservedMs` includes polling until images decode or apps report painted or paused.
  `preserved` counts resident counters that retained their value across the switch.
- `recoveryMs` spans sending **Open** through observing a successful click inside each app paused
  on return, including automation overhead. Each recovery also records when the desktop removed
  the webview's opacity mask (`paintedMarkerMs`), whether the first guest read then missed the
  counter, and when it was readable (`documentMs`). The mask can disappear before the app is usable.
  `eviction` checks one previously used counter again
  after displacement. A reset here concerns volatile document state only.
- `memory` gives Windows process-tree snapshots after a one-second pause on the blank canvas, with
  the fitted grid shown, while away and at the end. Compare `shown.total.privateBytes` against
  `blank.total.privateBytes` within each case, then compare that increase across arms. Working sets
  can count shared pages repeatedly. These snapshots cannot establish peak memory or leaks.

## Measure a Windows release package

Use this workload when comparing release startup, editing, workspace switches, and idle cost.
It launches the packaged executable with isolated local workspaces and a new profile.
It does not rebuild the package, change Electron fuses, or enable a product test bridge.

The default scenario, `canvas-smoke`, checks a private home on the canvas and compares no performance.
The comparison scenarios still wait at startup for the workbench that the canvas replaced, so on current builds they fail at their first launch until they are ported.

1. Install the checkout's pinned dependencies before the measurement slot.
2. Prepare baseline and candidate packages with their build receipts.
3. Reserve an idle Windows host and exclusive access to its desktop. Use Node 24.16 or newer and PowerShell 7.
4. Run `node tools/perf-profiling/packaged-benchmark.mjs --help` for the options.
5. Run each package with a new output directory and its full build commit:

```powershell
node tools/perf-profiling/packaged-benchmark.mjs --binary C:/packages/baseline/dohc.exe --package-commit <full-build-SHA> --output C:/perf/baseline-1 --label baseline
node tools/perf-profiling/summarize-packaged-benchmark.mjs C:/perf/baseline-1
```

Use `--label candidate` for the candidate. Keep the workload settings identical. Alternate baseline and candidate runs.
To alternate them for you and compare every journey pair by pair, use the [paired comparison](#paired-comparison).

`--admission true` makes a run take profiling admission: the harness refuses to start while a registered build or verification job holds its lane, and stops if one starts during the run. Presence always takes admission. Other scenarios skip it by default, so a preview smoke on a shared host does not fail behind another session's build. The paired runner passes `--admission true` on every run.

Each receipt records `settings.metricVersion`. Version 2 times a document open from the Explorer click; the harness first scrolls a virtualized row into view outside the timing. Version 1 receipts, which have no setting, included that scroll. The comparison refuses receipts of different versions.

On an Apple silicon Mac, pass the unpacked app bundle, such as `--package-dir apps/desktop/release/mac-arm64/dohc.app`.
Build it unsigned with `CSC_IDENTITY_AUTO_DISCOVERY=false` and `electron-builder --dir --mac --arm64`.
Use an output path without symbolic links, such as `/private/tmp/...` instead of `/tmp/...`. The app records workspace roots by their real path.
The macOS sampler reports CPU time from `ps` and private bytes as the physical footprint from `footprint`. It has no IO counters.
macOS cannot minimize another app's window without Accessibility permission, so the background idle phase hides the app instead.
The startup, full, switch, Go to, command palette, search and soak scenarios run on macOS. The scenarios that seed through the Windows job object do not.
Add `--typing-trace true` to the full scenario to time each key from its EventLatency trace slice, as the presence scenario does, instead of the censored Event Timing value.

To fail on a regression, run `node tools/perf-profiling/compare-packaged-benchmark.mjs <baseline-directory> <candidate-directory>`.
It writes `comparison.json` in the candidate directory and exits 1 when the candidate fails.
The candidate fails when:

- either receipt is incomplete, or the receipts differ in a setting other than `--find-cap` and `--write-cap`;
- the p95 of Collection open, typing on its own, or typing during an automation run exceeds the baseline's by more than 10% or 17 ms, whichever is larger;
- an automation case's median press-to-settled time exceeds the baseline's median by more than 25% or 17 ms, whichever is larger;
- an automation case has fewer than five runs on either side;
- a measurement the baseline has is missing from the candidate;
- any candidate automation case failed its own checks.

Contention cases, which type during the run, report press-to-settled with verdict `reported` and do not gate on that duration. Their typing-during-run check still gates on p95. Undersampled automation durations show `insufficient-runs`; missing measurements still fail.

Change the p95 margin with `--margin-percent` and the automation median margin with `--automation-margin-percent`. The defaults are 10 and 25. `--floor-ms` controls both floors, default 17. The comparison records all three values. The floor is one 60 Hz frame; these timings end at an animation-frame callback.

On this host, two three-run passes of the same main package failed 10 of 24 checks under the old p95 rule. Collection open and typing stayed within the margin. Finished-case medians agreed within 10% for 7 of 12 cases, but at-cap Finds varied 24 to 36%. Press-to-settled while typing varied 45 to 47%. With few runs, p95 is the slowest run, so one outlier decides the result. Use at least five runs per side for automations and alternate baseline and candidate runs.

An automation case is compared across receipts only when its fixture digest matches: the same records, steps, and expected outcome. A case whose fixture depends on `--find-cap`, or whose expected outcome changed with the limits, is checked only within the candidate.
Use `--engine-commit <full-SHA>` when a diagnostic package has a separately built engine.
The receipt records executable, ASAR, engine, harness, and helper hashes separately from the harness checkout commit.
Output directories cannot be reused. Failure logs and fixtures remain available for diagnosis.
Cleanup closes the recorded app and helper; failed startup and shutdown also terminate their owned process trees.
Ctrl-C and SIGTERM cancel pending launch or idle work, stop owned processes, and preserve the failed-run receipt.

The Collection and presence scenarios default to five runs; other scenarios default to three. Set `--runs` to override the default.
The default workload uses three fresh/restart cycles, 100-paragraph rich editing, 5,000-paragraph source editing,
30 trusted keystrokes per document, ten switches, and 60 seconds each of visible and minimized idle.
`--files 5000 --scenario switches` adds deterministic flat files; the two editor documents count toward each workspace's total.
Fixture receipts contain file counts and content/name digests. Other scenarios are `startup`, `small-switch`, and `small-tab`.

The palette, search, Collection, and soak scenarios launch once per run. `chat-history` launches twice: once to seed,
then a restart to measure. Each palette, search, chat, and Collection timing starts when the renderer receives the
trusted keydown or mousedown. It ends at the first animation-frame callback after the predicate matched, so within
one frame of the paint that first shows the surface. That callback runs before the paint when the match came between
frames, and one frame after the paint when the match came during a frame. The observer checks the predicate at
installation, on DOM mutations, on focus changes, and in every animation frame, so a change without a DOM mutation is
seen within one frame. `matchedIn` records which check saw the match: `install`, `frame`, `mutation`, or `focus`.
The end rule is the same for all four. Visible means the first frame where no ancestor computes to opacity 0; a palette
entrance animation counts from that frame, and `entranceAnimating` records whether it was still running. The harness
wall time sits beside each timing in the receipt.

- `--files 5000 --scenario go-to`: Ctrl+P to a focused Go to input, then `fixture-004242` one keystroke at a time, then a warm reopen. Each keystroke ends when the input echoes the prefix and the first row's highlighted characters are the whole prefix. The palette ranks and highlights rows in one render, so that row is the one the ranking for this prefix puts first. A row still ranked for the previous prefix highlights fewer characters, even when its name contains the new prefix, so it never ends a key. The summary calls this `keystrokeToFirstMatchPaintedMs`. After the last keystroke the first ranked row must be `fixture-004242.txt`. The harness then opens `fixture-004242.txt` with Enter and waits until its tab is selected and its text `fixture 4242.` shows, outside any timing. It then times one more warm reopen (`warmOpenAfterFileOpenToEditableInputPaintedMs`).
- `--scenario command-palette`: Ctrl+Shift+P to the first command row, then a warm reopen. Every palette close first waits until no animation runs on the palette or its ancestors. Go to's typing already outlasts the entrance animation; the wait gives the command palette's warm reopen the same settled start.
- `--files 5000 --scenario search`: the Search rail button to a focused input, then `fixture` and `fixture 4242.` submitted with Enter, each to its first result row and to the complete state. The harness then clears the input and types `fixture 4242.` one key at a time. The engine trims the query before it highlights, so `fixture ` highlights `fixture`. A key that changes the trimmed query ends when the first result row's highlight equals that trimmed query. Search keeps the previous query's rows on screen, and their highlight shows an earlier prefix, so they never end such a key. Every key also waits for its own search, with a new search id. A key that leaves the trimmed query unchanged, such as the space, shows the same rows and highlight as the key before it, so it ends when that search completes. Each key records which rule ended it in `endedOn`: `highlight` or `complete`.
- `--files 5000 --scenario go-to-mixed`: runs the same Go to samples after provisioning the admitted mixed-kind workload through a dedicated test relay. This arm signs in and relaunches. Use the signed-out `go-to` arm for Pass A comparisons.
- `--files 5000 --scenario chat-burst`: with `small.md` open, an agent posts one #general message and 29 replies through the checkout CLI, after main, the renderer and the engine are quiet. The receipt records CPU per process kind from before the first post until main, the renderer and the engine are quiet again. Quiet includes the renderer, so the closing snapshot keeps the renderer's work on the last reply. The paired headline metrics are main and renderer CPU.
- `--files 5000 --scenario chat-composer [--chat-messages 50]`: seeds `--chat-messages` top-level #general posts (not replies) through the checkout CLI, opens the channel, and waits until the feed has loaded them: a feed row's `aria-setsize` equals the posts seeded and no loading state shows. The feed is virtualised, so the harness counts its length, not its cards; a feed that never lists them fails the run. It then types `--keystrokes` keys in the composer. A textarea's value change fires no DOM mutation, so each key's `keydownToPaintedMs` is its EventLatency trace slice, as in presence typing, and a key the trace cannot match fails the run. The receipt records the posts seeded (`posts`, and `settings.chatMessages`), the post cards the loaded feed mounted (`postCardsMounted`, at least 1), and the trace's path and validation. The paired runner uses the default 50.
- `--scenario chat-history [--chat-messages 200]`: seeds one #general post and its replies through `packages/cli/bin/dohc.js` against the running package, restarts, then opens the channel to its post card and the thread to its first and to all comment rows. One observer carries both comment milestones from the same click.
- `--scenario collection [--records 500] [--find-cap 50] [--write-cap 200]`: seeds `records/collection.yaml` and Markdown records with pre-minted ids, waits for the Explorer to mark the folder as a Collection, then opens it to the first table rows. It then runs the typing workload in `small.md`, then the automation phase described below.
- `--scenario presence [--presence-peers 2]`: owner typing at the end of rich documents with 100 and 5,000 paragraphs, first solo and then with admitted remote editors. See [Presence typing](#presence-typing).
- `--scenario soak [--soak-minutes 10]`: repeats a mixed cycle (open both documents, Go to typing `small`, command palette, search for `Performance`, two switches) until the time is up and records working set and private bytes per process kind after each cycle. Each cycle records its search query. The document-open and switch timings are the existing harness wall-clock observations.
- `--scenario soak --soak-minutes 60 --heap-snapshot-minutes 10,60`: also captures renderer heaps at the first completed cycle boundary at or after each requested minute. Minutes must be distinct positive integers within the soak duration. Capture is off by default.

Heap capture waits until both workspace switches finish, leaving workspace 0 selected with no workload step running.
The renderer pauses while HeapProfiler collects and streams the snapshot. The next cycle starts after the file closes.
Each run directory holds `renderer-heap-10m.heapsnapshot` and `renderer-heap-60m.heapsnapshot` for this example.
Incomplete files keep a `.partial` suffix.
Each capture receipt records its boundary `cycle`, requested and actual elapsed times, byte count, status, and `pauseMs`.
The soak receipt and summary also report total `heapSnapshotPauseMs`. Capture pauses are outside measured cycle durations.

`go-to` and `search` reject `--files` below 4243, because their queries name `fixture-004242`.
`go-to-mixed` requires at least 5,000 files to include generated sources and that target.
Search waits for the Explorer to list every fixture file before it submits. A sample whose search id changed before Enter is flagged `debounceFiredBeforeSubmit`.
With an engine capture, search queries the engine index and returns at most 50 results in one batch, so `limitHit` false does not mean the results are complete. `sawUpdating` records whether the view passed through updating, whose retry backoff lands in the settled time.
Chat seeding runs `seed-chat-cli.mjs` through `scripts/verification/process.mjs`. The packaged benchmark throws unless it runs on Windows, so seeding always runs in that runner's job object. The job kills every descendant when the harness-owned job owner exits, including a CLI worker whose launcher exited abnormally. Each CLI call times out after 60 seconds. Each message still runs two Node processes, the launcher and the CLI. Output returns only after both pipes close. The receipt hashes `packages/cli` bin, src, and package.json, the seed script, and the runner. The thread comment list is not virtualized, so every reply renders.
The Collection table is virtualized and pages on demand: `rowsRendered` is the visible window and `loadedRecords` is the first page.

The automation phase measures Collection automations in both kinds of Collection. It writes `automation-bench/` to disk, as an agent would, and creates the generated dataset `automation-data/` through the checkout CLI. `dataset-cli.mjs` calls the CLI's own `executeCli` in one process and runs in the same job object as chat seeding. Each Collection has a trigger record, one Button field per case, and one automation per case in `automations.yaml`. Only a press starts a run, so seeding starts none. The cases:

- `baseline`: one Find of 50 records, then 4 fields on each, 200 assignments.
- `find-500`: one Find of 500 records, then 2 fields on each, 1,000 assignments.
- `five-finds`: five Finds of 100 records each, overlapping by 50, then 2 fields on each, 1,000 assignments.
- `set-then-find` and `add-then-find`: a Find after a Set or an Add. `visibility` records whether the later Find saw the earlier step's change (`stepwise`) or the records as they were when the run started (`run-start`).
- `find-at-cap` and `find-over-cap`: a Find of exactly `--find-cap` records and of one more. A second Find then sets one field on 10 of them, so the case stays under the write limit.
- `wide`: 50 records with 4,000-character notes, about 200 KB of formula scope, set to a 3,900-character literal.
- `baseline-typing` and `find-500-typing`: the baseline and 500-match cases again, with the typing workload in `small.md` while they run. A case expected to finish fails when no keystroke arrived between the press and the settle text.

`--find-cap` and `--write-cap` name the limits the package under test enforces; they default to the current ones. A case over either limit must be refused with the executor's limit message and leave every record as seeded. Any other case must finish with every record at its expected value, read from the settled Markdown or through the dataset's approved list operation. A case that does neither fails the run. Pass the candidate's limits to measure a package that raises them.

Before the first document case, the harness scrolls the table until it holds every record, so no Find runs before the engine indexed the records it wrote. Before each press, the harness dismisses the shown toast and waits until main and the engine use under 5% of one core for three consecutive intervals of at least one second. The settle text counts only inside the toast stack or the Notices panel. A press that does not settle within five minutes fails the run.

Failed runs settle on main's `Automation "<name>" failed` Notice, including document and dataset refusals. Their settle time ends after main reports the failure. Failed and refused settle times are not comparable with receipts from before #1562. Recovery failures also match `Automation "<name>" did not finish` and `Automation "<name>" switched off`. A press that fails before starting still matches `<field> did not start.` Successful, skipped, and ended runs keep their renderer settle texts.

After a failed settle, the harness reads main's Notice list through the preload bridge, without opening the Notices panel. It selects a failure Notice whose id was absent before the press, scoped to the workspace, Collection path and automation. This distinguishes document and dataset Notices with the same title. `reason` records that Notice's body. When no Notice matches, it records the observed settle text, up to 500 characters. Verification and `journal.runs` use only this press's saved run. A failed settle counts as `refused` when the Notice body matches an executor limit message. A failure with no limit message stays `failed`.

Each case records:

- the time from the trusted mousedown to the first animation-frame callback after the settle text appeared;
- `startMs`, from that mousedown to the run header's `startedAtMs`, which the executor sets when it creates the run, before any Find. It covers the press, the claim and loading the automation;
- `runMs`, from `startedAtMs` to `finishedAtMs`, which covers every Find, formula evaluation and write;
- `findMs`, the sum of saved steps' reads and Finds, and `planMs`, their planning and formula evaluation;
- `writeMs`, the sum of saved effects' application times, and `writes`, their completed application count. One Set effect can change several fields on one record. Kept or skipped results still count as completed applications;
- `appendMs` and `appendCount`, the sum and count of measured effect-result appends, including opening, appending, flushing and closing the progress file;
- the saved run's header and progress bytes, and the header's sampled peak;
- CPU per process kind until the run settles. The formula evaluator runs on a worker thread in main, so its CPU is part of main CPU;
- sampled peak memory per process kind, and renderer long tasks until the settle text painted.

Stage times use the executor's clock. Step lines carry `findMs`, `planMs`, `appendMs` and `appendCount`; effect lines carry `writeMs` and `writeCount`. Reads include acquiring read access and checking permissions. Append totals measure the executor's awaited `appendEffect` call, including store queueing and filesystem checks. The existing final save persists them. Run setup and step saves remain outside stage totals. Created-record and replan lines saved during effect application count toward `writeMs`. Timing adds no journal writes or flushes.

Append timing stays missing if a resumed step has effects whose append timing was not saved, or if its count does not cover every saved effect. A measured step with no effects has zero append time and count.

A run refused before saving its first plan leaves its times and count missing. A later refusal retains measurements only for saved stages. Older journals without timing fields, and totals with an unmeasured saved stage, stay missing. The summary reports sample count, p50, p95 and maximum for each metric. Snapshots come about once a second, so a short memory or header peak can be missed.
Soak growth includes allocator and garbage-collector timing. It is not a leak proof.
A chat lane with a long history has no seeding path outside the product UI or the engine daemon, so the benchmark does not measure it.

Startup's headline is `startup.splits.editorEditableMs`: the app's own `dohc:launch:editor-editable` mark, converted through the renderer's `timeOrigin` to time since the harness spawned the package.
MarkdownView records that mark once per process, at the first commit where a rich editor's own DOM is writable, with the document's path.
The harness refuses a launch whose mark names another document, or whose renderer started more than one workspace switch.
A launch without the mark keeps a null headline, and the paired comparison counts it as a missing sample.
The harness still waits for a naturally visible app window and the expected editable document, then two animation frames.
That wait validates the launch. Its observed latency, `editablePaintObservedMs`, includes CDP, window verification, and scheduling, and stays in the receipt as a secondary field.
Only the startup journey reads the marks. `startup.splits` also holds the first mount's `dohc:workspace-switch:1:*` marks in milliseconds since spawn.
It also holds `elapsedBootMs`, from Navigation Timing `responseEnd` to the `dohc:boot:bundle-evaluated` mark at the top of `main.tsx`.
That interval covers loading, parsing, and evaluating the module graph.
`spawnedObservedMs` includes synchronous spawn and receipt writes; it is not OS process birth.
Native launch marks start at module evaluation. Renderer paint timestamps are aligned with the harness spawn wall clock.
Workspace-switch phases come from production performance entries; external click-to-editable observations remain separate.

Only reported Chromium EventTiming durations are called input-to-next-paint. The reporting floor is 16 ms;
missing samples stay missing, including when no typing workload ran. Trusted CDP input excludes physical keyboard delivery.
Idle counters cover observed descendants and match PID plus creation time. IO counters are not physical disk traffic.
Context switches and hardware wakeups are unavailable. Minimized idle does not represent every background or power state.
The loopback updater feed advertises no installable update. Fresh profiles do not imply a cold OS cache.
The app receives no inherited `DOHC_*`, `NODE_OPTIONS`, or `ELECTRON_RUN_AS_NODE` settings.
Only the controlled loopback `DOHC_UPDATE_URL` is added.

`--profile-renderer true` records diagnostic switch CPU profiles.
`--profile-main true --scenario startup` requests V8 startup logs and requires an output path without whitespace.
Main profiling must produce a log matching the recorded main PID.
CPU-profiled runs and `--heap-snapshot-minutes` runs are marked diagnostic in summaries.
The comparison command refuses diagnostic runs. Use separate uninstrumented soaks for the memory budgets.

### Paired comparison

The paired runner alternates the two packages one unprofiled run at a time. Pair 1 runs the baseline first, pair 2 the candidate first, and so on.
Startup runs 10 pairs by default, and every other journey runs 5:

```powershell
node tools/perf-profiling/paired-benchmark.mjs --baseline-binary C:/packages/base/dohc.exe --baseline-commit <full-SHA> --candidate-binary C:/packages/next/dohc.exe --candidate-commit <full-SHA> --output C:/perf/paired-1
node tools/perf-profiling/compare-paired-benchmark.mjs C:/perf/paired-1 --target go-to.keystrokeMs --noise C:/perf/noise.json
```

`--journeys` selects journeys, and `--pairs` and `--startup-pairs` change the pair counts. Each run is one `packaged-benchmark.mjs --runs 1 --admission true` invocation, which takes profiling admission itself.
The runner writes `paired.json` after every run.

When admission refuses a run, or stops it because a registered build or verification job started, the runner waits. Another benchmark holding the profiling slot counts the same way. Every 30 seconds it checks the host and logs the busy lane kinds, including `profiling-slot`. Once no lane has an owner or waiter, it redoes the whole pair from its first side, so a pair's two runs stay adjacent. The earlier attempt's directories move to `<directory>.attempt-<n>`. Refused runs and waits count toward `--max-wait-hours` (default 8). At the cap the runner stops with status `admission-timeout` and keeps completed pairs. Any other failed run stops the runner with status `failed`. A failed paired run cannot resume, since its failure stays in the sample; start a new paired run with a new `--output`.

To resume, rerun the same command with the same `--output`. The runner keeps every complete pair, redoes a half-finished one, and continues the plan. It refuses to resume when the package paths, commits, package digests, pair counts, journeys, harness arguments, or harness files differ, or when the run is already complete or failed.
A package digest is one SHA-256 over `dohc.exe`, `resources/app.asar`, and `resources/workspace-engine/dohc-workspace-engine.exe`, plus the capture reader when the package has one: every file under `resources/engine-reader` and the Node runtime it runs on, `resources/app-compiler/node.exe`. The runner refuses a package missing any of the first three. Each receipt records its package digest, and the comparator fails a run whose digest is not its planned side's.
The harness fingerprint (`harnessSha256`) is one SHA-256 over every script in this directory except the tests and the comparator, the checkout CLI in `packages/cli`, the process runner in `scripts/verification`, and the build-slot and git modules the harness imports. A changed default workload refuses the resume too.

The `collection` journey passes `--collection-open-only true`, so each run stops once the Collection's first rows paint; the comparator reads nothing after that.

The comparator reads each journey's headline metrics and compares them pair by pair. It writes `paired-comparison.json` and exits 1 on failure.
A difference is candidate minus baseline. Lower is better for every metric.

- A `--target` metric, or every metric under a prefix such as `startup`, must improve. Its median difference must beat the largest of 5% of the baseline median, twice its noise floor, and 8 ms for times. The candidate must also win 80% of pairs: 4 of 5, or 8 of 10 in each startup phase.
- Every other metric fails when its median difference exceeds the largest of 5%, twice its noise floor, and 17 ms for times. CPU, memory, and idle metrics use the percentage and the noise floor only.
- A p90 keystroke only guards against regression, even under a target prefix.
- A missing receipt or sample fails, including one key or one run of a journey: the comparator never computes a median or percentile from fewer samples than planned. A profiled receipt and an incomplete run also fail.
- A run with a failed attempt fails even when a later attempt completed, since redoing only the failures would bias the sample.
- A journey with fewer than 5 pairs, or startup with fewer than 10, is a smoke result: it fails with a problem that names the pairs it had.
- The noise floor is required. A comparison fails without `--noise`, and fails for every compared metric the noise file has no floor for.

To measure the noise floor, run the paired runner with the same package on both sides. Then write the floor:

```powershell
node tools/perf-profiling/compare-paired-benchmark.mjs C:/perf/noise-run --noise-out C:/perf/noise.json
```

The floor is the 80th percentile of the absolute per-pair differences for each metric. Pass the file to later comparisons with `--noise`.
The noise file records the harness fingerprint and each journey's harness arguments. `--noise` refuses a file whose fingerprint differs from the paired run's, or whose arguments for any compared journey differ or are missing, and names the journey.
`--noise-out` refuses two different package digests, an incomplete paired run, a smoke result, and a run with any missing receipt or sample. It checks all of these before writing any file, so a refusal writes nothing. With `--noise-out` the exit code reports only whether the noise file was written, since a noise run has no floor of its own to compare against.

### Presence typing

Run each package in the reserved measurement slot. Use the same command settings on both sides:

```powershell
node tools/perf-profiling/packaged-benchmark.mjs --binary <exe> --package-commit <full-build-SHA> --output <new-directory> --label baseline --scenario presence --runs 5 --keystrokes 60 --presence-peers 2
node tools/perf-profiling/summarize-packaged-benchmark.mjs <baseline-directory>
node tools/perf-profiling/compare-packaged-benchmark.mjs <baseline-directory> <candidate-directory>
```

Use `--label candidate` for the second package. Presence refuses fewer than five runs and accepts two to eight peers.

Each run first opens both documents in the package, then closes it before reading their canonical engine snapshots.
The desktop E2E helper `presenceBenchmark.ts` creates an isolated local relay deployment and a TLS endpoint using the checkout's test CA.
It provisions a device-host credential and writes the native ingress and desktop owner-host configuration from `selfHostLiveProfile`.
The harness restarts the same profile with fixture-only `DOHC_DESKTOP_OWNER_HOST_CONFIG` and `NODE_EXTRA_CA_CERTS`.
The packaged desktop's own daemon and open editor serve as the live host through `desktopOwnerHost` and the authenticated device-control bridge.
There is no service-host substitute. The fixture registers the package's CRDT baseline with the relay and waits for owner adoption before measuring.

For each document, the owner types `--keystrokes` trusted keys at its end, with no peers, using the existing typing collector.
The fixture then admits N named Edit recipients through `/sync/live/desktop-open` and the production named-live transport.
Each peer edits its first body block at 5 characters per second and publishes relative selections through the existing presence channel at 20 Hz.
The driver keeps one tick in flight and schedules each deadline from the current time, without catch-up bursts.
Only publications and edits between the first and last trusted key count toward the achieved rates.
Rates below 18 selections or 4 edits per second fail the workload. Any gap above 100 ms also fails, including either window edge.
The output records each peer's largest gap and counters.
Before closing, peers stop generating edits and wait for every pending update acknowledgement, bounded by the fixture signal and 120-second deadline.
A peer that leaves the live state fails the drain immediately; cleanup preserves that failure.
The harness then waits up to 120 seconds for the owner's editor to contain exactly the total inserted marker count.
A delivery timeout reports the observed count. Peers leave before the next document.
Just after the last key's end mark, the owner must already show at least `sum(windowEdits) - peers` insertions, allowing one in-flight edit per peer.
Later catch-up cannot turn a stalled typing window into a pass.

Before and after each typing arm, the harness takes ten renderer clock samples between Node monotonic timestamps.
The shortest round trip supplies the midpoint offset. If it exceeds 5 ms, the harness retries once after a paint, then refuses the run.
The two selected offsets must agree within 3 ms. Peer ticks and the rebased first-to-last-key window use the Node clock.
The output retains both batches, selected offsets, round-trip intervals, and drift; owner awareness uses its original renderer window.
The owner observer counts remote awareness updates during the typing window through the Tiptap caret provider's awareness.
It reports `presenceUpdatesReceived` and the binding explicitly. An unbound baseline reports zero.
A caret extension without observable awareness or received updates refuses the run.

The harness builds the object topic with the product's `docPresenceTopic` from `apps/desktop/src/renderer/collab/docPresence.ts`.
The Markdown editor exposes the bound awareness through the caret extension's standard `options.provider.awareness` for this observer.
Both sizes use the rich editor. The retained baseline package may have no Markdown caret binding; record that limitation with the package receipt.

The result stores raw keystrokes and long tasks for each arm and document in every run.
The summary pools keystrokes within each run to obtain p50 and p95, then preserves those per-run rows.
For each percentile, the comparison takes the median of the baseline runs and the median of the candidate runs.
The candidate may exceed baseline by `min(8 ms, max(baseline maximum minus minimum, 2 ms))`.
Solo and peer typing must both pass, for both document sizes. Neither side may contain a long task.
Missing trace timing, a source editor, an incomplete peer workload, or fewer than five runs refuses a passing verdict.
The presence rule is fixed; the comparison's automation and percentage margin options do not change it.

Both arms use the same CDP trace categories, `input,blink.user_timing`, during the typing window.
The input category enables Chromium's `EventLatency` slices. User Timing marks bound each trusted key in the trace clock.
Each key must match one `KEY_PRESSED` slice in the owner's renderer and reach a compositor presentation.
The slice's presentation timestamp minus its generated timestamp supplies the uncensored input-to-next-paint value in milliseconds.
After the last key's paint wait, both rich arms wait for three more owner animation frames before stopping the trace.
This frame wait has a one-second deadline. The completed trace must still contain the final key's presentation stage.
The harness retains each raw trace, its categories, browser revision, per-key matches, and validation result.
Missing, ambiguous, untrusted, or unpresented keys fail the run.

Event Timing remains supplemental. For each reported keydown, its duration must agree with the trace within 5 ms: 4 ms for its 8 ms rounding interval plus 1 ms.
A mismatch fails the run. Omitted Event Timing entries do not remove fast trace samples or affect the verdict.
The output records the checked count, individual differences, maximum difference, and agreement result.
The two-frame diagnostic remains separate. Required tracing runs in both arms and both packages; optional CPU profiling still prevents performance comparison.

The trace contract was checked against [Chromium 150's recorder](https://github.com/chromium/chromium/blob/69bf1c67cb894365d151bd020bb0171fd583633a/cc/metrics/event_latency_tracing_recorder.cc).
Run this dry hook smoke against the checkout's Electron before packaged measurements:

```powershell
node tools/perf-profiling/presence-typing-trace-smoke.mjs --output <new-directory>
```

The smoke opens an isolated, temporary contenteditable window. It launches no dohc workspace or packaged benchmark.
Eight keys alternate short and 25 ms fixture handlers to exercise uncensored timing and the Event Timing cross-check.
The smoke waits for the final slow key's Event Timing report before stopping the trace.
It retains the trace and validation receipt, closes its own process, and removes the temporary profile.

The orchestrator owns packaged measurements and the final performance verdict.

This harness profiles the desktop renderer on seeded workspaces. Each scenario
opens its file from the canvas Files list, and measures:

- `excalidraw-profile`: pointer-frame dragging in the 1,500-element scene.
- `bigdoc-profile`: opening, typing in, and saving the 250 KiB document.
- `bigdoc-read-profile`: a settled read of the 3 MiB Markdown document.

`bigdoc-profile` fails when `savedAfterTypingMs` exceeds 30,000 ms, after it writes its artifact.
The engine is a debug build that re-proves its note cache after every edit, so its save time is not a product number.
Cargo.toml optimizes the crates that do that work. Without them, this save takes about a minute.

The reader is the next agent preparing a scheduled profiling run.

## Profile synced homes, shared canvases and published forms

Run `pnpm qa:prepare` first. Set `DOHC_PROFILE_OUTPUT` to a fresh absolute directory for private results.
Run one case at a time on an idle machine. For a one-sample pilot set `DOHC_PROFILE_SMOKE=1`.
Unset it for the 20-sample run.

```sh
pnpm --filter @dohc/desktop exec playwright test -c e2e/profiling/playwright.config.ts drive.spec.ts --grep "Drive live loopback"
```

Replace `live` with `opens`, `files` or `published`. Replace `loopback` with
`simulated` for a fixed 220 ms client round trip. Both arms run locally with test authentication,
an unpackaged desktop, a debug engine and a compiled relay. The simulated arm delays each direction by
110 ms on the desktop proxy and on guest HTTP requests to the viewer and app. The internal share-web
hop stays local. Connection setup, jitter, packet loss and bandwidth constraints are outside this model.
These timings diagnose the local build. They cannot establish deployed performance for a region.

- `opens` switches back to an existing synced home through File → Open recent. Each shared open starts
  in a fresh recipient profile with a resolved invitation. Both timers end when the canvas shows the note.
- `live` inserts one token in an invited editor's hosted note and waits for the owner's open editor to
  show it. The first edit warms the connection. File persistence is checked outside the timer.
- `files` writes a new 4 KiB file and waits for the same bytes on a second device. The outage case
  disconnects both clients until the sender reports its first failed pass. Resume starts when the proxy
  reopens. The normal retry schedule applies. Peer file checks poll every 20 ms.
- `published` opens a fresh browser context for each guest while the desktop is closed. It measures
  navigation through Open app and filling the first field, then Submit to receipt. After a relay
  restart the reopened owner's list must match the complete set of acknowledged responses exactly once.

Each full run records individual elapsed times in milliseconds and nearest-rank p95 before reporting
threshold failures. A timeout, an incomplete run or competing registered build work invalidates the run.
Keep the Playwright results private. They can include test links and local paths.

## Measure document-size limits

This is PR 1 of 5. It measures the decision without changing a product limit.
Prepare the release package and its matching relay checkout before the booking.
Run pnpm --filter @dohc/app-backend-runtime build in that checkout.
Keep any diagnostic content/SQL/state raise in a disposable checkout; preserve its patch and build receipt.
Native ingress, worker and process memory budgets stay unchanged.

Calibrate the estimate with a packaged pilot first. It runs one size, four pairs per shape, the relay and a one-minute soak:

~~~powershell
node tools/perf-profiling/packaged-benchmark.mjs --binary <release.exe> --package-commit <SHA> --output <pilot-directory> --label candidate --scenario document-size --document-mode pilot --document-mib 2 --runs 4 --keystrokes 60 --soak-minutes 1
node tools/perf-profiling/summarize-packaged-benchmark.mjs <pilot-directory>
~~~

Read `documentSize.timing` in the summary. `pairMs` covers pairs 1 to 3 with peer and churn arms and lean pair 4.
`relayCaseMs` is the relay work per case, and `seedMsPerValidation` is the seeding wall time per validation across both workers.
Treat `seedMsPerValidation` as a lower bound. Each validation replays the whole suffix, and cut reads and commits run serially on the relay's main thread.
The pilot seeds to 452 entries; the full run seeds to 3,855, about 1,930 on average.
Scale the pilot's cost by suffix length with each relay case's `seed.windows`, which record suffix, CPU median and wall time per 128 seeds.
Relay and seed costs also grow with document size, so 2 MiB values understate larger sizes.
Also read each phase's `rate` and the soak's `compactionTimings` against its `compactions`.
The pilot reaches no checkpoint and never stops seeding. Pilots cannot choose a limit.

Run the full benchmark from the harness checkout on an admitted idle Windows host.
Run the baseline first. The candidate's `--baseline` names the baseline's output directory:

~~~powershell
node tools/perf-profiling/packaged-benchmark.mjs --binary <baseline.exe> --package-commit <SHA> --output <baseline-directory> --label baseline --scenario document-size --document-mib 2,5,8,10 --runs 20 --keystrokes 60 --relay-sessions 1,2,4 --updates-per-second 8 --churn-edits 100000 --soak-minutes 60
node tools/perf-profiling/packaged-benchmark.mjs --binary <release.exe> --package-commit <SHA> --output <candidate-directory> --label candidate --baseline <baseline-directory> --scenario document-size --document-mib 2,5,8,10 --runs 20 --keystrokes 60 --relay-sessions 1,2,4 --updates-per-second 8 --churn-edits 100000 --soak-minutes 60
~~~

Use --relay-checkout <path> or --engine-commit <SHA> when those inputs differ.
The candidate decides its 2 MiB extensions and early stops against the baseline receipt, and records that receipt's hash.
Summarize each result.json, then run compare-packaged-benchmark.mjs <baseline-directory> <candidate-directory>.
The comparison is inconclusive when the candidate recorded another baseline receipt.
The receipt hashes sources, packages, engine, schema, fixtures and harness, and saves the relay patch.
Full and soak remain separate release requirements; other scenarios keep their settings comparison rules.

Book **six hours per package**. The uncalibrated normal estimate is **5.1 hours**:
115 minutes for 106 lean GUI pairs at 65 seconds, 5 for controls, 26 for seeding,
90 for the other relay and fixture work, 60 for one soak and 10 for setup.
Seeding is 61,680 validations, 30,840 per worker, at the 50 ms CPU budget.
A size whose fresh separate arms exceed that budget stops before it seeds.
Seeding itself stops once a 128-seed window after the first has a CPU median over that budget.
These stops bound worker CPU, not main-thread wall time.
An extension adds 18 to 33 minutes, at most one per size.
A fallback soak adds 60 minutes. It fits only when the calibrated normal run is under five hours.
The six-hour deadline aborts owned work and marks unfinished evidence inconclusive. It never grants a size.
Baseline runs only the 2 MiB relay/churn/soak arms, plus three GUI refusal pairs per larger shape,
about three hours. This saves baseline work without treating a refusal as performance evidence.

| Work | Gate configuration | Confidence cost |
| --- | --- | --- |
| Sizes | All 2, 5, 8 and 10 MiB, exact UTF-8 including frontmatter. | No size interpolation. |
| Shapes/pairs | Formatted-retained: ten 2 MiB control pairs, twenty at each larger size. Other shapes: three pairs each. | Twenty-pair p95 is second-slowest; ten-pair p95 is slowest. Shape proofs have weak tail power. |
| Extension | An arm whose planned-pair open, first-key or typing p95 is within 10% of its limit gets more pairs right away: shapes to twenty, the worst shape to forty. At most one arm per size, the first in run order. The comparator repeats the decision with the same control. | 17 to 30 more pairs. Twenty-pair p95 is second-slowest and forty-pair third-slowest, not distribution-free bounds. |
| Stops | After each case, a candidate checks it as the comparator does. A failed or missing check ends the run, because no larger size can be chosen. A stopped run first finishes its forty control opens in fresh launches, so a smaller passing size stays choosable. In the relay, a failed separate arm or separate CPU over budget skips the case's later arms and churn. Seeding stops once its CPU median exceeds the budget. | Larger sizes stay unmeasured once a smaller size fails. |
| Correctness | Export/history in the first three fresh/restart pairs; full durable hash every pair. Three peer/churn renderer arms per shape. | Rare correctness failures have less repetition. |
| Controls | Forty 5,000-paragraph opens and forty with 500 distinct local links, pooled once across fresh launches. Startup pools all launches. | One pooled control across forty fresh launches; no per-size control gate or variance estimate. |
| Relay | Independent of GUI pairs: 240 updates/session for separate 1/2/4 and shared 4, on the worst shape at every size. Other shapes get separate/4 and native separate/1 proofs. | One independent worker/storage launch per arm; update percentiles do not estimate run-to-run GC/JIT variance. |
| Long suffix | Worst-shape separate/4 seeds 3,855 production-validated commits into each document, across both workers. Its timed updates see suffixes of 3,855 to 4,094 entries, the longest the journal allows. Separate 1/2 and shared 4 start fresh; separate/4 bounds their CPU, wait and slot at that suffix. | Seeding is unpaced and excluded from latency statistics. CPU p50 is a long-suffix median, an upper bound on the steady state; mid-suffix updates are not sampled. Shared latency remains diagnostic. |
| Checkpoints | Each separate/4 document's last timed update commits the real 4,095th entry and its checkpoint. Unit-test both count and 20 MiB suffix-byte triggers. | Byte-trigger timing is not measured: a large artificial update would change the workload. |
| Churn | Exactly 100,000 edits, eight client IDs; exact state-ceiling crossing search capped at one million, then censored. Replay churned separate 1/4 and shared 4; other shapes separate 1/4. | No decision loss from censoring beyond required headroom. Churned relay samples have short suffixes; the seeded separate/4 arm covers long-suffix replay cost. |
| Joins | Separate/1: worst shape has twenty native and twenty named/link socket joins across fresh/restart; other shapes have six native and twelve socket proofs. | Join tail has twenty samples. ACK/native-drain latency is diagnostic, not an unapproved gate. |
| Soak | One sixty-minute formatted-retained soak starting at 100,000 edits at the largest otherwise-passing size; next size down if it fails. At most two hours. | Smaller sizes and other shapes rely on rising memory cost; there is no independent sixty-minute sample for them. Two failures leave no qualified raise. |

Long paragraphs exceed 700 bytes so normal fixtures retain node headroom at 10 MiB.
Separate 120-byte paragraph/list/table probes enter the real relay validator and report their admission/refusal and node/depth counts.
Native admission is exercised when the relay accepts. Rust exposes no node-count metric; the harness does not invent one.

A second production IPC session stays connected to the GUI's canonical engine Y.Doc for the peer control.
Another arm applies 100,000 CRDT replacements through that session before GUI open/typing.
This measures renderer fan-out and churn; named/Edit-link network peers are covered separately by real socket/provider probes.
Trusted selections alternate beginning/middle/end. Preparation waits two frames after scrolling.
Key timing starts at event.timeStamp and ends in a MessageChannel task posted from rAF, including queue and layout/paint opportunity.
Edit activation is separate; edit-ready is first content plus activation, excluding Playwright's scheduling gap.
Total click-to-editable remains diagnostic. History/export use the ordinary bridge and Copy as Markdown.

The relay uses production SQLite, authority, journal/checkpoint code and two real workers with a **512 MiB hard old-generation limit**.
Each relay arm runs in a fresh owned process, excluding earlier proof/churn allocations. Fixture Y.Docs live in a separate owned process with independent client IDs, including shared-document peers.
Proof clients allocate only after timed samples finish. Private bytes gate on the relay PID only. The process inventory separately reports native and generator memory.
Native draining happens after the measured admission loop; it cannot throttle offered validation load.
The scheduler offers eight updates/s/session and records achieved rate, queue lag, worker CPU, wait, slot and occupancy.
Boundary/25 ms worker heap samples can miss brief peaks. Exclude final heap sampling from occupied time.
A five-second asynchronous process sampler replaces one-second pwsh launches; its cost is recorded.
GUI memory and history probes run independently of typing.
The engine compacts a document once 64 updates are pending past its snapshot.
Only the soak times compaction. The soak gates its edit rate, not typing latency, and arms that gate typing latency never wait on the engine.
Before each soak key, the harness reads the edited document's head.
In the last four keys before the threshold, each key waits for an append, so the harness finds the key that crossed it.
Compaction timing starts at that key's dispatch and ends when the new snapshot is visible.
If the editor's saves trail by four keys or more, a key can cross the threshold without waiting, and that compaction has no timing; the half-coverage rule then fails the soak. If they trail by fewer, the append a key waits for can be an earlier key's, so timing starts a key late and leaves out part of the save delay. Compare `compactionTimings` with `compactions` after the first soak at 10 MiB.
A detached 5 ms poll times it while typing continues, so compaction neither stalls the soak's rate nor goes untyped.
The soak's compaction check needs a timing for at least half of the observed compactions.
A 60-key arm spends most of each 125 ms key on CDP round trips and frame waits, so its rate measures the harness.
A longer arm keeps the same per-key cost, so 60-key arms report their rate and the soak gates it. Latency samples do not depend on the rate.

| Gate | Budget |
| --- | --- |
| Relative comparisons | Each records baseline, spread and margin. Allow max(10% of control, 17 ms, control p95 minus p50). Candidate variability never enlarges its own allowance. |
| Startup; 500-link open | Matching package baseline with that margin. Startup p50; links p50/p95. |
| First key/typing | 2 MiB versus matching baseline; larger sizes versus this package's matching 2 MiB solo/peer/churn control. Same margin at p50/p95 for solo and p95 for peer/churn. |
| 5,000-paragraph control | Open p50/p95 <=487/532 ms, measured once. |
| 2 MiB first content; edit-ready | p50/p95 <=487/532 ms; 750/1000 ms. |
| 5 MiB first content; edit-ready | 750/1000 ms; 1250/1500 ms. |
| 8 MiB first content; edit-ready | 1000/1250 ms; 1750/2000 ms. |
| 10 MiB first content; edit-ready | 1250/1500 ms; 2250/2500 ms. |
| Achieved edit rate | >=456 edits/min over the soak and >=7.6 updates/s per separate relay session. 60-key arms report their rate. CPU and recorded writes normalize to 480 edits/min. |
| Renderer private bytes | <=435 MB at ten minutes; <=477 MB at sixty minutes and sampled peak. |
| Relay update | CPU p50/p95 <=50/100 ms; wait/slot/backlog <=100 ms; two-worker occupancy <=80%. Shared latency is reported. |
| Relay memory | Worker sampled heap <=384 MiB; 512 MiB hard limit. Relay PID private <=1 GiB. |
| Join; settle/compaction | Join p95 <=2 s; settle/observed compaction <=1 s. |
| State/transfer | State <=20 MiB; initial framed transfer <=3S+64 KiB; steady framed socket bytes <=2 KiB/edit. Payload bytes reported separately. |
| Retained history | Post-compaction referenced bytes excluding the current snapshot/vector; net growth <=2 MiB over the first compaction. Trend is diagnostic. |
| Write volume | Record OS byte counters normalized per 480 edits, separately from retained overhead. No write-volume gate. fsWrite is operations, never bytes. |
| Engine CPU | At most one normalized core during editing. |

Open allowances increase with bytes to pay for full parse/admission; they do not weaken typing or the original control.
Report logical retained overhead, current state, physical SQLite/WAL, sampled peaks, update/snapshot/transfer sizes and native drain/ACK costs separately.
For each shape require 100,000 edits to fit and at least 5 MiB initial headroom below 20 MiB.
State-reader and admission bounds follow that state derivation; only the projector's 16 MiB output ceiling stays fixed.
Choose the largest contiguous otherwise-passing size, then require its full soak. Missing metrics/refusals/crashes/lost edits fail closed.
No passing 2 MiB means no raise. Always measure 8 MiB before choosing between 5 and 10.

For a launch-free plan, add --document-mib 2 --document-mode dry-run; the binary may be absent.
No pilot or full packaged run is part of harness verification.
For the bounded relay smoke, write settings.json with absolute checkout/directory paths and updatesPerSecond: 8, then run:

~~~powershell
node --import ./services/sync-relay/node_modules/tsx/dist/loader.mjs tools/perf-profiling/document-size-runner.mjs smoke <settings.json>
~~~

Smoke uses separate/shared two-session 2 MiB documents and three updates/session.
Without engineBinary it proves storage/worker/client plumbing, not native or GUI paths.

## Run the full profiles

Use Node 24.16 or newer and pnpm 11.20.0. Choose a new `--output` path for each run, including smoke runs. The runner refuses existing directories to preserve previous results and unrelated files.

1. Schedule an otherwise idle machine and exclusive access to the desktop display.
2. Run `node tools/perf-profiling/run-profiles.mjs --output test-results/perf-profiling`.

Do not run full profiles concurrently. CPU profiles need an otherwise idle machine.

Add `--headed` when the run needs an explicitly headed Playwright launch.
Electron launches a real window in either mode.

The runner performs these actions:

1. Prepares and verifies the engine and desktop for this checkout, then stages the engine for E2E.
2. Seeds deterministic workspaces under `<output>/fixtures`.
3. Gives each profiling spec a temporary workspace and a separate Electron profile.
4. Runs the three scenarios serially.
5. Writes an attributable `run.json` before launching the scenarios.
6. Writes each raw artifact and `summary.json` under the output directory.

Scenarios continue after one fails. The command still exits unsuccessfully,
and `summary.json` records the failure beside every completed scenario. This
keeps one broken path from hiding the rest of the launch evidence. Each
scenario also has its own Playwright output directory, so a later pass cannot
erase an earlier failure screenshot or trace.

Preparation installs frozen dependencies and rebuilds the engine or desktop when its inputs or artifacts differ from the receipt.
An engine rebuild acquires a shared build slot and uses the workstation's build budget.
To prepare before the profiling window, run `pnpm qa:prepare` in the same checkout.
The profiling runner still verifies that preparation before it seeds workspaces or collects profiles.

## Run the plumbing smoke

Run this command once after harness changes:

`node tools/perf-profiling/run-profiles.mjs --tiny --output test-results/perf-profiling-tiny`

Tiny mode seeds smaller fixtures, except the 3 MiB note that the read scenario needs above the 2 MiB read limit. It also shortens the timed drag.
Tiny results prove plumbing only. Do not compare them with full profiling results.

## Seed fixtures without profiling

Run this command:

`node tools/perf-profiling/seed-workspaces.mjs --output test-results/perf-fixtures`

Pass `--seed <uint32>` to select another deterministic corpus.
Pass `--tiny` to generate the smoke-scale corpus.

The seeder requires a new output directory. It writes `seed-manifest.json` with actual counts and byte sizes.

Full scale contains these workspaces:

- `large-flat`: 15,000 files, including 9,000 Markdown files and one 5,000-file folder.
- `large-deep`: 8,000 files distributed through eight folder levels.
- `big-docs`: one editable 250 KiB Markdown file plus stress files from 1 MiB
  through 5 MiB.
- `drawings`: Excalidraw scenes with 300 and 1,500 elements.

The profiling scenarios open files from `big-docs` and `drawings` only.

The seeded RNG, file ordering, fixed timestamps, and JSON formatting make fixture bytes stable across runs.

## Read the output

Each scenario JSON keeps raw marks, CDP metrics, long tasks, and CPU profiles when captured.

`summary.json` contains:

- the exact Git commit, dirty state, and SHA-256 hashes of the desktop bundles,
  staged engine, and fixture manifest;
- the top ten functions by sampled self time for each CPU profile;
- long-task support, counts, total duration, and longest task;
- React commit counts when available;
- scenario-specific Excalidraw, editable big-document, and bounded
  oversized-read metrics.

A missing scenario is `null`, never a pass. `complete` is true only when every
scenario produced an artifact.

React commit counts are currently `null`. The app has no production React Profiler or commit mark.


## Time typing in a large note

`apps/desktop/e2e/profiling/large-note-typing-profile.spec.ts` opens three notes in a prepared desktop and types in each:

- `small`: 1.5 KB.
- `plain`: 190 KB of headings and paragraphs.
- `rich`: 153 KB in 400 sections, each with a code block, a callout and a table, and a Mermaid diagram in every fifth.

The spec sends key events at a fixed interval, whether or not the last key has painted.
It times each key from its event timestamp to the second animation frame after the text changed.
The second frame starts after the first one painted, so the time is an upper bound on key-to-paint, within one frame.
A key that waits behind earlier work counts that wait, and `queued` reports it alone.
The spec also records the time to an editable note, the time from the last key to the saved state, CPU by process, and the Chromium accessibility features that are on.

Run `pnpm qa:prepare`. Then run this from `apps/desktop`:

```powershell
$env:DOHC_PROFILE_OUTPUT = '<new directory>'
node scripts/run-playwright.mjs --config e2e/profiling/playwright.config.ts e2e/profiling/large-note-typing-profile.spec.ts --workers=1 --output "$env:DOHC_PROFILE_OUTPUT/playwright"
```

Read `large-note-typing.json` in the output directory. Reports, CPU profiles and traces use
the exact directory you set. If a file already exists, the run fails and leaves that file
and any earlier results in place. Set `DOHC_PROFILE_OUTPUT` to a fresh directory and rerun.
Keep Playwright's `--output` in its own subdirectory because Playwright clears it on startup.
To recover files overwritten by an older run, restore them from a backup or file history.

Without `DOHC_PROFILE_OUTPUT`, reports and CPU profiles are only attached to the test.
The `open` and `timeline` trace modes require an output directory.

| Variable | Default | Effect |
| --- | --- | --- |
| `DOHC_LARGE_NOTE_ORDER` | `small,plain,rich,rich,plain,small` | The notes to open, in order. |
| `DOHC_LARGE_NOTE_SAMPLES` | `60` | Measured keys in each round, after five warm-up keys. |
| `DOHC_LARGE_NOTE_KEY_INTERVAL_MS` | `100` | Time between keys. |
| `DOHC_LARGE_NOTE_QUIET_MS` | `3000` | How long the note must go without a long task before its keys are timed. `0` times the keys a person types as soon as the note opens. |
| `DOHC_LARGE_NOTE_TRACE` | off | `1` keeps a CPU profile of the renderer and of the main process. `timeline` keeps a Chromium trace of the measured keys. `open` keeps a trace of every process from the click that opens a note until its caret is placed. |
| `DOHC_LARGE_NOTE_SPELLCHECK` | on | `0` turns the spellchecker off. |
| `DOHC_LARGE_NOTE_SWITCHES` | none | Extra Chromium switches, separated by spaces. |
| `DOHC_LARGE_NOTE_DISABLE_FEATURES` | none | Chromium features to turn off, separated by commas. |
| `DOHC_LARGE_NOTE_CSS` | none | CSS added to the page, to try a change before building it. |

- If you edit the spec, run `pnpm qa:prepare` again. The desktop's prepared build covers the `e2e` folder.
- The engine is a debug build. Its save times are not product numbers.
- A traced or profiled run is slower. Compare timings only between runs with the same settings.
- An `open` trace of the `rich` note is about 800 MB.

On Windows, a program that reads other apps' windows can walk the note's whole accessibility tree through UI Automation.
The walk holds the main process's UI thread, so keys and saves arrive late, for seconds to minutes in the `rich` note.
The spec logs the accessibility features at each step. A list that grows past `nativeAPIs` shows that a program asked.
To time the editor alone, set `DOHC_LARGE_NOTE_SWITCHES` to `--disable-renderer-accessibility`.
Run both arms and report which one each number came from.

## Measure engine History queries

The ignored Rust test `history_page_benchmark` measures first pages, later pages, and a three-edit object in a 100,000-moment version.
The fixture also contains 1,000 protected rows and 100 version markers.
On engines with a unified History cursor, both arms drain those streams before timing a later text cursor.
They also measure a path prefix that matches just the three edits. Older engines with a separate text page lack that query, so their `sparsePathPrefix` result is `null`. Compare this metric only when both arms report samples.
It reports capture-inclusive reads and the first reopen after removing the candidate's History index migration.
The reopen builds both History indexes.
After the reads, it times 100 saves through `versionedText.write`, following ten warmup saves.
It then imports ten batches of 100 moments through `apply_moment_envelope`, following one warmup batch.
Each imported moment uses its own production sync transaction. Envelope preparation stays outside timing.
`save` reports milliseconds per save. `importPerMoment` reports milliseconds per moment, averaged within each batch.
Both paths append to the same 100,000-moment fixture. Compare their baseline and candidate values to measure the indexes' write cost.

Prepare separate base and candidate checkouts before the admitted measurement window.
Copy `crates/dohc-workspace-engine/tests/history_page_benchmark.rs` from the candidate into the base checkout.
If the base uses a separate benchmark target, replace `use crate::common;` with `mod common;` in that copy.
Use `baseline` for the base and `candidate` for the build that measures the index migration.
The harness reads the cursor format from the first `history.page` reply, so a baseline can use either format.
Keep both checkouts and build outputs within their registered task worktrees.

Read the repository's `rust-gate` skill and build each executable through its build budget with these arguments:

```text
cargo test --locked --release -p dohc-workspace-engine --test integration --no-run -j 8
```

For a base with a separate benchmark target, use `--test history_page_benchmark` instead of `--test integration`.
Use the test executable path printed by Cargo. It is platform-specific and includes a content hash.
Record its SHA256, checkout commit, profile, fixture size, and concurrent host context.
Both arms must use the release profile and the same fixture.

Run both arms from the candidate checkout with the repository runner:

```text
node tools/perf-profiling/history-query-benchmark.mjs --exe <base-release-test-executable> --mode baseline
node tools/perf-profiling/history-query-benchmark.mjs --exe <candidate-release-test-executable> --mode candidate
```

Use absolute executable paths for the base and candidate builds. The runner fixes the fixture size at 100,000 moments.
The runner acquires profiling admission, monitors the owned child, and releases admission after the child exits.
Admission refusal ends the command without launching the executable. Rerun during the scheduled window.
Do not run the test through Cargo while holding profiling admission: its build slot conflicts with profiling admission.
Do not bypass an admission refusal.

The runner prints `HISTORY_BENCH` numbers after successful completion and a final admission check.
After the run, it rejects results from a debug-profile build.
It records the executable SHA256, process ownership, raw log, numbers, and admission observations under `.agent-artifacts/history-page/measurement-*`.
TEMP, TMP, and DOHC_TEST_SCRATCH_ROOT stay inside that run's checkout.
Preserve the printed evidence path with the comparison.
