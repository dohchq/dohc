<a href="https://dohc.computer">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="social-assets/readme/valley-dark.png">
    <img src="social-assets/readme/valley-light.png" width="100%" alt="dohc. A canvas for you and your agents.">
  </picture>
</a>

<p align="center">
  <a href="https://dohc.computer/#demo"><strong>Try the demo</strong></a> &nbsp;·&nbsp;
  <a href="https://github.com/dohchq/dohc/releases/latest">Download</a> &nbsp;·&nbsp;
  <a href="docs/README.md">Guides</a>
</p>

**dohc** is a free, open-source desktop app. Start with a blank canvas. Put a note beside a list, sketch an idea, or ask your own AI agent to build an app you can use right there.

Your work lives in a folder on your computer. You can work offline, without an account or an agent.

## A weekend in Lisbon

<a href="https://dohc.computer/#demo"><img align="right" width="33%" src="apps/site/public/tram.png" alt="Try the Lisbon trip demo"></a>

You’re planning a trip with friends. Priya just sent her deposit.

Open the [Lisbon trip planner](https://dohc.computer/#demo) and tick **Paid** beside Priya’s name. Now open **Guests**. Her deposit is already checked off.

The planner and the table are two ways to edit the same list.

## Make your own planner

[Run dohc from source](#run-it-from-source) to follow along. The [v0.4.0 download](https://github.com/dohchq/dohc/releases/tag/v0.4.0) predates the canvas.

1. Choose **Create folder and canvas**. The folder is home to all your canvases.
2. Open the Library with **+** at the bottom right. Choose **Note** and jot down a few places to visit.
3. Open **+ → Room**. Each canvas has its own conversation.

[Set up Claude Code or Codex](docs/how-to/build-with-agents.md) in **Settings → Agents**. Back in your private Room, choose **+** in the message box, then **Ask [agent] in Room**. Try asking for something like this.

> Make a Lisbon trip planner with three sample guests. Let me mark deposits as paid. Put the planner beside a table of guests with a Paid checkbox. Keep everything local.

This time, tick **Paid** in the table and check the planner.

Want to see who still owes a deposit? Another agent with access can add that view using the saved code and guest list. It doesn’t need the original chat.

<details>
<summary>What can the app access?</summary>

A Room agent can work across your workspace. It can open a new local app with a list it just created. Connecting the app to an existing list needs your approval. Apps can send data over the network, so review the source and check **… → App access** before entering real names.

You can also [use the CLI or MCP](docs/reference/cli-mcp-sdk.md) or bring a T3 Code thread onto the canvas with **+ → Link thread**. T3 Code runs the thread with its project permissions.

</details>

<details>
<summary>Can I reuse my guest list?</summary>

Yes. Choose **New canvas** with the **+** beside the tabs. Open **+ → Table** and pick your guest list. Change a name, then switch back to the first canvas. Both tables show the edit. Each canvas keeps its own layout and Room.

**… → Remove from canvas** leaves the list in your Library. To put away a whole canvas, right-click its tab and choose **Settle canvas**. You can reopen it later.

</details>

## Apps you can change

<p align="center">
  <a href="examples/lightbox/README.md"><img width="32%" src="apps/site/public/coast.png" alt="Lightbox photo gallery"></a>
  <a href="examples/tournament/README.md"><img width="32%" src="apps/site/public/court.png" alt="Pickleball tournament"></a>
  <a href="examples/accounting/README.md"><img width="32%" src="apps/site/public/books.png" alt="Bookkeeping"></a>
</p>

Each example includes the source code. Edit it yourself or ask your agent.

- Let clients pin feedback to the exact spot they want retouched in a [photo gallery](examples/lightbox/README.md).
- Keep score at a [pickleball tournament](examples/tournament/README.md) while friends follow along in a browser.
- Attach receipts to [your books](examples/accounting/README.md) and share read-only reports with your accountant.

<details>
<summary>See the tournament on the desktop</summary>

The scorekeeper can follow the conversation in the Room while scoring a match.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="social-assets/readme/canvas-dark.png">
  <img src="social-assets/readme/canvas-light.png" alt="A dohc canvas with the Room on the left and live pickleball scores on the right.">
</picture>

Expand the app to see all four courts. If you award a point to the wrong player, choose **Undo** and correct the score.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="social-assets/readme/app-dark.png">
  <img src="social-assets/readme/app-light.png" alt="The expanded tournament app shows two live scores, two free courts and the next matches.">
</picture>

</details>

## Share what you choose

With a [self-hosted server](docs/how-to/self-host.md), you can sync your work across devices. You decide separately who to invite and which apps to publish.

- **Invite someone to a canvas** by name. They get its files, the lists you include and the Room’s history. The invitation leaves out T3 Code threads. A canvas link shares files only.
- **[Publish an app](docs/how-to/self-host.md#publish-apps)** so people can use it in a browser. With the spectator scoreboard, friends can watch a match but can’t change the score.

Publishing is off by default. [Synced Data Collections](docs/how-to/app-backend.md#where-the-records-live) need a server connection to save changes. The managed service, [dohc Drive](https://dohc.computer/#drive), is paused.

## Run it from source

dohc is in **early alpha**. Start with a new folder or a copy of your work. Check the [known issues](https://github.com/dohchq/dohc/issues/2558) and [requirements for Windows, macOS and Linux](docs/reference/desktop-capabilities.md). The [phone app](apps/mobile) is in development.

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

See [what we’re accepting](CONTRIBUTING.md), read the [project guidelines](AGENTS.md) and follow the [setup and verification guide](docs/engineering/verify-agent-work.md).

[Join Discord](https://dohc.computer/discord) · [Report a bug](https://github.com/dohchq/dohc/issues) · [Discuss an idea](https://github.com/dohchq/dohc/discussions) · [Report a vulnerability privately](SECURITY.md)

## License

dohc uses [AGPL-3.0-only](LICENSE) by default, including the desktop app, Rust engine, services, and brand package. You may self-host under its terms. Distribution requires the applicable source and notices; modified versions offered over a network must offer corresponding source to their users.

Shared libraries with their own MIT `LICENSE` files and [generated TypeScript protocol types](crates/dohc-engine-protocol/generated/ts/LICENSE) use MIT. These can be reused in proprietary software with the required notices. Their licenses do not relicense AGPL code they use. Third-party code retains its own licenses.

Your files, documents, data, and independently authored apps keep their own licenses. Using dohc does not itself make your work AGPL. Copying or combining AGPL code may carry obligations under that license.

The code licenses do not grant permission to imply official endorsement of a fork or hosted service.
