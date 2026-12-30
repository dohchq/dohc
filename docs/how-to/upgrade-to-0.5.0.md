# Moving to dohc desktop 0.5.0

**Before opening an existing folder**, quit dohc and back up the whole folder, including the hidden `.dohc` directory. Opening it upgrades its local store. Desktop 0.4.0 cannot open the upgraded store. Keep the backup separate if you need to use the old version again.

If you use a nightly build, install 0.5.0 manually to switch to the regular release channel. The Windows installer is unsigned. Windows may show an unknown publisher warning.

## Find your work

If you see **No canvases here yet**, your files are still in your folder. Choose **Browse files** to find them or **Earlier chats** to read previous conversations. Choose **New canvas**, then **+** to open the Library and bring existing work onto the canvas.

Try placing the same list on two canvases. Show it as a table on one and a board grouped by status on the other. An edit to a record appears in both places. Each canvas has its own layout and Room. Removing a widget leaves the original in place.

## Sharing and sync

- If you joined someone else's whole workspace, finish sending changes before updating. Your local copy becomes read-only. Ask the owner to share a canvas with you to keep working together. Owners should review what the canvas includes before inviting anyone.
- Direct messages between accounts are gone. You can still chat in a workspace.
- You can work locally without an account. Signing in to sync a home uploads that home's work to the server. Sharing is a separate step. dohc Drive is paused. [Self-hosting](self-host.md) is available.

## Apps and agents

- Restart your agent's dohc MCP server and use the CLI that comes with this desktop. In scripts, change `dohc inbox` to `dohc incoming` and `dohc_inbox_*` to `dohc_incoming_*`. Remove workspace membership and member app commands. See the [CLI and MCP reference](../reference/cli-mcp-sdk.md).
- For new work, use `dohc copy create` or `dohc_create_private_copy` instead of creating a Version. [Private copies](build-with-agents.md) include real records by default. Use `--empty` to leave records out. Merging brings back file changes only. You can still finish existing Versions.
- New apps use [app level 8](../reference/workspace-file-versions.md#app-level). Update computers that need to open them. You can also [run an app from a terminal](../../apps/desktop/src/dev/README.md) with `dohc-dev.tgz` from the release.

## If you run a server

Updating desktop leaves your server alone. **Before upgrading the relay**, [back up the server](self-host.md#upgrade-the-server) and wait for a phone release without Direct messages. The first time the new relay opens its database for writing, it [permanently deletes stored Direct messages and their attachments](self-host.md#stored-direct-messages-are-deleted-on-upgrade).

Before enabling [large file sync](self-host.md#sync-large-canvas-files), tell everyone using the server. This can upload previously local canvas files and drafts' starting copies, even for files later deleted. Once a large file syncs, older desktops must update to keep syncing that workspace.
