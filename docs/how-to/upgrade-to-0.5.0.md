# Moving to dohc desktop 0.5.0

**Before updating**, finish syncing your changes, quit dohc and back up each dohc folder, including its hidden `.dohc` directory. Keep the backups separate. When dohc restarts it can reopen your last folder automatically. Opening a folder upgrades its local store, which desktop 0.4.0 cannot open again.

**If you joined someone else's whole workspace**, agree on timing with the owner and server operator first. Finish sending changes before either desktop or the server updates. Your local copy becomes read-only in 0.5.0. To keep working together, ask the owner to share a canvas with you. This requires a server that supports canvas sharing.

If you use a nightly build, install 0.5.0 manually to switch to the regular release channel. The Windows installer is unsigned. Windows may show an unknown publisher warning.

## Find your work

If you see **No canvases here yet**, your files are still in your folder. Choose **Browse files** to find them or **Earlier chats** to read previous conversations. Choose **New canvas**, then **+** to open the Library and bring existing work onto the canvas.

Try placing the same list on two canvases. Show it as a table on one and a board grouped by status on the other. An edit to a record appears in both places. Each canvas has its own layout and Room. Removing a widget leaves the original in place.

## Sharing and sync

- Before inviting someone to a canvas, check the files, lists and Room history they will be able to see.
- Direct messages between accounts are gone. You can still chat in a workspace.
- You can work locally without an account. Signing in to sync a home uploads that home's work to the server. Sharing is a separate step. dohc Drive is paused. [Self-hosting](self-host.md) is available.

## Apps and agents

- Reconnect external agents set up in 0.4.0. In **Settings → Agents**, copy each agent's new MCP config into your client, then restart its dohc MCP server. Use the CLI that comes with this desktop. Scripts that pass `--agent-id` need the matching `DOHC_AGENT_SECRET` from that config. Keep it private.
- Update scripts and paths from `dohc inbox` to `dohc incoming`, `dohc_inbox_*` to `dohc_incoming_*`, and `Inbox/` to `Incoming/`. Existing items stay in `Inbox/` as ordinary files. The separate `dohc chat inbox` command still works.
- Remove calls to `dohc members`, `dohc member-apps`, `dohc direct`, `dohc dataset setDefaults` and `dohc app readiness`. Check custom MCP `--tool` lists against the [CLI and MCP reference](../reference/cli-mcp-sdk.md). Remove obsolete entries such as `dohc_members`.
- You can finish existing Versions but cannot create new ones. Replace `dohc version create` and `dohc_create_version` with `dohc copy create` and `dohc_create_private_copy`. [Private copies](build-with-agents.md#let-an-agent-work-on-a-copy) include real Data Collection records by default. Use `--empty` in the CLI or `empty: true` in MCP to omit those databases. An agent can still read copied files, including Markdown records. Merging brings back file changes only.
- New apps use [app level 8](../reference/workspace-file-versions.md#app-level). Update computers that need to open them. You can also [run an app from a terminal](../../apps/desktop/src/dev/README.md) with `dohc-dev.tgz` from the release.

## If you run a server

Updating desktop leaves your server alone. **Before upgrading the relay**, [back up the server](self-host.md#upgrade-the-server) and wait for a phone release without Direct messages. The first time the new relay opens its database for writing, it [permanently deletes stored Direct messages and their attachments](self-host.md#stored-direct-messages-are-deleted-on-upgrade).

The upgrade also removes workspace memberships, ends whole-workspace shares and withdraws apps published to that audience, even for people using older clients. Give members time to send outstanding changes first. A 0.4.0 server cannot share canvases until you upgrade it.

Before enabling [large file sync](self-host.md#sync-large-canvas-files), tell everyone using the server. This can upload previously local canvas files and drafts' starting copies, even for files later deleted. Once a large file syncs, older desktops must update to keep syncing that workspace.
