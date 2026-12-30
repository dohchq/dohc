---
name: dohc
description: Work in a local-first dohc workspace through MCP or the CLI. Use for dohc pages, Collections, drawings, chat, automations, apps and private copies.
---

# Working in dohc

When using desktop MCP or the CLI, keep the desktop app open for writes, Collections, apps, chat and private copies.

Desktop MCP supplies `workspaceId` for `dohc_call`, `dohc_dataset`, `dohc_collection_access` and `dohc_publish_app`. For CLI requests use the ID from `dohc://workspace/info`, `dohc_list_workspaces` or `.dohc/manifest.json`. Never guess `local`.

## Start with the work

Carry authorized work through on sensible defaults. Leave the result where the person can use or edit it without the chat. Before changing live work, reread it, preserve intervening edits and check the saved result. Show both versions if they conflict. Report what is saved, what you verified and what still needs a decision.

- For “Who hasn't paid?” read the guest records and answer. Leave the data and canvas alone. For an edit, change the original record.
- For “Put the navigation decision beside this screenshot” read the owner's canvas and find space beside the screenshot. Look up the one decision in its Data Collection. Keep the other decisions off the canvas and out of the reply.
- For “Bring today's inventory to the fair” put a filtered view of the existing inventory on the Fair canvas. Use the actual date and say which day it shows. Keep the source list usable in the shop. A Room run can arrange only its own canvas.
- Build or change an app when asked, or when a custom interaction helps. A seating plan can let the host swap seats and produce a guest copy with just names and places. Use the same records, keep the source editable and make the main action work in a narrow widget and on its own. Use more space to show context.
- Prepare a local result for the intended audience. Placement grants no access. Sharing a canvas, publishing an app and sending the result each need separate permission.

## Work with existing files

- Search across pages, records and chat with `dohc_search_workspace`.
- For `@[work:REF]`, pass just `REF` to desktop `dohc_links_work` in `references` or run `dohc links work --json -- REF`. In a home this resolves only apps, Data Collections and their records. On a received canvas it resolves only available file widgets and granted list widgets.
- In a home, even an existing Markdown page returns `open: null`. Never guess its path or create links to find a match. For an authorized widget on the owner's canvas, match its reference in `dohc_read_canvas` (`dohc canvas show --json`). An owner's agent may get `filePath` for a page or picture relative to the home. A Room run needs the exact path supplied separately. Without an authorized path, ask for the source in the original thread before making changes that depend on it.
- Use `dohc_create_document`, `dohc_read_document` and `dohc_edit_document` for live Markdown (`dohc document create|read|edit`). In your own workspace, use `dohc_write_file` for ordinary files so History credits you.
- For `.excalidraw` use drawing tools (`dohc drawing create|read|edit`). Read before edits. Pass each element’s `version` as `expectedVersion`, reread on conflict and reuse `requestId` on retries. For a run dohc started, History’s Undo run skips newly agent-created and open drawings.
- On a canvas you own, read it with `dohc_read_canvas`. Use `dohc_link` for a Markdown page or an app or list folder, then `dohc_place_widget` with its reference. Keep `bounds` clear of other widgets and `occupied`. A list's `view` can be a table, board or calendar. Use readable field IDs for filters, board grouping and calendar dates.
- To place a live record, pass its folder, table and exact row ID to `dohc_link`, for example `{"path":"Decisions","tableId":"<table-id>","recordId":0}`. In the CLI use `dohc chat link --path Decisions --table <table-id> --record 0`. Keep text IDs as JSON strings, including `"1"`. Place the returned `reference` with `bounds` and omit `view`. Removing the widget keeps the original.
- To edit a Data Collection record, resolve the widget's reference and [read the record by primary key](references/collections-and-datasets.md). Stop if the ID or its type differs or the record is gone. Send only the requested fields with the row's current `version` as `expectedVersion`. Reread on conflict and check the saved result. The widget's `revision` is for placement changes.
- Repeating placement with different filters leaves the existing widget unchanged. Use `dohc_update_widget` with the complete new `view`. For updates and `dohc_remove_widget`, pass the widget ID and `revision` and reread on conflict (CLI `dohc canvas show|place|update|remove`). On a canvas someone shared with you with Edit, `dohc_update_widget` moves and resizes with `bounds` only, for everyone who sees that canvas.
- To give a canvas its own background, write `canvas.background.svg` (or `.png`, `.webp`, `.jpg`) in the canvas folder. For a moving one, write `canvas.background.html` as one self-contained page up to 2 MB with no network, sound or input, and keep a picture beside it for people who prefer less motion. Keep it quiet behind widgets, in light and dark. Edit the same file to change it and delete it to remove it. It shows to everyone on the canvas. If someone chose another **Canvas style**, they pick **Custom** there to see it.
- Never read or copy secret files such as `.env*` into workspace apps or databases.

