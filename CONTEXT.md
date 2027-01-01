# dohc vocabulary

## Desktop canvas

Use these names on the desktop canvas. The [workspace terms](#workspace-and-services) below still apply to file formats, service contracts, mobile, web and isolated shared views.

| Term | Meaning |
| --- | --- |
| **Workspace** | The folder that holds a person’s canvases and reusable work. Call it a folder during setup. |
| **Canvas** | A named arrangement of widgets with its own Room and optional Sketch. Switch canvases along the bottom. |
| **Draw on canvas** | Sketch across widgets on the desktop with Excalidraw’s drawing tools. An arrow attached to a widget follows that placement. The first mark creates an Excalidraw file in the canvas folder. |
| **Play canvas** | Visit widgets in reading order or follow arrows between them. The reader can choose a path where arrows branch. |
| **Save playable copy** | Select notes and still pictures on a private local canvas, or choose them in Play. Save the files and connecting arrows as one HTML file. The reader can open it offline and write a Markdown reply. |
| **Time lens** | Look through earlier saves of a page on the canvas. Recover a passage as a new note and leave the original alone. |
| **Compare** | Select two pictures to inspect them together, or two notes to choose passages for a new note. Each original stays intact. |
| **Pull apart** | Rearrange the blocks of one note as slips of paper. Gather applies the changes to that note in one edit. |
| **Ask my agent** | Ask your own agent a private question about a Room message or saved changes. You choose what to send. Adding an answer to the Room draft leaves it unsent. |
| **Thread widget** | A view of a T3 Code agent thread on this device. New thread and Link thread leave it out of canvas shares. Messages and question answers go straight to T3 Code. |
| **Ask in Room** | Prepare an editable message with a picture of the selected marks, or your marks on the canvas, and a file describing them. The person chooses when to send it. |
| **Widget** | A note, file, app, Room, agent thread or list view placed on a canvas. Removing it leaves the underlying work intact. |
| **Library** | Open **+** to browse widgets and work you can reuse. Adding an existing item keeps it linked to the original. Importing a file from a device copies it into the canvas folder. |
| **Room** | Group chat for a canvas. Open it through **+**. Posts go to the Room by default. In an unshared Room you can ask a local agent on one message. Reopening it brings back the same conversation and draft. The underlying chat uses a Group. |
| **List** | A named set of records, such as Requests. Show the person's list name. Keep Collection setup out of the canvas. |
| **Make a board** | Start a Library list from files on a private local canvas in Main. One click copies each checklist item once, or makes one card for a file without any. Each card links to its original file. **Change…** offers one card per file or columns from the gaps between groups of files. **Undo** removes the board and archives its list, unless the list changed or is used elsewhere. Redo restores it. |
| **Add to canvas** | Put one record from a list on a canvas you own. It stays linked to that record. Removing the widget leaves the record in the list. Record widgets stay out of canvas invitations. |
| **New private canvas** | Shift-click widget titles to start a canvas with the selected work and a fresh Room. Edits to linked work show up in both places. Access stays the same. |
| **Next round** | Start a private local canvas with the same widget positions and an empty Room. Choose which notes start fresh, which tasks to repeat and which sources stay linked. |
| **Table / Board / Calendar** | Views of the same records. Use **…** to change the view or show another view beside it. Each widget keeps its own settings. Board needs a grouping field and Calendar needs a date field. |
| **Rehearse changes** | Make a separate draft canvas from selected notes and local lists. Views of the same list use one copy in the draft. Compare the two canvases without merging edits. |
| **Share a canvas** | Give a named person a canvas at View, Comment or Edit. They get its files, the lists the owner includes, and its Room with its history. A canvas shared by link gives its files only. Placing a widget shares nothing. |
| **Settle / Reopen** | Put a canvas away or bring it back with its layout and Room. Settling leaves saved work and permissions intact. |

## Workspace and services

| Term | Meaning | Avoid |
| --- | --- | --- |
| **Workspace** | One folder on disk managed by dohc (files, pages, Collections, chats, apps, shares, history). | calling dohc itself a workspace |
| **Files** | Workspace files and folders. On a canvas, open **+ → Files**. In a shared view, use the file list. | Explorer (in UI), file browser |
| **dohc Drive** | Optional managed sync and sharing service. | dohc Cloud |
| **Self-hosted server** | User-operated dohc sync and sharing server. | self-hosted Drive |
| **Server connection / Server account** | Device connection or identity scoped to one server. | Drive connection (self-hosted), global account |
| **Page** | A Markdown file (`.md`) shown in the workspace UI (drops `.md` in display names). | document, doc (in UI) |
| **Sketch** | An Excalidraw file (`.excalidraw`). | drawing, whiteboard, calling a sketch a canvas |
| **Lossy note** | Markdown note the editor cannot round-trip without altering; opens read-only. | reader-built note, unsupported note |
| **Collection / Record / Field / View** | A Collection holds typed records and named views. A Document Collection uses Markdown records and `collection.yaml`. A Data Collection uses a Dataset and `dataset.json`. | calling the underlying Collection a table or database |
| **Relation** | Typed field referencing records by ID (survives renames). Distinct from a body prose link. | link, backlink |
| **Notice** | Item in Notices for a local error/finished task or a message sent to a person. Never lands in Incoming. | notification, alert, inbox |
| **Incoming** | Workspace's private `Incoming/` Document Collection where agents and other tools leave notes, links, dropped files and webhook deliveries that have not been put anywhere yet. Workspaces from before the rename keep their old `Inbox/` as an ordinary folder. | Inbox, Notices, triage queue |
| **Moment** | Recorded file change inside a workspace version (writes, renames, deletes, restores). | version, snapshot, checkpoint |
| **Private copy** | A folder of its own with a workspace's files and a snapshot of its records, where an agent or a person works without changing the workspace. A person approves each merge of files back in dohc. Records never merge, and it never syncs. | branch, sandbox, fork, Version |
| **Automation / Personal step** | Collection rule (trigger, conditions, steps). Personal steps run under one person's reach. | workflow, zap, private step |
| **Group** | Named chat space in the workspace UI (posts, chat, or both). Distinct from an editor split group. | channel, space, calling every Group a Room |
| **Posts** | Chats' feed of posts from the Groups, people, agents, and threads a person follows. | Home (for the feed), timeline, all posts |
| **Comment** | A conversation attached to a file, or to a passage of a Page, read and answered beside the file. A ✅ on its latest message resolves it until someone replies. "Only you" marks one on a shared file that nobody but the owner can read. Distinct from a share's discussion. | linked chat, file chat (in UI) |
| **Agent / Agent run / Connected agent** | AI program acting for one owner; a recorded work span in History; a CLI/MCP agent dohc did not start. | bot, assistant, job, session, external agent |
| **Agent thread** | Agent's own continuing conversation in its tool. Write "agent thread" vs "chat thread" in full when both appear. | session, native session |
| **Forwarding** | Sending a chat message to wake an agent thread; the agent decides what to post back. | mirror, delivery, dispatch |
| **Work link / Work reference** | Server URL (`/l/<ref>`) or durable `@[work:<ref>]` chip opening an item; carries no authority. | share link, message URL, chat link |
| **Workspace role / Member** | Retired by [ADR 0023](docs/engineering/adr/0023-share-is-the-only-access-model.md). Owner, Admin, or Member standing from workspace membership. An ended membership's copy opens read-only until the person moves it to the trash or keeps its files as their own. Give access with Share. | guest, collaborator, teammate, ACL |
| **Invite link** | Retired with workspace membership. A URL that let a signed-in server account join a workspace as a Member. | share link, share code |
| **Share / Grant / Share access** | The only way to give access. Shared scope; per-recipient or per-link authority at View, Comment, or Edit (or read-only/read-write for chat). | export, publish, permission level, role, membership |
| **Share link / Link holder** | Credentialed URL usable without an account by a browser or MCP agent connection. | public link, web share, guest, anonymous user |
| **Change proposal** | Bulk or file-tree changes submitted by a named Edit recipient for the owner to accept or decline. | pull request, patch, suggestion |
| **App / Publication / Personal app / Member app** | Source-backed sandboxed web app; owner-approved bundle; local-only app, including one built on a list someone shared with you; retired member-shared app. | site, dashboard, artifact, deploy, plugin |
| **Dataset / Dataset operation** | Workspace-owned transactional data domain and its approved typed operations. | app backend, private app database |
