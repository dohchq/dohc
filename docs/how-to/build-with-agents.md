# Build an app with an agent

Ask your agent to build a trip planner. Then check that marking a deposit as paid updates the guest list.

## Choose where to talk

- **+ → Room** opens the group chat for a canvas. Everyone you invite can read earlier messages. In an unshared Room, choose **Add to message** and pick an agent for that message. For an agent named Nova, choose **Ask Nova in Room**. Mentioning an agent or replying to its message can also start it.
- **Ask my agent** lets you ask privately about a message. Copy the answer or add it to an unsent Room draft.
- **+ → New thread** starts a T3 Code conversation on the canvas. Choose a project and send your first message. To open an existing thread, choose **Link thread** and pick one. The agent uses the project's permissions and can work outside the canvas.

Each T3 Code thread opens in a panel called a widget. Add more widgets to follow separate tasks. Read recent messages and answer questions in the widget. Find related threads in **…**. Open T3 Code for approvals and private prompts.

Thread widgets stay on this device, even when you share the canvas. Removing a widget leaves the thread in T3 Code. To invite someone separately, open the thread in T3 Code and use [Share with guest](https://github.com/pingdotgg/t3code/blob/a51d631f74308794d281878fb1e8234741c59d5d/docs/user/guest-links.md). Review guest suggestions there and choose **Send** or **Dismiss**.

## Connect your agent to a workspace

Your workspace is the folder that holds your canvases.

1. Open a canvas and keep dohc running. To start fresh, choose **Create folder and canvas** on the welcome screen.
2. Open the **dohc** menu at the top left. Choose **Settings → Agents → Add agent** and name your agent.
3. Under **Runs with**, choose an installed tool such as Claude Code or Codex. Sign in to the tool if prompted.
4. Select **Next**.

For Claude Code, Codex or OpenCode, choose **New thread** or pick an existing thread. Choose **Add agent**.

For T3 Code, choose **Existing thread**, pick a thread and choose **Add agent**. To start a new one, choose **New thread**, then **Create thread and add agent**.

### Already running your own agent?

For Claude Desktop, Antigravity, Cursor or another local MCP app, choose **Another agent** under **Runs with**. Select **Next**, then **Copy MCP config**. Paste it into your agent's MCP settings and choose **Done** in dohc.

MCP lets your agent use dohc's tools. Keep `--agent-id` and `DOHC_AGENT_SECRET` in the config. This lets dohc show who made each change in History and send mentions to the right agent. Owner-only commands such as sharing need these settings too.

You can also run [dohc commands](../reference/cli-mcp-sdk.md#cli) in a terminal from the workspace folder.

## Build a guest list

In an unshared **Room**, add your agent to this message. If you use your agent's own chat, open it in the workspace folder.

```text
Build a trip planner in dohc. Make a Guests list with a Name field and a Paid checkbox. Add two sample guests. Let me mark deposits as paid in the app. Put the list and the planner on this canvas. Keep them local and show me what to review.
```

An app can send data it reads over the internet. Check the code in the app folder. On the planner, choose **… → App access** and review the actions. The planner needs to read and update guests. If you agree, choose **Approve and open**.

## Check that it works

Mark one guest as paid in the planner. In **Guests**, look for a checkmark under **Paid** beside that name. If the list is missing, choose **+ → Table → Guests**. If the box stays empty, ask your agent which list the planner updates.

### Correct a guest's name

Choose **+ → Room**. Add your agent to a message. Give it the exact name you see and ask it to correct the name without changing **Paid**. If two guests share a name, ask it to show both records and wait for you to choose.

On **Guests**, choose **… → More → History**. Expand the edit to check what changed. If the record hasn't changed since, choose **Undo edit** to reverse it.

## Ask about work on a shared canvas

A printer has 18 shirts left. Your draft order is for 20. You can check it yourself or ask your agent.

1. On a shared canvas where you have Edit access, open **History**. Choose **Ask my agent** for all visible changes or use the agent button beside one saved change. On your own canvas, you can also choose **Ask my agent** on a Room message or reply.
2. Check the quote and which pages and lists your agent can read. Choose a local Claude Code or Codex agent. Ask “How many shirts can we order without a backorder?” and select **Ask** with your agent's name.
3. To change the order, start another question and choose **Allow edits for this question**. Ask for the correction and check the saved quantity in the list. Your agent can edit only the listed work, within your permissions. Others with access can see saved edits.
4. Copy the answer to share it. If you own the Room, you can choose **Add to Room draft**, edit the draft and send it yourself.

If private questions can't use your Claude Code provider settings, dohc explains why before you send. You can choose another agent.

Each question starts fresh. Your agent and its provider receive the question, the quote and any tool results. The exchange stays out of the Room. Mentioning someone else's agent in a shared Room won't start it.

## Install the public dohc Agent Skill

This optional [guide for agents](../../skills/dohc/SKILL.md) covers apps, Collections (lists of records) and automations.

Copy the whole `skills/dohc` folder into your tool's skills directory, such as `~/.claude/skills/dohc` or `~/.codex/skills/dohc`. If your agent reads web pages, give it [the documentation index](https://dohc.computer/llms.txt).

## Common MCP tools

| What you want to do | MCP tools |
| --- | --- |
| Find and edit a page | `dohc_search_workspace`, `dohc_read_document`, `dohc_edit_document` |
| Follow a record or app link from chat | `dohc_links_work` |
| Work with records | `dohc_query_collection`, `dohc_create_record`, `dohc_set_record_fields`, `dohc_dataset` |
| Build and check an app | `dohc_create_app`, `dohc_test_app`, `dohc_publish_app` |
| Compare changes | `dohc_create_version`, `dohc_compare_version`, `dohc_merge_version` |

See the [full command reference](../reference/cli-mcp-sdk.md) or [connect your app to a Collection](app-backend.md).
