<a href="https://dohc.computer">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="social-assets/dohc-readme-banner-dark.png">
    <img src="social-assets/dohc-social-banner.png" alt="dohc. Build and share small apps with your agents.">
  </picture>
</a>

<p align="center">
  <a href="https://dohc.computer/#downloads"><img alt="Download for macOS, Windows, and Linux" src="https://img.shields.io/badge/download-macOS%20%7C%20Windows%20%7C%20Linux-2d342e?style=flat-square"></a>
  <a href="#where-it-is-today"><img alt="Early alpha" src="https://img.shields.io/badge/status-early%20alpha-2d342e?style=flat-square"></a>
  <a href="LICENSE"><img alt="License AGPL-3.0" src="https://img.shields.io/badge/license-AGPL--3.0-2d342e?style=flat-square"></a>
</p>

<p align="center">
  <a href="https://dohc.computer">Website</a> |
  <a href="https://dohc.computer/#downloads">Download</a> |
  <a href="https://dohc.computer/docs">Docs</a> |
  <a href="https://dohc.computer/examples">Examples</a> |
  <a href="https://dohc.computer/docs/self-host">Self-host</a> |
  <a href="https://dohc.computer/discord">Discord</a> |
  <a href="https://github.com/dohchq/dohc/discussions">Discussions</a> |
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

dohc is a free, open-source desktop app and local-first runtime for small web apps. Open a folder as a workspace to build, run, and share apps with your own agents. Your app's source lives alongside your files, pages, Collections, and chats.

