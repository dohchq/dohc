<a href="https://dohc.computer">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="social-assets/readme/valley-dark.png">
    <img src="social-assets/readme/valley-light.png" width="100%" alt="dohc. A home for your agentic work.">
  </picture>
</a>

<p align="center">
  <a href="https://dohc.computer"><strong>Website</strong></a> ·
  <a href="docs/README.md">Docs</a> ·
  <a href="https://dohc.computer/examples">Examples</a> ·
  <a href="https://dohc.computer/discord">Discord</a>
</p>

**dohc** is an open-source, local-first workspace and app runtime for people and AI agents. Bring Markdown notes, files, lists and web apps together on a canvas. Build apps that work directly with your data, on your own or with an agent.

Your files and app source live in a folder on your computer. You can work offline without an account, a server or an agent.

> [!NOTE]
> dohc is in **early alpha**. Start with a new folder or a copy of your work. The canvas requires desktop 0.5.0 or later, or a [build from source](#build-from-source). Before updating, [back up your dohc folders and check what changes](docs/how-to/upgrade-to-0.5.0.md).

## Features

- **Canvases** — Reuse files, lists and apps across canvases. Each canvas has its own layout, drawings and chat.
- **Lists** — Switch between table, board and calendar views of the same records.
- **History** — See who changed a file, compare versions and restore earlier work.
- **App runtime** — Run [editable web apps](docs/how-to/app-backend.md) locally. Control which records each app can read and which actions it can perform.
- **Built-in app kit** — Build with React, UI components, charts and data queries without installing packages.
- **Agents** — [Connect Claude Code, Codex or another MCP-compatible agent](docs/how-to/build-with-agents.md) to work with the same files, records and apps you use.
- **Collaboration** — [Self-host sync and sharing](docs/how-to/self-host.md) to edit together, share a canvas or [publish an app](docs/how-to/self-host.md#publish-apps).

<details>
<summary>Desktop screenshot</summary>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="social-assets/readme/desktop-dark.png">
  <img src="social-assets/readme/desktop-light.png" width="100%" alt="A Lisbon trip on a dohc canvas, with a trip planner app, its guest list, the trip plan and a Room conversation in front of a pixel art valley.">
</picture>

</details>

## Installation

[Download the latest release](https://github.com/dohchq/dohc/releases/latest) for Windows x64, macOS on Apple silicon or Linux x64. See [platform requirements](docs/reference/desktop-capabilities.md) and [known issues](https://github.com/dohchq/dohc/issues/2558). The [iOS and Android app](apps/mobile) is in development.

### Build from source

Install [Node.js](https://nodejs.org/) 24.16 or newer, [pnpm](https://pnpm.io/installation) 11.20.0 and the [pinned Rust toolchain](rust-toolchain.toml).

```sh
git clone https://github.com/dohchq/dohc.git
cd dohc
pnpm install
pnpm dev
```

`pnpm dev` builds the Rust engine and starts the Electron desktop. Local development needs no server or environment file.

## Development

dohc includes a Rust engine, an app runtime and a desktop client. Build apps with the built-in app kit, automate your workspace through the CLI or connect agents through MCP.

[App kit](docs/reference/app-kit.md) · [CLI & MCP](docs/reference/cli-mcp-sdk.md) · [Building apps](docs/how-to/app-backend.md)

| Directory | Contents |
| --- | --- |
| [apps/desktop](apps/desktop) | Electron desktop app |
| [apps/mobile](apps/mobile) | React Native and Expo phone app |
| [apps/site](apps/site) | Website and interactive demo |
| [crates](crates) | Rust workspace engine |
| [packages](packages) | Shared libraries, UI components, CLI and MCP server |
| [services](services) | Authentication, sync relay and browser sharing |

<details>
<summary>Develop the optional collaboration services</summary>

For a fresh development database, start Postgres with Docker and apply the migrations.

```sh
pnpm dev:postgres
pnpm migrate
```

Set `NODE_ENV=development` and the same `BETTER_AUTH_SECRET` of at least 32 characters in two terminals. Start the authentication service in one and the sync relay in the other.

```sh
pnpm dev:workspace-api
```

```sh
pnpm --filter @dohc/sync-relay dev
```

For browser shares, [configure share-web](services/share-web/README.md), then build and run it in a third terminal.

```sh
pnpm --filter @dohc/share-web build
pnpm --filter @dohc/share-web dev
```

For a production deployment, follow the [self-hosting guide](docs/how-to/self-host.md).

</details>

## Contributing

We welcome documentation corrections, small bug fixes and small reliability or performance improvements backed by measurements. Read the [contributing guide](CONTRIBUTING.md) and [verification instructions](docs/engineering/verify-agent-work.md) before opening a pull request.

[Report a bug](https://github.com/dohchq/dohc/issues) · [Discuss an idea](https://github.com/dohchq/dohc/discussions) · [Report a vulnerability privately](SECURITY.md)

## License

dohc uses [AGPL-3.0-only](LICENSE) by default, including the desktop app, Rust engine, services, and brand package. You may self-host under its terms. Distribution requires the applicable source and notices; modified versions offered over a network must offer corresponding source to their users.

The [example apps](examples/LICENSE), the starter files dohc writes for a new app, the [app kit](packages/app-kit/LICENSE) that gets built into apps, other shared libraries with their own MIT `LICENSE` files, and [generated TypeScript protocol types](crates/dohc-engine-protocol/generated/ts/LICENSE) use MIT. These can be reused in proprietary software with the required notices. Their licenses do not relicense AGPL code they use. Third-party code retains its own licenses.

Your files, documents, data, and independently authored apps keep their own licenses. Using dohc does not itself make your work AGPL. Copying or combining AGPL code may carry obligations under that license.

The code licenses do not grant permission to imply official endorsement of a fork or hosted service.