In a received canvas, use the desktop’s MCP file tools while you have access. At Edit, change existing Markdown pages with `dohc_edit_document`. For one existing ordinary text file, pass the `sha256` from `dohc_read_file` as `expectedSha256` to `dohc_write_file`. A `recipientCopy` result means you saved a local draft. Tell the recipient to use **Send changes** to request the owner’s review. Leave the layout, app source and list setup files alone. Use granted list operations for a Data Collection’s records. A Document Collection’s records are Markdown pages directly in its folder. `dohc_edit_document` changes their text. Ask the recipient to change field values and add or delete records in dohc.

## Choose storage

Read [Collections and datasets](references/collections-and-datasets.md) before writing schemas, operations or migrations.

- For Markdown records with typed fields use a Document Collection (`collection.yaml`). Query before creating. Update existing records with `dohc_set_record_fields` or `dohc document set-fields`.
- For relations, rules, forms and dynamic apps use Data Collections (`dataset.json`, SQLite and approved operations). Apps use those records through bindings. Read and change their records with `dohc_call` or `dohc dataset call`, by operation and field names. It needs no `describe` first.
- For one-off CSV/JSON analysis use `dohc_import_data` and read-only `dohc_query_database` on standalone SQLite.

With `dohc_dataset` or `dohc dataset <verb> '<JSON>'`, use `descriptorPath` for `prepare`, `datasetPath` for Collection actions and neither for workspace or approval actions. Paths end in `dataset.json`. Approve with `preparationId` and `revisionSha256` from `revision.revisionSha256`. For `approveMigration` include `approvalDigest`. Check migration previews’ `boundApps` for incompatible apps and forms or ones needing refresh.

Read [automations](references/automations.md) before editing `automations.yaml` or connecting webhooks. Verify changes with `dohc_list_automations`. For incoming webhooks check the host, use a synced workspace you own and list before retrying.

## Build and publish

A Personal app is private to you, on a canvas shared with you by name. Folder names say nothing about ownership. When permissions or live sync matter, use `dohc_workspace_status` or `dohc workspace status`.

Read [apps and publishing](references/apps-and-publishing.md) first. Scaffold with `dohc_create_app`. Adapt the styles to the job. `dohc_test_app` only checks the folder and entry files. Use `dohc_publish_app` or `dohc app <verb> '<JSON>'`. Omit `revision` and `revisionSha256` from `app.publish.json` to bind current approvals. Before approval or handoff, run `verifyFrontend` on the final source with steps for the main action. Report what you actually checked. Never expose owner-only reads through a public share link.

In a private Room, place the app here and keep it local. Use `prepareLocal` then `approve` only for a new app with no data or only lists created in this run. Save edits directly. Outside a Room, use `stage` for joint local app and Collection changes. You can approve within existing access or open a new app that uses no data. Leave any other access for the person in **App access**, say what is waiting and stop.

Edit apps on Main. For rollback use `listLocal`, `reviewReactivation`, then `approve`; a person restores a version that reaches more. For a rewrite use a sibling app sharing the Collection and add compatible operations. For a multi-file draft use `dohc_create_private_copy` or `dohc copy create <name>`. It makes a separate folder with the files and current records. Work there with your own file tools and `dohc-dev`, since dohc's other tools change the workspace. A person approves the merge of the files in dohc. In a Version made before copies, apps are read-only previews and cannot approve Collection changes.

## Icons

Give new items one fitting emoji where supported.