You can hand a job to an agent, edit the result yourself, and hand it back. Ask an agent to turn your tournament checklist into a Data Collection of tasks with due dates. Then [move a deadline on the calendar](docs/how-to/app-backend.md#manage-the-same-records). Another agent with access can read the updated dates to check for conflicts without the original chat.

[Download the latest release](https://dohc.computer/#downloads) or [run it from source](#run-it-from-source).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="social-assets/readme/app-dark.png">
  <img src="social-assets/readme/app-light.png" alt="dohc with a tournament app open. The sidebar lists the app's Collections and the workspace's pages.">
</picture>

## Why this exists

An agent can build you a scoreboard. You still need somewhere to keep the scores, a way to decide who can change them, and a link for everyone watching. dohc provides storage, sign-in, permissions, sync, and history for the apps you build.

In the [tournament example](examples/tournament/README.md), the organizer and spectator apps use the same Data Collection. A scorekeeper who taps the wrong player can undo the last point and award it to the right player. Spectators see the corrected score in a browser. Their app can read scores but cannot change them.

Each app gets its own permissions, so you can reuse records without copying them. In the [team roadmap example](examples/team-roadmap/README.md), engineers enter estimates in one app. The leadership app shows progress by milestone without exposing individual task notes.

## Agents and workspace apps

Agents are optional. dohc does not supply one. [Connect your own agent](docs/how-to/build-with-agents.md) through MCP or use the `dohc` CLI while the desktop app is open. People with permission to edit the source can change it with their own tools.

Try the [handoff board](examples/handoff-board/README.md) to check evidence with one agent and pick up the next item with another.

You can [run an app locally](docs/how-to/app-backend.md#approve-and-open-the-local-app) without an account or server. You choose which workspace data and actions the app can use. An app's frontend can still send data over the network. Check where it sends data before you approve it.

Publish an app to a share link so people can use it in a browser without installing dohc. Publishing requires [dohc Drive](#where-it-is-today) (invite-only) or a [self-hosted server with publishing enabled](docs/how-to/self-host.md#publish-apps). The default self-hosted bundle has publishing turned off.

Running a local Collection-backed app or publishing from the desktop requires Windows x64, an Apple silicon Mac with macOS 13.5 or later, or Linux x64 with Linux 5.13 or later and Landlock enabled. See the [desktop requirements](docs/reference/desktop-capabilities.md).

## Where it is today

dohc is an early alpha. Download the latest release from Releases. When an update is available, select Update at the top right of dohc to download it, then select Restart to update. On Windows and macOS, a downloaded update also installs when you quit dohc. On Linux, approve the installation when the system asks. Expect missing pieces, rough edges, and breaking changes. Read the known issues pinned at the top of the issue list before you start. Saving a note can rewrite Markdown that dohc doesn't keep yet, so try dohc on a copy of a notes folder.

The desktop app currently includes:

- Workspace apps whose source lives in the workspace, with Collection data, forms, and share links.
- Collections with table, board, and calendar views.
- A rich Markdown editor with wikilinks, backlinks, and a graph view.
- Drawings and diagrams that sit in the same folder as your docs.
- Workspace chat that people and outside agents can use.
- Version history with diffs and restore.
- Search across workspace files and chats.
- A `dohc` CLI and an MCP server, so any agent can work in a workspace.
- Local workspaces that open ordinary folders on your computer.
- Local web project previews.
- Optional self-hosted sync, sharing, presence, and live co-editing.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="social-assets/readme/graph-dark.png">
  <img src="social-assets/readme/graph-light.png" alt="The graph view of a sample workspace: linked notes, Collection records, chat threads, and an app with its data.">
</picture>

Local work needs no account or server. Sync and sharing use a server you operate or dohc Drive. [Synced Data Collections](docs/how-to/app-backend.md#where-the-records-live) need a connection to that server to save changes.

**dohc Drive is in invite-only alpha.** It is the managed service, with a planned free tier, and it hosts the apps you publish. dohc handles hosting, setup, and maintenance. [Request an invite](https://dohc.computer/#drive). If you have one, connect the desktop app to `https://drive.dohc.computer`. Self-hosting provides the same collaboration capabilities; you operate the services and choose who can reach them.

Follow the [self-hosting guide](docs/how-to/self-host.md) to set up a server and connect the desktop app.

## Run it from source

You need Node.js 24.16 or newer, pnpm 11.20.0, and the Rust toolchain pinned in [`rust-toolchain.toml`](rust-toolchain.toml).

```bash
pnpm install
pnpm dev
```

The development command builds the Rust workspace engine before Electron starts. The desktop app runs without an account, server, or environment file.

Run the marketing site separately:

```bash
pnpm dev:site
```

## Develop the collaboration services

Multi-device sync, sharing, presence, and live co-editing use optional services:

- `services/workspace-api` provides authentication.
- `services/sync-relay` carries engine operations, files, shares, and presence.
- `services/share-web` serves browser share links.

Postgres stores authentication data. The relay stores its own data in SQLite. Start Postgres and apply the migrations:

```bash
pnpm dev:postgres
pnpm migrate
```

In both service terminals, set `NODE_ENV=development` and the same `BETTER_AUTH_SECRET`, at least 32 characters. Then start each service:

```bash
pnpm dev:workspace-api
pnpm --filter @dohc/sync-relay dev
```

In a third terminal, [configure share-web](services/share-web/README.md), build its viewer assets, and start it:

```bash
pnpm --filter @dohc/share-web build
pnpm --filter @dohc/share-web dev
```

These commands run development services. Use the [self-hosting guide](docs/how-to/self-host.md) for a production deployment.

## Repository map

```text
apps/desktop          Electron desktop app
apps/mobile           phone app in React Native with Expo, on demo data until its server work lands
apps/site             marketing site and interactive product demo
crates                Rust workspace engine and supporting crates
docs                  user guides and reference; engineering guidance in docs/engineering
fixtures              workspace fixtures the engine crates read
packages              shared TypeScript contracts, clients, tools, and UI code
services              optional authentication, sync, and share viewer services
tools/rust-engine-program   the Rust gate and its fixture goldens
tools/perf-profiling  renderer and engine profiling harnesses
```

## Checks

Run the smallest check that covers your change. Common checks are:

```bash
pnpm typecheck
pnpm test:desktop
pnpm test
```

Run Rust checks through [`rust-gate`](.agents/skills/rust-gate/SKILL.md), never a bare `cargo` command. Contributors and agents should read [`AGENTS.md`](AGENTS.md) before changing the codebase, and [`CONTEXT.md`](CONTEXT.md) for the vocabulary.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for accepted changes, checks, and the contributor agreement. Report vulnerabilities through [SECURITY.md](SECURITY.md).

## Stack

Electron, React, Vite, Tailwind CSS, Tiptap, Yjs, Rust, SQLite, Better Auth, Postgres, Vitest, and Playwright.

## License

dohc uses [AGPL-3.0-only](LICENSE) by default, including the desktop app, Rust engine, services, and brand package. You may self-host under its terms. Distribution requires the applicable source and notices; modified versions offered over a network must offer corresponding source to their users.

Shared libraries with their own MIT `LICENSE` files and [generated TypeScript protocol types](crates/dohc-engine-protocol/generated/ts/LICENSE) use MIT. These can be reused in proprietary software with the required notices. Their licenses do not relicense AGPL code they use. Third-party code retains its own licenses.

Your files, documents, data, and independently authored apps keep their own licenses. Using dohc does not itself make your work AGPL. Copying or combining AGPL code may carry obligations under that license.

The code licenses do not grant permission to imply official endorsement of a fork or hosted service.
