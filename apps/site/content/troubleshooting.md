# Troubleshooting

Start with what you see on screen. If work looks missing, check which folder and canvas are open before creating anything new.

## I can't see a widget

1. Press **Esc** to leave Focus mode. If a widget fills the window, choose **Back to canvas**.
2. Press **Shift+1** to fit the widgets on screen.
3. If you just removed one, choose **Undo**. Otherwise open **+** and pick the existing file, list or app.

Removing a widget leaves its source in place. For example, choose **+ → Table** and pick **Packing** to bring back your list. **New table** creates a separate list.

## My canvas tab is missing

Open **All canvases → Settled**. If there are no tabs left, choose **Settled canvases** on the start screen. Select the canvas to reopen it. Its Room and sharing permissions stay in place.

## My list looks different on another canvas

Each widget has its own layout and filters. Open **… → View as** to check the layout and **… → Search and filter** to check for hidden rows.

If an edit doesn't appear in both places, check that you [added the existing list](/docs/canvas#put-the-same-list-on-two-canvases). Two lists with similar names can hold different records.

## I need to undo a change

- **A note or file** — open **History → All changes**. Check the file and the change before you choose **Restore earlier state**. Choose **Undo restore** to reverse it.
- **A row in a list** — open **… → More → History** on the list. Expand the edit and use **Undo edit** if available.
- **A list's fields or rules** — [compare revisions before restoring](/docs/app-backend#reverse-a-saved-change). Restoring a file alone doesn't activate old rules.

## My agent can't see the list

Keep dohc open in the folder that contains the list. Ask your agent to name the lists it can see without changing anything.

For a local MCP app, check that you copied the [configuration for this workspace](/docs/build-with-agents#already-running-your-own-agent). If you see `CLI/app version mismatch`, [check which tool needs an update](/docs/cli-mcp-sdk#versions-and-changes).

If an app your agent built can't use a list, check **… → App access** on the app. Approving the agent and approving an app are separate decisions.

## Someone I invited can't see a list or app

A canvas link leaves out the Room and lists. [Invite the person by email](/docs/canvas#invite-someone) and include the list. Use **Manage apps…** to include an app separately. Check which actions the person can use.

## My published app stopped working

Check that your server is online and [app publishing is enabled](/docs/self-host#publish-apps). Open the app link in a private browser window. If visitors see the old version, check whether you [published the latest changes](/docs/share-an-app#update-the-app).

## I need a server backup

For a lost file, try History first. If you run the server, [choose a recovery operation](/docs/self-host-recovery#choose-the-recovery-operation) before changing anything. A relay snapshot alone doesn't include accounts, configuration or all server data.
