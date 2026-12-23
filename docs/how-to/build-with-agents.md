# Build an app with an agent

Build a trip planner that marks deposits as paid in a guest list. You'll check the result in dohc, then try undoing an edit in History.

Already connected? [Skip to the prompt](#build-a-guest-list).

## Connect your agent to a workspace

Your workspace is the folder that holds your canvases. Use a fresh, unsynced folder and sample names for this exercise. Your agent and its provider may receive data you give it.

1. Open a canvas and keep dohc running. To start fresh, choose **Create folder and canvas** on the welcome screen.
2. Open the **dohc** menu at the top left. Choose **Settings → Agents → Add agent** and name your agent.
3. Under **Runs with**, follow the steps for your tool.

### Claude Code, Codex or OpenCode

Choose the installed tool and sign in if prompted. Select **Next**. Choose **New thread** or pick an existing thread, then choose **Add agent**.

### T3 Code

Choose **T3 Code**, then **Next**. Choose **Existing thread**, pick a thread and choose **Add agent**. To start a new one, choose **New thread**, then **Create thread and add agent**.

### Already running your own agent?

For Claude Desktop, Antigravity, Cursor or another local app, use MCP. It lets your agent call dohc's tools.

1. Choose **Another agent** under **Runs with** and select **Next**.
2. Choose **Copy MCP config**. Paste it into your agent's MCP settings and choose **Done** in dohc.

> **Keep the config private.** It contains the agent's ID (`--agent-id`) and a secret (`DOHC_AGENT_SECRET`). Keep both in the config. Don't paste it into a chat.

dohc uses the ID and secret to attribute changes in History and route mentions. Owner-only commands such as sharing also need these settings. You can run [dohc commands](../reference/cli-mcp-sdk.md#cli) in a terminal from the workspace folder.

## Build a guest list

Open your agent's own chat in the workspace folder. If you use an unshared **Room**, choose **Add to message** and pick your agent.

```text
Build a trip planner on this canvas. Keep it local.

Create a Guests list with a Name field and a Paid checkbox.
Add Maya and Leo as sample guests. Mark only Maya as paid.
Build a planner that shows how many guests have paid.
Let me check off a deposit in the planner and update the same list.

Put the planner beside Guests. Show me what to review before opening it.
```

> **Before you approve the app:** an app can send data it reads over the internet. Check the code in its folder and review the actions under **… → App access**. The planner needs to read and update guests.

If you agree, choose **Approve and open**.

## Check that it works

1. Look for **Maya** and **Leo** in **Guests**. Only Maya should have **Paid** checked.
2. Mark Leo's deposit as paid in the **planner**. The count should go from one to two.
3. Check Leo's row in **Guests**. His **Paid** box should now be checked too.

If the list is missing, choose **+ → Table → Guests**. If the box stays empty, ask your agent to check that the planner updates the same list you placed on the canvas.

### Correct a guest's name

On an unshared canvas, choose **+ → Room**. Add your agent to a message. Give it the exact name you see and ask it to correct the name without changing **Paid**. If two guests share a name, ask it to show both records and wait for you to choose.

On **Guests**, choose **… → More → History**. Expand the edit to check what changed. If the record hasn't changed since, choose **Undo edit** to reverse it.

## Choose where to talk

- **+ → Room** opens the group chat for a canvas. Everyone you invite can read earlier messages. In an unshared Room, choose **Add to message** and pick an agent for that message. For an agent named Nova, choose **Ask Nova in Room**. Mentioning an agent or replying to its message can also start it.
- **Ask my agent** lets you ask privately about a message. Copy the answer or add it to an unsent Room draft.
- **+ → New thread** starts a T3 Code conversation on the canvas. Choose a project and send your first message. To open an existing thread, choose **Link thread** and pick one. The agent uses the project's permissions and can work outside the canvas.

Each T3 Code thread opens in a panel called a widget. Add more widgets to follow separate tasks. Read recent messages and answer questions in the widget. Find related threads in **…**. Open T3 Code for approvals and private prompts.

Thread widgets stay on this device, even when you share the canvas. Removing a widget leaves the thread in T3 Code. To invite someone separately, open the thread in T3 Code and use [Share with guest](https://github.com/pingdotgg/t3code/blob/a51d631f74308794d281878fb1e8234741c59d5d/docs/user/guest-links.md). Review guest suggestions there and choose **Send** or **Dismiss**.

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
