---
name: dohc
description: Work in a local-first dohc workspace through MCP or the CLI. Use for dohc pages, Collections, drawings, chat, automations, apps and private copies.
---

# Working in dohc

Keep the desktop app open for writes, Collections, apps, chat and private copies.

Desktop MCP supplies `workspaceId` for `dohc_call`, `dohc_dataset`, `dohc_collection_access` and `dohc_publish_app`. For CLI requests use the ID from `dohc://workspace/info`, `dohc_list_workspaces` or `.dohc/manifest.json`. Never guess `local`.

## Work with existing files

- Search across pages, records and chat with `dohc_search_workspace`. Resolve work links with `dohc_links_work` or `dohc links work -- <reference>`.
- Use `dohc_create_document`, `dohc_read_document` and `dohc_edit_document` for live Markdown (`dohc document create|read|edit`). In your own workspace, use `dohc_write_file` for ordinary files so History credits you.
- For `.excalidraw` use drawing tools (`dohc drawing create|read|edit`). Read before edits. Pass each element’s `version` as `expectedVersion`, reread on conflict and reuse `requestId` on retries. For a run dohc started, History’s Undo run skips newly agent-created and open drawings.
- On a canvas you own, read it with `dohc_read_canvas`, then set widgets up yourself with `dohc_place_widget`, `dohc_update_widget` and `dohc_remove_widget` (`dohc canvas show|place|update|remove`) instead of telling the person what to click. Choose the view that answers their question, keep fields and words few, and set `bounds` that don’t overlap other widgets or `occupied`. If a `revision` is refused, someone changed that widget: read the canvas again before deciding. On a canvas someone shared with you with Edit, `dohc_update_widget` moves and resizes with `bounds` only, for everyone who sees that canvas.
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

Read [apps and publishing](references/apps-and-publishing.md) first. Scaffold with `dohc_create_app`. Keep the starter styles and check entry files with `dohc_test_app`. Use `dohc_publish_app` or `dohc app <verb> '<JSON>'`. Omit `revision` and `revisionSha256` from `app.publish.json` to bind current approvals. For joint local app and Collection changes use `stage`. You can approve an app only within the access a person already gave it, or a new one that uses no data. Anything more waits for them in dohc under App access: verify it, say what is waiting, and stop. In a Room create the list first, then `prepareLocal` and `approve`. Run `verifyFrontend` on the final source before handoff. Never expose owner-only reads through a public share link.

Edit apps on Main. For rollback use `listLocal`, `reviewReactivation`, then `approve`; a person restores a version that reaches more. For a rewrite use a sibling app sharing the Collection and add compatible operations. For a multi-file draft use `dohc_create_private_copy` or `dohc copy create <name>`. It makes a separate folder with the files and today's records. Work there with your own file tools and `dohc-dev`, since dohc's other tools change the workspace. A person approves the merge of the files in dohc. In a Version made before copies, apps are read-only previews and cannot approve Collection changes.

## Icons

Give new items one fitting emoji where supported.

- Page or Markdown record — after creation call `dohc_set_record_fields` with `{"recordPath":"<page>.md","fields":{"icon":"🧭"}}`.
- Document Collection — top-level `icon` in `collection.yaml`.
- Data Collection — `icon` in `collection-views/<datasetId>/<tableId>.json`. Preserve existing views. For a new file use `{"formatVersion":1,"datasetId":"…","tableId":"…","icon":"🧭","views":[]}` with the matching IDs. Keep icons out of `dataset.json`.
- App with `app.publish.json` — set `icon` in the app folder’s `dohc.json`, outside the publish manifest. For an `index.html`-only app skip the icon. Adding `dohc.json` hides it from the app list.

## Chat

Answer dohc requests in the originating thread. Carry routine work through and report choices briefly. Ask there only for decisions such as wider access, someone else’s data, credentials, spending, external publication or irreversible actions.

- Desktop MCP uses `dohc_read_chat` and `dohc_reply_to_chat` (`needsDecision`, `options`). Check `dohc_list_file_chats` before starting a file comment with `dohc_start_file_chat`. Use `dohc_start_group_chat` for Group posts.
- CLI uses `dohc chat show <thread> --peek` and `dohc chat reply` (`--needs-decision`, repeated `--option`). Send ordinary replies unless updating a Work card. For card updates (`--work` or MCP `work`) repeat its `--link` or MCP `url`.
- Personal MCP uses `dohc_read_channel`, `dohc_read_discussion`, `dohc_post_channel` and `dohc_post_discussion`. Both MCP servers support `dohc_wait_for_messages`. Poll with it or CLI `dohc chat watch` only without forwarded messages.
