# Build with an agent

Start with a dinner guest list. Check who paid, then turn the same list into a seating plan you can change while you talk to friends.

## Choose where to talk

- Use **+ → Room** for canvas updates. People you invite to the canvas can read earlier messages. In an unshared Room, choose **Add to message** to ask a local agent once. Mentioning an agent or replying to its message can also start it.
- Use **Ask my agent** on a message for a private question. You can copy the answer or add it to an unsent Room draft.
- Use **+ → New thread** or **Link thread** to work in T3 Code. Choose a project and send a first message, or pick an existing thread. Add more widgets to follow separate tasks. Each shows recent messages, with related threads in **…**. Answer questions in the widget or open T3 Code for approvals and private prompts. When a thread needs you, a Notice on this computer takes you to its widget, even on a settled canvas. The agent runs with its project's permissions. It can work outside the canvas.

Thread widgets stay on this device. Removing one leaves its thread in T3 Code. Sharing a canvas leaves out these widgets. For a separate invitation, open the thread in T3 Code and use [Share with guest](https://github.com/pingdotgg/t3code/blob/a51d631f74308794d281878fb1e8234741c59d5d/docs/user/guest-links.md). Review guest suggestions in T3 Code and choose **Send** or **Dismiss**.

## Connect your agent to a workspace

1. Open a new workspace in dohc and keep the desktop app open.
2. Go to **Settings → Agents → Add agent** and give your agent a name.
3. Under **Runs with**, choose a tool you have installed, such as Claude Code or Codex. If dohc asks, sign in to that tool first.
4. Select **Next**, review the settings, then choose **Add agent**.

### Already running your own agent?

For a local MCP app such as Claude Desktop or Cursor, choose **Another agent** instead. Select **Next**, then **Copy MCP config**. Paste it into your agent's MCP settings and finish adding the agent in dohc.

MCP lets your agent use dohc's tools. Keep `--agent-id` and `DOHC_AGENT_SECRET` in the config so History shows who made each change, mentions reach the right agent and owner-only commands, such as sharing, work. If you use a terminal, you can also run [dohc commands](../reference/cli-mcp-sdk.md#cli) from the workspace folder.

## Build a guest list

In a new local workspace, add a **Room** to your canvas. Use **Add to message** to send this to your agent.

```text
Put a Guests table here with Name, a Paid checkbox and a Seat. Add Ada at A1, Bo at A2, Cy at B1 and Dee at B2. Only Ada and Cy have paid. Keep it local.
```

Tick **Paid** for Bo in the table yourself. Ask your agent “Who hasn't paid?” It should find Dee. You can keep using the table without the agent.

## Give guests a seating plan

Now ask for something that's easier to see on a map. Send this in the same Room.

```text
Build me a seating plan app beside Guests. Show two tables, Alder (A) and Birch (B). Seat 1 at each is by the window. Let me swap two guests and save their seats back to Guests. Make a printable plan for friends with just names and seats. Keep it local. Don't send or publish anything.
```

Review the app's access on its widget. It needs to read Guests and update seats. Check which other fields those actions include. Choose **… → App access** to inspect the source. If the access looks right, choose **Allow and open**.

## Check that it works

Swap Bo and Dee. Look for Bo at B2 and Dee at A2 in **Guests**. Bo should still be marked paid. If the seats didn't change, ask the agent to check which list the app writes to.

Narrow the app's widget and try swapping them back without looking at the table. Widen it to see both tables. Check the printable plan for private details before giving anyone a copy. The plan is still local. [Publishing an app](../../apps/site/content/share-an-app.md) and sharing the canvas are separate choices.

### Hand off one guest

In the Room, type **@** and pick your agent. Name the guest, ask for a spelling fix and say to keep your Paid choice and seat. If two guests share a name, say which one you mean.

Check the result in **History** under **Guests**. Expand the edit to see what changed and choose **Undo edit** to reverse it.

## Bring a list to another canvas

If you keep dated inventory in **Shop**, ask in the **Fair** Room, “Bring today's inventory to the fair.” Look for a table filtered to today's date. Change a count in **Fair** and check the same record in **Shop**. The two canvases can show different views of one list.

For a single item, right-click its row and choose **Add to canvas**, or ask your agent to place that record beside a photo. **Open list** returns to the source. On a phone connected to a compatible server, open the record and choose **Add to canvas** to pick a canvas you own. Placing a record gives nobody else access. A canvas invitation leaves out these widgets. Check separately which lists and files you include.

On desktop, Shift-click the titles of the record and the photo and choose **New private canvas**. Change a field there and check it in **Shop**. The new canvas has its own Room. Private threads, drawings and earlier messages stay behind.

On desktop, select a canvas name to return to your last view. Select its number to go straight to a waiting question. Select the number again to visit the next one. A question mark on a Room or linked thread points to work you can answer there. If the widget is out of view, follow the arrow at the edge of the canvas. On a phone, tap the **Needs you** arrow to scroll to a waiting Room.

Select the number on **All canvases** to review questions across your home, including questions without a tab. If a Room has no widget, its canvas number opens a list of that canvas’s questions.

When a Room question in **Needs you** contains a record link, select it to check the details before answering. On a phone, unfinished answers stay on that device. Reopening a draft never sends it. If someone else answers first, you can still copy your text or discard the draft.

## Review an Office file together

On desktop, put a Word (.docx), Excel (.xlsx) or PowerPoint (.pptx) file from your home on a canvas. You can read document text, switch sheets or page through slide text on the card. Select **Edit a copy** to work offline. Choose **Save a copy** and then **Show on canvas** to compare the result with the original.

The copy appears beside the original in Files, for example `Budget (edited).xlsx`. Existing copies keep their names. The new file has its own History and follows the folder’s existing sharing and sync settings. Removing the card leaves the file in place. Save before leaving the editor. Discarding edits loses changes since you opened it.

An agent with permission to work on those files can use its own Office tools. Ask it to save a new file and name what changed, for example “Keep Budget.xlsx intact. Change the stall fee on Costs to 90 in Budget proposed.xlsx, then tell me which totals changed.” Open both files on the canvas. Check the formulas and totals, then tell the next person or agent which file to use. Edits in an open editor stay private to that session until saved. Two editors cannot merge changes to individual cells, paragraphs or slides.

Editing requires a writable home and a file up to 10 MiB. For older formats, encrypted files or macros, use **Open in default app** where available. Check complex formulas, fonts, charts and slide layouts in the original app before distributing a copy.

## Hand a visual review to another agent

Put the previous and proposed pictures side by side. Give each a distinct filename. On a page beside them, name the editable source and the build you reviewed. If a preview matters, include the address you want to pass on. A running preview can change at the same address. Use the Sketch to point to a detail you want to keep.

Ask your own agent to read the canvas with `dohc canvas show --json` or `dohc_read_canvas`. Match each widget by its ID and work reference. A visible picture or Markdown page in the open version can have a home-relative `filePath`. Read the current page with `dohc_read_document` and the Sketch with `dohc_read_drawing`. Check the build and pictures again before editing. The widget revision tracks the placement. It cannot tell you which build you saw.

Canvas reads leave out browser addresses. In a private Room, your agent can match a web widget's ID to an open page's `placementId` with `dohc_browser_status`. Give a Room agent the exact file paths it needs separately. If a source has moved or the version differs, confirm which one to use before making that change.

## Answer on your phone and pick up with another agent

Use a private Room in a workspace you own that syncs with dohc Drive or a compatible self-hosted server. Try this with two seating plans for the same dinner.

1. Ask your desktop agent in the Room, “Save two seating plans as `A.md` and `B.md`. Seat Ada by the window in A and by the door in B. Attach both files to one poll asking which plan to use. Label each choice with its filename. Leave Guests alone.”
2. On your phone, open **Needs you**. Tap each filename to read the plan. Once the question and files have synced, you can do this with your computer off.
3. Choose **B.md**, tap **Add a note**, and write “Keep Ada by the window as in A.” Tap **Send answer**. Wait for the answer to sync.
4. Ask another personal agent connected to the server, “Find my answer in the dinner Room. Read both plans and tell me what you'd change. Leave Guests alone.” **View** access to this workspace is enough. The agent should report both your choice of B and the exception for Ada.

The files show their current contents. If a plan has changed or is missing, check it again before using the answer. Your answer doesn't start the second agent or give it permission to edit.

### Change part of your answer

Reply directly to your earlier answer in the Room. For example, “Use A after all. Keep Ada by the window.” If two questions used the same choices, name the plan you mean. Ask the agent to check the revised draft. Save new versions under distinct names so you can still inspect the files you chose from.

The original vote stays in the conversation. A desktop agent you ask in that reply can follow the answer back to its question. In `dohc chat show`, `answer in` points to the original answer. The count beside it covers the direct replies shown. Check the surrounding discussion too. A follow-up may point to the first message in the thread. A reply can also be a question or a comment.

## Let an agent work on a copy

For a change that touches many files, give your agent a private copy. It's a folder of its own with your workspace's files and records. Your workspace stays as it is until you approve a merge. Several agents can work at the same time, each in its own copy.

1. In the workspace's folder, run `dohc copy create faster-checkout`. It prints the new folder, where the records are and what it left out.
2. Start your agent in that folder. It can use its own tools there, and run an app on the copy's records with [`dohc-dev`](../../apps/desktop/src/dev/README.md).
3. Run `dohc copy review` in the copy's folder to list the changed files. Compare the two folders to see each change.
4. Run `dohc copy merge`, or let your agent run it. dohc brings in what changed in your workspace since, then asks you in its window. Choose **Review** to see each change, and uncheck a file to leave it in the copy. No command can approve for you.
5. Run `dohc copy finish faster-checkout` in the workspace's folder to move the copy to the trash.

You can also ask an agent in a dohc chat to try something in a private copy. It makes the copy, works there and asks you to review the merge. It ends without waiting for you, and can look up your answer the next time you ask it something. It can work in every private copy of that workspace. Agents in a Room or an automation can't use private copies. Neither can any agent dohc starts if the path to your home folder has characters other than letters, digits, spaces and `. _ - @ +`.

If your workspace and the copy changed the same lines, dohc lists the file and waits for you to choose with `dohc copy resolve`. Secrets, files over 10 MB and files dohc doesn't track never merge. `dohc copy review` lists the ones a merge leaves behind. To undo a merged file, restore it from History.

Each Data Collection's records come as a SQLite database in the copy's `.dohc/local/records` folder. They are your real records, and an agent in that folder can read them. To leave them out, run `dohc copy create faster-checkout --empty`. A merge never brings records back. `dohc copy update` replaces the copy's records with your workspace's current ones. If a Collection's records can't come, or it's gone from your workspace, the copy keeps the ones it had until you finish the copy.

dohc lists a Collection whose records it can't copy and says why. For a Collection on a server, the copy gets what this computer last received, without changes that are still waiting to be sent. Files attached to records, canvas layouts, automations and secrets such as `.env` stay in your workspace.

To read an edit in context, choose **Peel** in the merge review and open a text file. Drag across the page or hold **Space** on the page handle to peek at the other version. **Keep current** and **Keep proposed** change the selection for that file and any linked files shown with it. Check your choices before selecting **Merge**. Flipping a page never writes to your workspace.

For code in git, use a git worktree.

## Ask about work on a shared canvas

Suppose the printer says there are 18 shirts left and the draft order is for 20. You can check the order yourself or ask your own agent.

1. In a canvas someone shared with you at Edit, open **History**. Choose **Ask my agent** for the visible changes or the agent button beside one saved change. On a canvas you own, you can also choose **Ask my agent** on a Room message or reply.
2. Review the quote and the pages and lists your agent can read. Choose a local Claude Code or Codex agent. Ask “How many shirts can we order without a backorder?” and select **Ask** with your agent’s name.
3. To change the order, start another question and choose **Allow edits for this question**. Ask for the correction, then check the saved quantity in the list. Your agent can only use edits available to you on the listed work. Others with access can see saved edits.
4. Copy the answer to share a conclusion. If you own the Room, you can also choose **Add to Room draft**, edit the draft and send it yourself.

If Claude Code needs custom provider settings that private questions can’t use, dohc explains why before you send so you can choose another agent.

Each question starts fresh. Your agent and its provider receive the question, the quote and the results of any tools it uses. The exchange stays out of the Room. Mentioning another person's agent in a shared Room won't start it.

## Install the public dohc Agent Skill

This optional [guide for agents](../../skills/dohc/SKILL.md) explains how to work with apps, Collections, and automations.

Copy the whole `skills/dohc` folder into your tool's skills directory, such as `~/.claude/skills/dohc` or `~/.codex/skills/dohc`. For an agent that reads web pages, give it [the documentation index](https://dohc.computer/llms.txt).

## Start with the core building tools

| What you want to do | MCP tools |
| --- | --- |
| Find and edit a page | `dohc_search_workspace`, `dohc_read_document`, `dohc_edit_document` |
| Follow a record or app link from chat | `dohc_links_work` |
| Work with records | `dohc_call`, `dohc_query_collection`, `dohc_create_record`, `dohc_set_record_fields`, `dohc_dataset` |
| Arrange a canvas you own | `dohc_read_canvas`, `dohc_link`, `dohc_place_widget`, `dohc_update_widget` |
| Build and run an app in the sandbox | `dohc_create_app`, then `dohc_publish_app` with `verifyFrontend` |
| Try a change in a private copy | `dohc_create_private_copy`, `dohc_review_private_copy`, `dohc_merge_private_copy` |

See the [full command reference](../reference/cli-mcp-sdk.md) or [connect your app to a Collection](app-backend.md).
