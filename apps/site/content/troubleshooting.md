# Troubleshooting

Start with what you see on screen. If work looks missing, check which folder and canvas are open before creating anything new.

## I can't install or open dohc

- **Windows** — if you see **Windows protected your PC** and you downloaded the installer from [dohc's releases on GitHub](https://github.com/dohchq/dohc/releases), choose **More info**, then **Run anyway**. A work computer may hide that option. Smart App Control can also block the installer.
- **Linux** — use the `.deb` on Ubuntu and Debian or the `.rpm` on Fedora. If the AppImage can't start its security sandbox, install the package for your distribution.
- **Mac** — check that you have an Apple silicon Mac with macOS 13.5 or later.

## I can't see a widget

1. Press **Esc** to leave Focus mode. If a widget fills the window, choose **Back to canvas**.
2. Press **Shift+1** to fit the widgets on screen.
3. If you just removed one, choose **Undo**. Otherwise open **+** and pick the existing file, list or app.

Removing a widget leaves its source in place. For example, choose **+ → Table** and pick **Packing** to bring back your list. **New table** creates a separate list.

For a single record, right-click its row in the table and choose **Add to canvas**. If you already have that card on the canvas, dohc brings it into view.

## My canvas tab is missing

Open **All canvases → Settled**. If there are no tabs left, choose **Settled canvases** on the start screen. Select the canvas to reopen it. Its Room and sharing permissions stay in place.

## My list looks different on another canvas

Each widget has its own layout and filters. Open **… → View as** to check the layout and **… → Search and filter** to check for hidden rows.

If an edit doesn't appear in both places, check that you [added the existing list](/docs/canvas#put-the-same-list-on-two-canvases). Two lists with similar names can hold different records.

## An edit on a private canvas changed the original

**New private canvas** gives you a separate layout and conversation. The files and records are still linked. Use [History](/docs/canvas#undo-a-change-or-restore-a-file) to review the edit.

To try file changes in a separate folder, [use a private copy](/docs/build-with-agents#let-an-agent-work-on-a-copy). A copy can include real records. Only the files you approve can merge back. Edits to the copy's records stay in the copy.

## I need to undo a change

- **A note or file** — open **History → All changes**. Check the file and the change before you choose **Restore earlier state**. Choose **Undo restore** to reverse it.
- **A row in a list** — open **… → More → History** on the list. Expand the edit and use **Undo edit** if available.
- **A list's fields or rules** — [compare revisions before restoring](/docs/app-backend#reverse-a-saved-change). Restoring a file alone doesn't activate old rules.

## An app won't open

Check what the widget says the app can use. An app can send what it reads over the internet. Choose **Allow and open**, or **Open app** if it doesn't use any lists.

If dohc asks you to choose what the app can use, open **App access**, review the list and choose **Approve and open**.

If an agent built the app, send it the exact error. If the error says your computer can't run apps, check the [desktop requirements](/docs/desktop-capabilities). Once you've fixed the problem, choose **Try again**.

## My agent won't connect

- **Claude Code, Codex or OpenCode** — open **Settings → Agents → Add agent**. Check your tool under **Runs with**. If it says **Not found**, install the tool. For **Sign in first**, sign in through the tool itself. For **Update first**, update it. Choose **Check again** and look for **Ready**.
- **T3 Code** — open T3 Code on the same computer and try again. If dohc asks, choose **Allow dohc in T3 Code**.
- **Another app connected through MCP** — keep dohc open in your workspace. Save the MCP settings and restart the other app. If the settings stopped working, open your agent in **Settings → Agents** and choose **Copy MCP config** again.
- **Agent link** — check that the workspace syncs with your server and the other app can reach it. For an agent running on your computer, choose **Another agent** to connect locally instead.

## I can't find a question

On desktop, click the number on **All canvases**. This opens [Needs you](/docs/canvas#needs-you) across your home, including questions without a tab. For a skipped question, choose **Show skipped**.

A linked T3 Code thread appears on the computer where you linked it. Open T3 Code there for approvals and private prompts. If you removed the widget, choose **+ → Link thread** to bring it back.

## My agent can't see the list

Keep dohc open in the folder that contains the list. Ask your agent to name the lists it can see without changing anything.

For a local MCP app, check that you copied the [configuration for this workspace](/docs/build-with-agents#already-running-your-own-agent). If you see `CLI/app version mismatch`, [check which tool needs an update](/docs/cli-mcp-sdk#versions-and-changes).

If an app your agent built can't use a list, check **… → App access** on the app. Approving the agent and approving an app are separate decisions.

## Someone I invited can't see a list or app

A canvas link leaves out the Room and lists. [Invite the person by email](/docs/canvas#invite-someone) and include the list. A single record card stays out of the invitation. Check the whole list before sharing it. Your filters don't limit what others can read.

To include an app separately, open the person's access menu in Share and choose **Apps…**. Check which list actions the person can use. If they only need to fill out a form, [publish the form](/docs/share-an-app) instead.

## I can't edit a synced list offline

If you own the list, check that you're signed in and this computer has a working copy. You can queue row changes offline. The server checks them when you reconnect. Look for any changes that need your attention.

If someone [shared the list with you](/docs/app-backend#read-shared-records-offline), you can read saved pages offline. Reconnect to edit or open a page you haven't saved.

## My published app stopped working

Check that your server is online and [app publishing is enabled](/docs/self-host#publish-apps). Open the app link in a private browser window. If visitors see the old version, check whether you [published the latest changes](/docs/share-an-app#update-the-app).

## I need a server backup

For a lost file, try History first. If you run the server, [choose a recovery operation](/docs/self-host-recovery#choose-the-recovery-operation) before changing anything. A relay snapshot alone doesn't include accounts, configuration or all server data.
