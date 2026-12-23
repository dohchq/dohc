# What an app can access

Adding an app to your canvas gives it no access to your lists. On the app's widget, open **… → App access** to review the code version and the actions you're approving. A trip planner might read bookings and edit guests without ever seeing your expenses.

> An app can send data it reads over the internet. Check what it requests and what its code does before you approve it.

**Review a trip planner.** A guest list and a deposit tracker can use the same records. If the planner asks to delete guests or open an unrelated list, leave it unapproved until you understand why. [See how approval works](/docs/app-backend#approve-and-open-the-local-app).

For implementation details, see [App compiler containment](../../../../docs/engineering/app-compiler.md), [Security boundaries](../../../../docs/engineering/security-boundaries.md) and the [app backend runtime README](../../../../packages/app-backend-runtime/README.md).

## Five isolation layers at a glance

| Layer | Mechanism | What it blocks | Known boundary limit |
| --- | --- | --- | --- |
| Build (`apps/desktop`, `crates/dohc-compiler-owner`) | Closed esbuild bundle against SHA-256-pinned React 19 and `@dohc/app-kit`; Seatbelt on macOS, Landlock + seccomp on Linux, Job Object on Windows | Arbitrary `package.json` scripts, `node_modules`, build hooks, app-provided plugins, computed imports, compiler network/file egress on macOS and Linux | Windows Job Object enforces memory and process ceilings (owner enforces 60 s wall-clock deadline) with no OS file or network isolation; macOS and Linux memory/process caps sample every 10 ms |
| Browser frontend (`services/share-web`) | Sandboxed `srcdoc` iframe with opaque origin, strict CSP, and typed `MessageChannel` broker (`dohc/app`) | Same-origin access to viewer cookies or credentials, top-level navigation, nested frames, form posts, workers, camera/mic/location | Frontends can still make ordinary browser network requests with data they already received; withdrawal stops future dohc reads and writes, not an open tab's external traffic |
| Collection operations (`packages/app-backend-runtime`) | Fresh `quickjs-emscripten-core@0.32.0` (`@jitl/quickjs-wasmfile-release-sync`) Wasm instance per call (24 MiB default memory) inside a child process + SQLite authorizer + host-committed journal | Access to filesystem, network, host environment, undeclared SQL tables, transaction control, schema edits, and unsafe SQL functions | No OS filesystem sandbox around the child process itself; confinement rests on Wasm and explicit host callbacks |
| Capabilities and workspace files (`packages/security-contract`, `crates/dohc-engine-files`) | Immutable Owner-approved publications, Member apps limited to what both author and viewer can access, protected `.env` path floor | Undeclared Collection reads/writes, `.env` leakage to shares, apps, or dohc agent tools | Collection-create form responses are ordinary shared Markdown files; private responses require a dataset with explicitly authorized reads |
| Secrets and outside HTTPS (`packages/service-http`) | Write-only secrets outside the workspace folder + Owner-approved `external` operations in `app.publish.json` + `safeOutboundHttps` | Raw secrets entering bundles, app frames, renderer, CLI, MCP, or echoed responses; SSRF to private/loopback/non-global IPs | Hosted relays still need host or network egress isolation, because IP classification cannot tell whether a public-looking IP routes internally |

## 1. Closed app build and OS containment

For local launch or publishing, the desktop captures only the files the app declares. It sends their bytes to one compiler worker per build. The worker parses the files with acorn and parse5 and bundles them with esbuild. It refuses `package.json`, `tsconfig`, `node_modules` and computed imports. esbuild writes nothing to disk. No app code, build hooks or app-provided plugins run.

Each import must resolve to a captured app file or a pre-bundled module in the [built-in app kit](/docs/app-kit) (`react`, `react/jsx-runtime`, `react-dom`, `react-dom/client`, `dohc/app`, `dohc/ui`, `dohc/charts`, `dohc/icons`, `dohc/money` and `dohc/csv`). You can't remap the reserved prefixes `react`, `react-dom`, `scheduler` or `dohc` through `packageMap`.

Staging embeds each built-in file's SHA-256 hash in both the compiler adapter and the worker. Before compiling, both verify every loaded built-in against those hashes. Both include the combined digest in the compiler identity.

Hostile or malformed source can still make parsing expensive. Without limits, a single 60 MB file reached 7.2 GB on an Apple M2. A memory-safety bug in V8 or esbuild could execute code inside the compiler worker. Limits on the compiler owner process vary by platform.

| Bound | Windows x64 (`windowsCompilerOwner.cs`) | macOS Apple silicon, 13.5+ (`crates/dohc-compiler-owner`) | Linux x64, kernel 5.13+ (`crates/dohc-compiler-owner`) |
| --- | --- | --- | --- |
| Wall-clock time | 60 s owner wall-clock deadline | 60 s owner deadline (per-process `RLIMIT_CPU` backstop of 61 CPU s multiplied by available parallelism) | 60 s owner deadline (per-process `RLIMIT_CPU` backstop of 61 CPU s multiplied by available parallelism) |
| Memory | 1 GiB committed memory ceiling on the Job Object (hard failure past limit) | 1 GiB summed physical footprint across tracked tree, sampled every 10 ms | 1 GiB summed anonymous + shared resident memory across tracked tree, sampled every 10 ms (mapped pages only) |
| Processes | 8 active processes ceiling on the Job Object (hard spawn failure past limit) | 8 live processes sampled every 10 ms (plus 1,024 live-process and zombie guard) | 8 live processes sampled every 10 ms (plus 1,024 thread and zombie guard) |
| Teardown | Kill-on-close Job Object handle | Stdin EOF kills tracked tree; supervisor falls back to process group kill | Child subreaper adopts orphans and kills tree; worker dies when owner dies |
| Files and network | No OS file or network isolation; supervisor scrubs environment | Deny-by-default Seatbelt profile: no network, no Mach services, read-only compiler/OS libs, non-executable build folder | Landlock (ABI 1+ required; stronger rights on newer kernels) + seccomp denying `socket`, signals, `io_uring`, `clone3`, x32, mount listing, inotify, tracing, and syscalls newer than Linux 6.17 |

macOS and Linux sample memory and process counts every 10 ms. These limits are detection thresholds. Usage can exceed them between samples, as measurements on an Apple M2 show.

- A real compile exceeded 1 GiB by 24 to 43 MB.
- A separate allocator touching 14.4 GB/s exceeded 1 GiB by 33 to 67 MB.
- A spawn loop reached 9 to 12 processes against a limit of 8.

Both Seatbelt and Landlock leave path metadata readable so Node can start. A compromised worker could check whether a path exists without listing directories or reading file contents.

Each OS sandbox also carries platform-specific escapes that require a V8 or esbuild memory-safety exploit first:

- On macOS, a compromised worker can move a child out of its process group with `setsid` or `setpgid` and exit before the next 10 ms sample; Seatbelt still confines that child, but the owner's memory, process-count, and lifetime bounds no longer reach it (disk use in the build directory is unbounded either way). Seatbelt also does not mediate `kern.procargs2`, so a compromised worker can read other user processes' arguments and environment.
- On Linux, Landlock blocks `/proc` reads, though it cannot prevent executable mappings inside the build directory. Because the 1 GiB memory bound counts mapped pages only, data written to an unmapped memory file or to a build directory on a `tmpfs` `/tmp` (as on Fedora and Arch) is RAM the bound does not see.

See [Desktop capabilities and requirements](/docs/desktop-capabilities) for supported architectures and platform requirements.

## 2. Opaque-origin iframes and the `MessageChannel` broker

Each launch of a published app gets its own origin. The app runs in a sandboxed `srcdoc` iframe without same-origin access to viewer cookies or credentials. It can't navigate the top-level window. Server CSP headers block nested frames, form posts and web workers inside the app. The permissions policy denies camera, microphone and location access.

The frontend can reach workspace data only through the `MessageChannel` client in `dohc/app`. It forwards operation names and typed inputs to the broker. On every call, the broker enforces the publication's approved operations and the caller's current grant.

Local static previews run in the desktop's Electron session. The main process adds a per-launch secret header only to top-level window `dohc-file://` requests. It refuses any request without that header. Preview frames and workers never receive it.

## 3. Per-call QuickJS Wasm and host-committed SQLite

Transactional Collections store app records in SQLite and support custom JavaScript operations (see [Build an app connected to a Collection](/docs/app-backend)). The desktop main process and sync relay never run that JavaScript directly. Each operation runs synchronously in an isolated child process, in a fresh `quickjs-emscripten-core@0.32.0` (`@jitl/quickjs-wasmfile-release-sync`) Wasm instance with its own fixed memory (24 MiB by default, 16 MiB minimum).

The guest has no filesystem, network, module loader or host environment. It sees only frozen input, frozen verified `caller` metadata, trusted `nowMs`/`requestId`/`secret`, `db.query`, `db.execute`, `files.attach`, `localDate`, `sha256` and `refuse`, plus read-only `search.fts` in persistent workers.

The host builds the FTS5 index that `search.fts` reads. The persistent worker stores it in a separate `search.sqlite` outside the Collection's database, checkpoints and journal. It opens the index without extensions and with `trusted_schema=OFF`. It updates the index from committed changesets and rebuilds it if the revision doesn't match. The guest supplies only words. The host quotes them so guest SQL never reaches a virtual table.

SQLite's authorizer permits only the Collection's declared tables and the `json_each` and `json_tree` table-valued functions. It refuses transaction control, schema edits, attached databases and file or extension functions. SQLite memory limits depend on how the host runtime links SQLite.

- Desktop Electron utility processes and shared-SQLite Node builds (`SQLITE_DEFAULT_MEMSTATUS=1`) enforce `PRAGMA hard_heap_limit=67108864` (64 MiB) directly inside SQLite's allocator, returning `SQLITE_NOMEM` as a clean `resource_limit` refusal without killing the worker.
- Standalone Node.js builds (`services/sync-relay`, compiled with `SQLITE_DEFAULT_MEMSTATUS=0`) ignore `PRAGMA hard_heap_limit`. During budgeted steps, persistent workers run a 50 ms budget watch thread with a 256 MiB peak-RSS kill threshold that terminates and recycles over-budget workers with `worker_budget`; a worker can briefly exceed 256 MiB before the check fires.

The worker never has authority to commit a write. The host handles each write in this order.

1. It calls `prepare` inside an open transaction.
2. It rechecks the caller's authority.
3. It durably appends the changeset, attachments and retry receipt to its journal.
4. Only then does it call `finalize`.

Recovery and replication replay committed SQLite changesets without running the author's JavaScript again.

## 4. Official publications, Member apps, and protected `.env` files

An app manifest (`app.publish.json`) only requests capabilities. Official Workspace Publications and share-link apps need immutable Owner approval before they run for viewers. Changing source files, dependencies or declared capabilities changes the candidate digest and requires a new Owner review.

A Member or Admin can share a Personal app without waiting for Owner approval or changing the synced workspace tree. The shared copy is called a Member app. "Members can share apps" is on by default. When an Owner or Admin turns it off, Members can't share new apps, but existing ones keep working until someone withdraws them.

- **No viewer approval:** Teammates can open a Member app without approving it first. Check who made it and what it does before you use it.
- **Collection access:** The app must declare each operation it uses, and the author's and viewer's current Collection grants must both allow it. If either person's folder level on that Collection is below Edit, only read-only operations run. This applies even when the viewer is the workspace Owner or an Admin.
- **Private rows:** When the viewer isn't the author, the app can't use any operation with a `rowFilter`.
- **No outside calls:** Member apps cannot declare workspace secrets or outside HTTPS operations.

dohc protects `.env`, `.env.*`, `*.env` and everything under `.env/` across the workspace. The exceptions are the templates `.env.example`, `.env.template` and `.env.sample`. The Rust engine encrypts its stored records for protected files under `.dohc/engine/secret.key`. It excludes protected files from shares, app publications, search results and dohc agent tools.

Working `.env` files and retained copies in `.dohc/local` stay in plaintext on the owner's computer. On Windows, `.dohc/local` and staged or newly written protected files get user-private DACLs. Existing working `.env` files keep their existing DACLs.

## 5. Write-only workspace secrets and declared outside HTTPS

Only Desktop Settings lets you add, replace or delete workspace secrets. Saved values never return to the renderer. dohc stores secrets for apps and automations outside the workspace folder. Copying that folder, running file-based agents inside it or calling dohc CLI and MCP APIs never exposes those credentials.

- **Local-only workspaces** seal secrets in the desktop profile (`0700`/`0600`) with AES-256-GCM under a random data key wrapped by Electron `safeStorage` (requiring a real OS keyring on Linux; `basic_text` is refused).
- **Synced workspaces** seal secrets on `sync-relay` with AES-256-GCM using HKDF-SHA256 keys and AAD bound to workspace, owner, secret name, usage, allowed hosts, generation, and key ID.

Each `http-header` secret is pinned to 1 to 10 exact lowercase public hostnames. An app sends a host-executed request carrying a workspace secret only through a named operation in `app.publish.json`'s `external` map approved by the workspace Owner in Desktop (refused via CLI, MCP, Personal apps, and Member apps). Typed app inputs fill only whole path segments (rejecting `/`, `.`, and `..`), query values, header values, or body values, never hosts or header names.

Each call starts with `safeOutboundHttps` resolving and validating the destination.

- Only HTTPS on port 443 is allowed. URL credentials, IP literals and hosts ending in `.local`, `.internal`, `.localhost` or `.home.arpa` are forbidden.
- DNS A/AAAA resolution is cancellable and times out after 2 s. It rejects private, loopback, link-local, carrier-grade NAT, multicast and non-global IPs.

Just before sending, the app `external` executor checks caller authorization, the secret's `http-header` usage, the allowed host and, on the relay, the pinned approval binding. It attaches the secret and sends the request through `safeOutboundHttps`. TLS verification is pinned to the resolved IP and canonical hostname. Redirects are disabled.

By itself, `safeOutboundHttps` defaults to a 10 s request timeout, capped at 30 s. The app `external` executor gives the HTTPS request 10 s, separate from DNS and pre-send checks. It accepts up to 192 KiB of uncompressed UTF-8 JSON and refuses any response that echoes the secret in raw, JSON-escaped, URL-encoded or decoded form.

## What this design does not promise

- **Browser network egress:** Publication approval pins reviewed code and workspace capabilities, not frontend behavior. Ordinary browser requests remain available to the frontend, so a published app can still send data it already received to another server.
- **Windows compiler file and network isolation:** Windows Job Objects cap committed memory and active processes, the owner enforces a 60 s wall-clock deadline, and the supervisor scrubs environment variables, but Windows does not currently enforce Seatbelt/Landlock-equivalent filesystem or network denial on the compiler worker.
- **Compromised compiler escapes on macOS and Linux:** Requiring a V8 or esbuild memory-safety exploit first, a macOS worker can detach a child via `setsid` or `setpgid` before the next 10 ms sample (leaving only Seatbelt on that child, with no memory, process, or lifetime bound; disk use in the build directory is unbounded either way) or read other processes' arguments via `kern.procargs2`, and a Linux worker can allocate unmapped memory-file or `tmpfs` `/tmp` bytes outside the mapped-page RSS bound.
- **Same-OS-user local compromise:** Local keychain vaults keep workspace secrets out of workspace folders and dohc APIs, not away from arbitrary malicious code already executing as the same OS user.
- **Server operator trust for synced secrets:** Because `sync-relay` holds its sealing key in its environment, the server operator can unseal synced workspace secrets at runtime. Self-hosting keeps that key under your own control.
- **Hosted relay internal routing:** `safeOutboundHttps` blocks non-global IP ranges, but a self-hosted or cloud relay still needs host or network egress rules if internal services sit behind public-looking IP addresses.

Browse the [runnable workspace examples](/examples) or read [Build an app connected to a Collection](/docs/app-backend).