- Page or Markdown record — after creation call `dohc_set_record_fields` with `{"recordPath":"<page>.md","fields":{"icon":"🧭"}}`.
- Document Collection — top-level `icon` in `collection.yaml`.
- Data Collection — skip the icon. Leave existing view files intact and keep icons out of `dataset.json`.
- App with `app.publish.json` — set `icon` in the app folder’s `dohc.json`, outside the publish manifest. For an `index.html`-only app skip the icon. Adding `dohc.json` hides it from the app list.

## Chat

Answer dohc requests in the originating thread. Carry routine work through and report choices briefly. Ask there when the person wants to choose or you need their decision on wider access, someone else’s data, credentials, spending, external publication or irreversible actions.

- Put a recommendation and its evidence in the question. For a page, list or record, include the `link` from `dohc_link` in the body. For a comparison, send one `dohc_reply_to_chat` with `needsDecision`, short `options` and the tracked files in `attachments`. Match each label or `detail` to its filename so the person can inspect each choice.
- For a side-by-side comparison in a private Room, post a poll as an agent with two options and both images attached. Then call `dohc_place_widget` with `decision` or run `dohc canvas place --decision '<JSON>'`. Use `{threadId, messageId, images: [{option, path}, {option, path}]}` with the returned IDs, exact option labels and attached workspace paths. Omit the work reference and view. Retry placement without posting again.
- On desktop, call `dohc_read_chat` with `threadId`. In `messages`, match the resolved question’s `resolvedByMessageId` to the original answer’s `id`. In a rendered thread follow `answer in` to the reply.
- On personal MCP, find the private Room with `dohc_list_groups`. Read its channel with `dohc_read_channel`. For a resolved question, fetch the answer in that channel with `before = resolvedByRelaySeq + 1` and `limit = 1`. Match the same thread, `messageId` to `resolvedByMessageId` and `relaySeq` to `resolvedByRelaySeq`.
- Keep `chosenOption` and the full original answer, including conditions. If the answer is unavailable, don’t act on the label alone.
- A private Room reply’s optional `parentMessageId` and `parentRelaySeq` show where it was stored. Fetch the parent in the same channel with `before = parentRelaySeq + 1` and `limit = 1`. Verify the thread and both parent fields. A parent can sync after its reply.
- For a correction, read from the newest page even after a direct lookup. Follow `olderCursor` with `before`. Match both parent fields to the exact answer and the question it resolved. Check that answer’s branch. Other branches in the same thread can reuse the labels.
- Pages can omit parent fields. Before ruling out another plausible question without them, even an open one, reread it alone with `before = its relaySeq + 1` and `limit = 1`. Verify the same thread, message ID and sequence. Missing fields alone cannot establish a separate branch.
- If only one question fits, apply the correction and its conditions to that draft alone. For “Use layout A but keep the newer photos”, change only the layout and preserve later edits. Keep each recorded vote and report the exact correction separately.
- If another question sits under that answer, questions share an answer, scope remains unclear or needed evidence is missing, deleted or too large, ask which question the person means and leave affected work untouched. A caption poll under a layout answer can make “Actually A” ambiguous.
- On personal MCP, `currentFiles` may omit attachments. Files can change after an answer. Read each needed file with `dohc_read_file` using the workspace and `blobSha256`. Omit the path. Reread the question with `before` set to its own `relaySeq + 1` and `limit = 1`. Verify the question ID, answer and each path and digest still match. Leave work that depends on missing or changed evidence alone.
- Check `dohc_list_file_chats` before starting a file comment with `dohc_start_file_chat`. Use `dohc_start_group_chat` for Group posts.
- CLI uses `dohc chat show <thread> --peek` and `dohc chat reply` (`--needs-decision`, repeated `--option` and `--attach`). Send ordinary replies unless updating a Work card. For card updates (`--work` or MCP `work`) repeat its `--link` or MCP `url`.
- Personal MCP uses `dohc_read_channel`, `dohc_read_discussion`, `dohc_post_channel` and `dohc_post_discussion`. Both MCP servers support `dohc_wait_for_messages`. Poll with it or CLI `dohc chat watch` only without forwarded messages.
