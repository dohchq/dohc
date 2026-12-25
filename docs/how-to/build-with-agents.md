# Build an app with an agent

Give your agent a small job first. Here you'll build a guest list for a trip and check that it saves a change.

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

Choose **Another agent** instead. Select **Next**, then **Copy MCP config**. Paste it into your agent's MCP settings and finish adding the agent in dohc.

MCP lets your agent use dohc's tools. Keep `--agent-id` and `DOHC_AGENT_SECRET` in the config so History shows who made each change, mentions reach the right agent and owner-only commands, such as sharing, work. If you use a terminal, you can also run [dohc commands](../reference/cli-mcp-sdk.md#cli) from the workspace folder.

## Build a guest list

Send this to your agent in the new workspace.

```text
Build a trip planner in dohc. Make a Guests Collection with a name and a Paid checkbox. Add two sample guests. Let me mark deposits as paid in the app. Keep it local and show me what to review.
```

Find the app's widget on your canvas and check what it asks to do. It needs to read and update guests. To read the source first, choose **… → App access** on the widget. If everything looks right, choose **Allow and open**.

## Check that it works

Mark one guest as paid. Find the **Guests** list and look for the same checkmark. If the list isn't on your canvas, add it from **+ → Table**. If the value didn't change, ask the agent to check which Collection the app writes to.

### Hand off one guest

Choose **+ → Room**, type **@** and pick your agent. Name the guest, ask for a spelling fix and say to keep your Paid choice. If two guests share a name, say which one you mean.

Check the result in **History** under **Guests**. Expand the edit to see what changed and choose **Undo edit** to reverse it.

Try adding an arrival date next. Review the changes before you approve them.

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
| Build and check an app | `dohc_create_app`, `dohc_test_app`, `dohc_publish_app` |
| Try a change in a private copy | `dohc_create_private_copy`, `dohc_review_private_copy`, `dohc_merge_private_copy` |

See the [full command reference](../reference/cli-mcp-sdk.md) or [connect your app to a Collection](app-backend.md).
