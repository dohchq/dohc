# Build an app with an agent

Give your agent a small job first. Here you'll build a guest list for a trip and check that it saves a change.

## Choose where to talk

- Use **+ → Room** for canvas updates. People you invite to the canvas can read earlier messages. In an unshared Room, choose **Add to message** and pick your agent for that message. For an agent named Nova, choose **Ask Nova in Room**. Mentioning an agent or replying to its message can also start it.
- Use **Ask my agent** on a message for a private question. You can copy the answer or add it to an unsent Room draft.
- Use **+ → New thread** or **Link thread** to work in T3 Code. Choose a project and send a first message, or pick an existing thread. Add more widgets to follow separate tasks. Each shows recent messages, with related threads in **…**. Answer questions in the widget or open T3 Code for approvals and private prompts. The agent runs with its project's permissions. It can work outside the canvas.

Thread widgets stay on this device. Removing one leaves its thread in T3 Code. Sharing a canvas leaves out these widgets. For a separate invitation, open the thread in T3 Code and use [Share with guest](https://github.com/pingdotgg/t3code/blob/a51d631f74308794d281878fb1e8234741c59d5d/docs/user/guest-links.md). Review guest suggestions in T3 Code and choose **Send** or **Dismiss**.

## Connect your agent to a workspace

1. Open a canvas and keep dohc running. On the welcome screen, choose **Create folder and canvas** to start fresh.
2. Open the **dohc** menu at the top left. Choose **Settings → Agents → Add agent** and give your agent a name.
3. Under **Runs with**, choose a tool you have installed, such as Claude Code or Codex. If dohc asks, sign in to that tool first.
4. Select **Next**. For Claude Code, Codex or OpenCode, choose **New thread** or pick an existing thread. Then choose **Add agent**. For T3 Code, choose **Existing thread** and pick a thread, then **Add agent**. For a new T3 Code thread, choose **New thread**, then **Create thread and add agent**.

### Already running your own agent?

Choose **Another agent** instead. Select **Next**, then **Copy MCP config**. Paste it into your agent's MCP settings, then choose **Done** in dohc.

MCP lets your agent use dohc's tools. Keep `--agent-id` and `DOHC_AGENT_SECRET` in the config so History shows who made each change, mentions reach the right agent and owner-only commands, such as sharing, work. If you use a terminal, you can also run [dohc commands](../reference/cli-mcp-sdk.md#cli) from the workspace folder.

## Build a guest list

In an unshared **Room**, add your agent to the message. If you're using your own agent's chat, open it in the folder that holds your canvases.

```text
Build a trip planner in dohc. Make a Guests list with a Name field and a Paid checkbox. Add two sample guests. Let me mark deposits as paid in the app. Put the list and the planner on this canvas. Keep them local and show me what to review.
```

Check the code in the app folder. On the planner widget, choose **… → App access** and check the actions it requests. It needs to read and update guests. An app can send what it reads over the internet. If you're happy with the access, choose **Approve and open**.

## Check that it works

Mark one guest as paid in the planner. Look for a checkmark under **Paid** in that guest's row in **Guests**. If the list isn't on the canvas, choose **+ → Table → Guests**. If the value didn't change, ask your agent which list the planner writes to.

### Hand off one guest

Choose **+ → Room**. Add your agent to a message and ask it to correct a guest's name and leave **Paid** alone. Give it the exact name you see. If two people have the same name, ask it to show you the matching records and wait for you to pick one.

On the **Guests** widget, choose **… → More → History**. Expand the edit to check what changed. Choose **Undo edit** to reverse it if the record hasn't changed since.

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
| Work with records | `dohc_query_collection`, `dohc_create_record`, `dohc_set_record_fields`, `dohc_dataset` |
| Build and check an app | `dohc_create_app`, `dohc_test_app`, `dohc_publish_app` |
| Compare changes | `dohc_create_version`, `dohc_compare_version`, `dohc_merge_version` |

See the [full command reference](../reference/cli-mcp-sdk.md) or [connect your app to a Collection](app-backend.md).
