# Pick up a demo plan with another agent

You have five minutes to show one desktop change. One agent checks two sources, you correct a title, and a second agent checks the last source. You choose what to show.

The [brief](brief.md) links to three public dohc changes and their tests. The [list definition](list.json) works for other projects too. Each item has a source, evidence, a date and space for an open question. Checks are snapshots. Nothing polls GitHub.

## Start in a local home

Open an empty folder in dohc, choose **New canvas** and name it **Demo**. Keep dohc open. Give an [agent connected over MCP](../../docs/how-to/build-with-agents.md#already-running-your-own-agent) the two files above and this request.

> On Demo, make a page from brief.md and a Handoff list from list.json. Place both on the canvas. Add one item per change with its pull request URL. Read the linked tests for search and field removal. Record what each test checks and today's date. Mark search Checked. Mark field removal Needs decision and ask which change to show. Leave the quote To check.
>
> In the Demo Room, attach the brief and link the Handoff list. Name the item left to check and include its pull request number. Say what you verified, what's next and who decides. Keep this local. Don't send invitations or publish anything.

Choose **Fit to canvas** if a widget is offscreen. In the list, rename “Review a field removal” to “Review the field removal warning”. In the **…** menu beside the Handoff title, choose **Board** to group by Status. Switch back to **Table** to see the evidence side by side.

## Continue in a fresh session

Give another connected agent access to the same home and this request alone.

> Read the Demo canvas and its Room. Follow the list link, check the outstanding source and update that record with your evidence, date and status. Preserve my edits. Reply in the Room with the list link, the item name and the question I still need to answer.

Click **Handoff** in the reply and find “Keep a draft while quoting a page” under **Checked**. The browser test checks that the quote stays in the composer, unsent. Check that your corrected title remains and the decision is still open. You can also do this yourself by editing the row and replying in the Room.

Create a second canvas, then right-click the Demo tab and choose **Settle canvas**. After restarting dohc, open **Workspace menu → Settled canvases → Demo**. Look for the same brief, list and conversation.

## How to build it with dohc tools

1. Find Demo with `dohc_list_canvases`. Use its folder for `dohc_read_canvas` and create `<folder>/Brief.md` with `dohc_create_document`. Use `dohc_edit_document` for later changes.
2. Pass the JSON object in `list.json` as `request.definition` to `dohc_dataset` with `request.action` set to `create`. dohc generates the list in `Handoff/` in the home, so another canvas can use it. On a repeat, check for the existing page, list and rows first. If the names belong to unrelated work, stop and pick unused names.
3. [Describe the list and invoke its operations](../../skills/dohc/references/collections-and-datasets.md#data-collections-datasetjson) at `Handoff/dataset.json`. Match fields by name and key the values for `addItem` by the returned field IDs. For a correction, read with `listItems`, pass the row ID and current version to `editItem` as `id` and `expectedVersion`, then read it back. If the version changed, check the competing edit before retrying.
4. Use `dohc_link` on the page and the list folder. Pass each reference to `dohc_place_widget`. Put the returned list link in the message. The desktop Room can open the list as a widget. A link to a single record can't open there.
5. A renamed canvas can keep its original Group name. Use `dohc_read_file` on `<folder>/canvas.dohc.json` and match `roomId` to `channelWireId` in `dohc_list_groups` (or `id` if the Group lacks a wire ID). Leave the layout file untouched. Only post to a unique match.
6. Pass the Group ID and `attachments: ["<folder>/Brief.md"]` to `dohc_start_group_chat` with your message. A second agent can use `dohc_read_chat`, read the attached page with `dohc_read_document` and resolve the list with `dohc_links_work`. Filter by the Source URL, check that exactly one row matches and use its ID for the edit. Reply with `dohc_reply_to_chat`.

Placing a widget or sending a link grants no access. If you later share a canvas, check its folder and Room history first. Include the list explicitly. For a collaborator who should update existing rows, choose Edit and allow **Read items** and **Update an item**. Adding and deleting items stay with the owner.

For a one-off check, a folder with the brief and a table is enough. The canvas keeps the conversation beside the work and lets someone follow a link back to the same editable list after a correction.
