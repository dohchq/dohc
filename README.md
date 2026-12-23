<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="social-assets/dohc-mark-bone.png">
    <img src="social-assets/dohc-mark-graphite.png" width="40" alt="">
  </picture>
  dohc
</h1>

<p align="center">
  <strong>A local-first canvas for you and your agents.</strong>
</p>

<p align="center">
  <a href="https://dohc.computer">Website</a> ·
  <a href="#run-it-from-source">Run the canvas</a> ·
  <a href="https://github.com/dohchq/dohc/releases/latest">Download</a> ·
  <a href="docs/README.md">Docs</a> ·
  <a href="examples">Examples</a> ·
  <a href="docs/how-to/self-host.md">Self-host</a> ·
  <a href="https://dohc.computer/discord">Discord</a>
</p>

Put a note beside a list, sketch over both, or ask your agent to build an app that uses the list. Edit a record in the app and you'll see the change in the table. Tomorrow you can pick up with a different agent. Your files, data and app source stay with you.

dohc is a free, [open-source](#license) desktop app. Start with a blank canvas and work offline without an account or an agent.

> **Early alpha.** This README shows the desktop on `main`. The [v0.4.0 download](https://github.com/dohchq/dohc/releases/tag/v0.4.0) predates the canvas. [Run from source](#run-it-from-source) to try it. Start with a new folder or a copy of your work and check the [known issues](https://github.com/dohchq/dohc/issues/2558).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="social-assets/readme/canvas-dark.png">
  <img src="social-assets/readme/canvas-light.png" alt="A dohc canvas with the Room on the left and live pickleball scores on the right.">
</picture>

## Try one list on two canvases

You're planning a tournament on a board. On the day, you want a table you can scan between matches. Try using the same list for both.

1. On first launch, choose **Create folder and canvas**. The folder is your private home for all your canvases.
2. Open the Library with **+** at the bottom right. Choose **Board → New board**, name it **Match prep** and add a card called **Set up Court 1**.
3. Choose **New canvas** (**+** beside the tabs). Open **+ → Table** and select the existing **Match prep** list.
4. In the table, select **Set up Court 1**, press **F2**, change the name to **Set up Court 2** and press **Enter**. Switch back to the first tab. The card has the new name.

The two canvases share the list, but each has its own layout and conversation. Open **+ → Room** on the planning canvas and type a draft. Switch to the other canvas and open its Room. Your draft stays with the first canvas.

Choosing **… → Remove from canvas** on the board leaves the list in your Library. To put away the entire canvas, right-click its tab and choose **Settle canvas**. You can reopen it with its layout and Room intact.

## Bring your own agent

[Connect Claude Code, Codex or another agent](docs/how-to/build-with-agents.md) under **Settings → Agents**. You can also use the [CLI or MCP](docs/reference/cli-mcp-sdk.md), or bring a T3 Code thread onto the canvas with **+ → Link thread**.

If dohc can launch your agent, open an unshared Room. Choose **Add to message** (**+** in the message box), then **Ask [agent] in Room**. Try this request.

> Make a check-in app for the tournament. Add a Players list with a name and a checkbox for arrival. Let me check people in by tapping their names. Use two sample players. Put the app and a table of players on this canvas. Keep both local.

Your Room agent can open this new local app without asking for approval because it only uses the list it just created. Connecting it to an existing list needs your approval. Apps can send data over the network, so review the source and check **… → App access** before entering real names.

Tap a name in the app and look for the checkmark in the **Players** table. You can correct an arrival there or ask another agent with access to add a count of players still missing. It can read the list without the original chat.

The [tournament example](examples/tournament/README.md) takes this further. A scorekeeper can undo a point and award it to the right player. Once you [publish the spectator app](docs/how-to/self-host.md#publish-apps), spectators see the corrected score in a browser. Their app can read the scores but can't change them.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="social-assets/readme/app-dark.png">
  <img src="social-assets/readme/app-light.png" alt="The expanded tournament app shows two live scores, two free courts and the next matches.">
</picture>

## Choose what to share

Adding a widget to a canvas doesn't grant access to its source. With a [self-hosted server](docs/how-to/self-host.md), you can make three separate decisions.

- **Sync** your home to work on another device. Synced [Data Collections](docs/how-to/app-backend.md#where-the-records-live) need a connection to their server to save changes.
- **Invite someone by name** to view, comment on or edit a canvas. They get its files, the lists you include and the Room's history. T3 Code threads stay out of the invitation. A canvas link shares files only.
- **[Publish an app](docs/how-to/self-host.md#publish-apps)** so people can use it in a browser without installing dohc. Publishing is off by default on a self-hosted server.

[dohc Drive](https://dohc.computer/#drive), the managed service, is paused.

## Run it from source

The desktop runs on Windows x64, Apple silicon Macs and Linux x64. Check the [platform requirements](docs/reference/desktop-capabilities.md) for running and publishing apps. The [iOS and Android app](apps/mobile) is in development.

Install [Node.js](https://nodejs.org/) 24.16 or newer, pnpm 11.20.0 and the [pinned Rust toolchain](rust-toolchain.toml).

```sh
git clone https://github.com/dohchq/dohc.git
cd dohc
pnpm install
pnpm dev
```

The first launch builds the Rust engine before opening the Electron desktop. Local use needs no server or environment file.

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

Start with [what we're accepting](CONTRIBUTING.md), the [project guidelines](AGENTS.md) and the [setup and verification guide](docs/engineering/verify-agent-work.md). The [product vocabulary](CONTEXT.md) defines the terms used across the desktop, engine and services.

[Report a bug](https://github.com/dohchq/dohc/issues) · [Discuss an idea](https://github.com/dohchq/dohc/discussions) · [Report a vulnerability privately](SECURITY.md)

## License

dohc uses [AGPL-3.0-only](LICENSE) by default, including the desktop app, Rust engine, services, and brand package. You may self-host under its terms. Distribution requires the applicable source and notices; modified versions offered over a network must offer corresponding source to their users.

Shared libraries with their own MIT `LICENSE` files and [generated TypeScript protocol types](crates/dohc-engine-protocol/generated/ts/LICENSE) use MIT. These can be reused in proprietary software with the required notices. Their licenses do not relicense AGPL code they use. Third-party code retains its own licenses.

Your files, documents, data, and independently authored apps keep their own licenses. Using dohc does not itself make your work AGPL. Copying or combining AGPL code may carry obligations under that license.

The code licenses do not grant permission to imply official endorsement of a fork or hosted service.
