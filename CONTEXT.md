# dohc vocabulary

Canonical names for the UI, docs, and code. Use the canonical term rather than its avoided synonyms.

| Term | Meaning | Avoid |
| --- | --- | --- |
| **Workspace** | One folder on disk managed by dohc (files, pages, Collections, chats, apps, shares, history). | calling dohc itself a workspace |
| **Files** | The workspace tree in the unified left sidebar, with inline Search. | Explorer (in UI), file browser |
| **dohc Drive** | Optional managed sync and sharing service. | dohc Cloud |
| **Self-hosted server** | User-operated dohc sync and sharing server. | self-hosted Drive |
| **Server connection / Server account** | Device connection or identity scoped to one server. | Drive connection (self-hosted), global account |
| **Page** | A Markdown file (`.md`) shown in the workspace UI (drops `.md` in display names). | document, doc (in UI) |
| **Canvas** | The desktop surface where people arrange apps, files, and other widgets together. | Sketch |
| **Sketch** | An Excalidraw file (`.excalidraw`). | drawing, whiteboard, canvas |
| **Lossy note** | Markdown note the editor cannot round-trip without altering; opens read-only. | reader-built note, unsupported note |
| **Collection / Record / Field / View** | Structured workspace view of typed records with named layouts (table, board, calendar). Two kinds: a Document Collection (Markdown records, `collection.yaml`) or a Data Collection (records in a Dataset, `dataset.json`). | database, table, row, column, dashboard |
| **Relation** | Typed field referencing records by ID (survives renames). Distinct from a body prose link. | link, backlink |
| **Notice** | Item in Notices for a local error/finished task or a message sent to a person. Never lands in Inbox. | notification, alert, inbox |
| **Inbox** | Workspace's private `Inbox/` Document Collection for captures, dropped files, and webhooks. | Notices, triage queue |
| **Moment** | Recorded file change inside a workspace version (writes, renames, deletes, restores). | version, snapshot, checkpoint |
| **Automation / Personal step** | Collection rule (trigger, conditions, steps). Personal steps run under one person's reach. | workflow, zap, private step |
| **Group** | Named chat space (posts, chat, or both). Distinct from an editor split group. | channel, room, space |
| **Direct message** | Account-scoped one-to-one conversation between two people on one server; belongs to no workspace. | workspace DM, private channel |
| **Posts** | Chats' feed of posts from the Groups, people, agents, and threads a person follows. | Home (for the feed), timeline, all posts |
| **Comment** | File-attached chat started from About. Distinct from a share's discussion. | linked chat, file chat (in UI) |
| **Agent / Agent run / Connected agent** | AI program acting for one owner; a recorded work span in History; a CLI/MCP agent dohc did not start. | bot, assistant, job, session, external agent |
| **Agent thread** | Agent's own continuing conversation in its tool. Write "agent thread" vs "chat thread" in full when both appear. | session, native session |
| **Forwarding** | Sending a chat message to wake an agent thread; the agent decides what to post back. | mirror, delivery, dispatch |
| **Work link / Work reference** | Server URL (`/l/<ref>`) or durable `@[work:<ref>]` chip opening an item; carries no authority. | share link, message URL, chat link |
| **Workspace role / Member** | Owner, Admin, or Member standing in a workspace; Member access uses member level plus folder/Group access rules. | guest, collaborator, teammate, ACL |
| **Invite link** | URL allowing a signed-in server account to join a workspace as a Member. | share link, share code |
| **Share / Grant / Share access** | Shared workspace scope; per-recipient or per-link authority at View, Comment, or Edit (or read-only/read-write for chat). | export, publish, permission level, role |
| **Share link / Link holder** | Credentialed URL usable without an account by a browser or MCP agent connection. | public link, web share, guest, anonymous user |
| **Change proposal** | Bulk or file-tree changes submitted by a named Edit recipient for the owner to accept or decline. | pull request, patch, suggestion |
| **App / Publication / Personal app / Member app** | Source-backed sandboxed web app; owner-approved bundle; local-only app; member-shared immutable app requiring viewer permission review. | site, dashboard, artifact, deploy, plugin |
| **Dataset / Dataset operation** | Workspace-owned transactional data domain and its approved typed operations. | app backend, private app database |
