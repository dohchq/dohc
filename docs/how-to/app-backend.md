# Build an app connected to a Collection

Use a Collection when you want a form, an app, and a table to show the same records. For example, a new signup in [Fundraiser](../../examples/fundraiser/README.md) reserves a place on the organizer's list.

You can start in the desktop app. For the command examples, keep dohc open and run the commands in your workspace folder. Replace uppercase names with the IDs dohc returns. [Using PowerShell?](#using-powershell)

## Create the Collection first

Try a signup form for a club. You can make and use it on your computer without an account, an agent or any code.

1. Open **Add to canvas**, choose **Table**, then **New table**. Name it `Club signups` and choose **Create**. Add a field for each extra question.
2. Choose **Create form** from the table menu. Decide which fields to show. On a list with several fields, optional fields start unchecked. Try a name in the guest preview, then choose **Preview response**. These answers stay out of the list. Choose **Create form** when you’re ready.
3. Review what the app can do. **Approve and open** lets you run it on this computer. Sharing takes a separate step.
4. Submit a name, then return to the **Club signups** table on your canvas. The submission is a real record. Click a cell and start typing to replace its value. Double-click to edit the existing text. Use the record's menu to delete it.

**Show guest only** hides setup so you can see the form on its own. Anyone at the keyboard can return to setup. Try attachments and related records in the approved app.

Already have a list? Open its Data Collection and choose **Create form**.
The table needs a create action that allows visitors without a sign-in. The form can submit only the fields you choose.
For a related-record field, first [offer choices for it](#offer-choices-for-a-related-record). Those choices also give the form a read action.

### Where the records live

If the workspace syncs with a server, dohc creates the Collection on that server.
Each of your computers then uses the same records. Giving a person access or publishing an app moves nothing.
A change shows at once and waits for the server to confirm it. If the server refuses the change, dohc says why and shows the saved value.
Each computer keeps a copy of the records it opened. A signed-in owner with a working copy can queue row changes offline. The server checks them when the computer reconnects. People you invite can read saved pages offline and need to reconnect to edit.
If sync is paused, the Collections stay on the server.
If the workspace has no server, its Collections stay on one computer.

When you start syncing a workspace, dohc first sends the Collections that computer kept to the server, once.
If one can't go, the workspace doesn't start syncing, and dohc says why.
The Collections that went stay on the server, and this computer opens them there.
One whose send stopped partway finishes going to that server when you open it. The rest stay on this computer until you start syncing again.
If the server already has a Collection with the same ID, dohc keeps this computer's records and replaces nothing.

To take a Collection off the server, download its recovery export and restore it in a workspace that does not sync.
dohc refuses a restore in a workspace that syncs.
See [Export and recover](#export-and-recover).

The desktop compiles Collection actions on Windows x64, Apple silicon Macs, and Linux.
Opening or publishing an app that uses them requires Windows x64, an Apple silicon Mac running macOS 13.5 or later, or Linux x64 with Linux 5.13 or later and Landlock enabled.

## Approve and open the local app

In the desktop app, open the app and choose **App access**, then **Approve and open**.
Only you can give an app access, and only in the desktop app.
Once it has access, the CLI and your agents can update it within that access:

```sh
dohc app prepareLocal '{"workspaceId":"WORKSPACE_ID","appRoot":"fundraiser"}'
dohc app approve '{"workspaceId":"WORKSPACE_ID","approvalId":"APPROVAL_ID","candidateDigest":"CANDIDATE_DIGEST"}'
dohc app launchLocal '{"workspaceId":"WORKSPACE_ID","publicationId":"PUBLICATION_ID"}'
```

Review the source and requested dataset operations before approving.
App approval grants access to the approved dataset; it does not create a second database.
The app is ready when `launchLocal` returns `kind: "localLaunched"` with a `url`.
The local URL starts a browser session on this computer. Keep dohc open while using it.
It is not a public share link.

### Form limits

A form supports several file fields and up to 128 fields, the same limit as a table.
Each file can contain up to 100 MiB. One response can attach up to 32 files, the most an operation accepts.
A form can have more optional file controls, but cannot require more files than an operation accepts.
The combined response, including file references, must fit the 64 KiB operation input limit.
Larger answers can reach that limit before every field reaches its own text limit.
The form checks the selected file count and this limit before uploading anything.
It uploads files one at a time, each with its own retry identity, and stores the completed response before invoking its create action.
Reopening a generated form checks for a receipt. If the response was saved, choose **Submit another response** to start again.
If the result is uncertain, **Try again** uses the same answers and request identity so the retry cannot create a duplicate.
Visitors using the same browser profile share the same retry. Use separate browser profiles for private answers on a shared computer.

## Share the app

Configure a [self-hosted server](self-host.md) with the [app-origin and publication settings](../../services/share-web/README.md).
Enable `DOHC_RELAY_APP_PUBLICATIONS=1`.
Use the release tooling so the server includes its compiled runtime and QuickJS dependencies.

Share the app source folder, then prepare and approve the publication:

```sh
dohc app prepare '{"workspaceId":"WORKSPACE_ID","appRoot":"fundraiser","shareId":"SHARE_ID","grantId":"LINK_GRANT_ID"}'
dohc app approve '{"workspaceId":"WORKSPACE_ID","approvalId":"APPROVAL_ID","candidateDigest":"CANDIDATE_DIGEST"}'
```

The Collection is already on the workspace's server, so publishing moves nothing.
Keep the server online while friends submit.
Dataset records and uploaded files do not require ordinary file-share selectors.

To update the app, run the same two commands, or choose **Publish changes** in the app's sharing dialog.
The new version replaces the old one once its Collections are connected, so the link never opens an app without its records.
The share link and app links copied from any earlier version open the new version.
Someone with the old version open sees a message to reopen the share link.
If someone else shared another version after you prepared yours, approving is refused. Prepare again.
To go back to an earlier version, republish it from **Manage publications**. It replaces the current version the same way.

Friends open the share link and launch the app. The browser broker supplies only granted operations and files.
It does not supply owner credentials. The frontend can use ordinary networking, so review where it sends data.

Apps using a `collection-create` capability save responses as shared Markdown files.
Anyone with that share can read every response field, including fields outside `readFields`.
Use a dataset with explicitly authorized reads for private responses.

## Manage the same records

Drag a column heading to move it. Open the heading menu to fit the column to the values on screen or reset the layout.
Column order and widths stay on this device for the current view.

To find one of two people with the same name, search for the name, then choose **Filter** and pick a field such as Role.
Choose the filter above the table to change it, or use its × to remove it. These quick filters leave a saved view unchanged.

### Paste from a spreadsheet

Copy a rectangle in Google Sheets or Excel. On Main, click empty space on a desktop canvas and press Ctrl+V or ⌘V.
Name the table, check **Use first row as headers**, and edit the column names and types above the sample.
Choose **Create table** to place it there. **Paste as text** makes a note instead. Cancel leaves the home unchanged.

dohc reads the tab-separated clipboard values, including blanks and quoted multiline cells.
It checks all rows when suggesting types. Leading zeros and ambiguous dates stay as text.
Dates use YYYY-MM-DD. Formulas never run. Workbook formatting, sheets and live links stay in the spreadsheet.
For plain text without a spreadsheet source, copy at least two rows and two columns.
Paste up to 10,000 rows including headings, 127 columns and 4 MiB at once. A large retry report can require a smaller range.

The table lives in the Library. Add it from there to another canvas or connect an app to the same Collection.
Placing a table grants no new access to the records.
If saving stops, choose **Resume**. To resume later, open **Import or export CSV** on the table and choose
the saved JSON report in your home. It holds the values and retry keys so the same rows save only once.

To add rows to an existing list, select a cell and paste the rows. In an empty list, click the table first.
The owner can check the columns, mark a heading row and review the number of records to add.
Confirm to add the rows as new records. Existing records stay as they were.
To change an editable text cell, select it, paste one value and press Enter.

To copy back, select a range of loaded cells and press Ctrl+C or ⌘C. This copies values without headings.
Formula-like text gets a leading apostrophe for safety. Format destination columns as text to preserve identifiers.
Use **Import or export CSV** for all records exposed by a read action, including headings.

### Use views and operations

The tabs above the records are the Collection's views. **All records** is always the first.
Choose **+** beside the tabs to add a **Table**, **Board**, or **Calendar** view.
A board asks which field to group by. A calendar asks which date field to use.
Change either later with **Group by** or **Date**, at the right of the tabs.
To give a view a search, a sort, or filters, open its tab's menu and choose **Edit view…**.
Someone who cannot save views gets **Table**, **Board**, and **Calendar** tabs. Those change the layout on that computer only.
Boards page through groups and their records. Calendars request the visible date range.
Moving a card or date invokes the permitted edit operation with the record's current version.
Read-only access cannot move records. A refused move leaves the saved record unchanged.

Generated read actions support these layouts. Custom actions must support the requested grouping or date range.
If a custom action refuses a view, update its source and review the change before reopening that view.

Use the Collection controls for permitted reads and edits, or call an approved operation by its name:

```sh
dohc dataset call '{"workspaceId":"WORKSPACE_ID","datasetPath":"fundraiser/dataset.json","operation":"OPERATION_NAME","idempotencyKey":"<new key>","input":{}}'
dohc dataset history '{"workspaceId":"WORKSPACE_ID","datasetPath":"fundraiser/dataset.json","limit":50}'
dohc dataset permissions '{"workspaceId":"WORKSPACE_ID","datasetPath":"fundraiser/dataset.json"}'
```

A wrong operation name changes nothing and answers with the ones the Collection has. So does a wrong field or value where dohc wrote the operation.
An operation you wrote gets `input` unchanged, so it decides what a wrong value does, unless its [contract is checked](../reference/app-kit.md#typed-actions).
Add `expectedDatasetId` to refuse a call when another Collection now has that path. Add it to every retry.
Use `dohc dataset invoke` with the operation's ID and approved revision when a script must stop if the rules change.
Generate a fresh retry key for each intended change. Keep the same key and exact input after a lost response.
Changed input under the same key refuses. Revoked access cannot be recovered through a saved result.
History shows saved record operations and field or rule revisions to the owner.
For eligible reversible edits under the current approved rules, it also shows previous values for the operation's declared fields.
Other input and result fields remain excluded. Choose **Undo edit** to restore the shown values if the record has not changed.

To act when records change, let a script or an agent wait for them instead of reading them again and again:

```sh
dohc dataset watch '{"workspaceId":"WORKSPACE_ID","datasetPath":"fundraiser/dataset.json"}'
```

It prints one line of JSON for each batch of changes until you stop it. Each change names its operation, and who made it and which tables it changed when History knows. A Collection on the workspace's server does not say which tables.
Add `--once` to end at the first changes. Pass the last `afterRevision` it printed to continue from there without missing a change.
An agent connected through MCP waits with `dohc_dataset` and the action `watch`, up to 25 seconds a call.
For work that should run whether or not an agent is waiting, use an [automation](../../skills/dohc/references/automations.md).

Manage explicit data grants through **Access** or `dataset setGrant` and `dataset removeGrant`.
Source-folder access alone does not grant Collection access. An app binding and a data grant are separate permissions.
Run `dohc dataset --help` to list the verbs. Run `dohc dataset <verb> --help` for that verb's fields.
The [CLI, MCP, and SDK reference](../reference/cli-mcp-sdk.md) also lists each verb's result, and shows how an app page calls an approved operation.
For React, backend hooks, UI components, and charts without vendoring `node_modules`, see the [built-in app kit reference](../reference/app-kit.md).

## Read shared records offline

A named collaborator can reopen saved read pages on the same device without reaching the sharing server.
While connected, open the Collection and each required view or page first.
The device saves only successful results from permitted read actions, scoped to that account, workspace, and share.
Saving happens in the background. Online responses do not confirm an offline save; a failed save leaves that page unavailable offline.
The device saves pages you opened, not the whole Collection. It may remove older pages to make room for new ones.

Offline reads require the same action, revision, filters, and page request that the device saved.
A different search, page, or date range may require reconnecting. Offline views identify saved pages and their save time.
Connect to change records, upload files, or open attachments. Attachment bytes are not saved for collaborators.

Known revocation, changed permissions, account changes, or a narrower local share remove the affected saved pages.
A disconnected device cannot learn about remote revocation until it reconnects.
Revoking access cannot erase information that someone already downloaded outside dohc.

## Offer choices for a related record

For a related-record field, choose an approved public read action and its label under **Public choices**.
The action must belong to the relation's target table and declare only its key and label fields.
Anyone with the form can call the action and read its complete output.
The declaration does not filter the action's output. Choose **Review action source** and expose only public data.
Never expose a private read action as a shortcut.
The picker reads choices when opened, searches the selected action, and pages without a total count.
Relations currently connect tables within one dataset. Separate datasets do not receive implicit access to each other.

If no suitable action exists, expand **Create public choices**, select a public label, and choose **Review public choices**.
This prepares a read action that returns every target record's key and selected label, with no other fields.
Search matches only the selected label. An empty label displays the key.
Review and approve the change, then reopen **Create form** and select the new action.
The new action preserves existing custom source and records. Existing apps require review for the changed executable revision.
Creating the action does not publish an app or add the action to existing app grants.

## Keep each person's records separate

A row rule limits an action to the records of the person who calls it.
Add one to an action in `dataset.json`:

```json
{
  "name": "placeOrder",
  "table": "orders",
  "kind": "create",
  "access": "link",
  "fields": ["item"],
  "rowStamp": { "field": "placed_by", "value": "caller.id" }
},
{
  "name": "myOrders",
  "table": "orders",
  "kind": "read",
  "access": "link",
  "fields": ["id", "item"],
  "rowFilter": { "field": "placed_by", "equals": "caller.id" }
}
```

- `rowStamp` on a create writes the caller into the field. `rowFilter` on a read, edit, or delete reaches only records whose field holds the caller.
- `caller.id` identifies a named recipient's account or a share-link visitor's sign-in. A visitor who hasn't signed in is refused with `sign_in_required`. The app can offer **Sign in** with [`useAppUser`](../reference/app-kit.md#who-signed-in-on-a-share-link-useappuser), and one sign-in covers the apps on that link.
- `caller.grantId` is the share the caller came through. Every visitor of one share link has the same one.
- The field must be optional text and not the record ID. Only Owner creates and edits may write it, so nobody else can claim or hand off a record.
- The owner and automations reach every record. Records they create belong to no one.
- Another person's record is refused as `not_found`, as if it didn't exist. A unique field or a related record can still show that a value is taken.
- Row rules run only in dohc's generated actions. A Collection with its own operation source or a custom action can't have them.
- Forms don't sign visitors in, so a form can't use an action with a `caller.id` rule. Public choices for a related-record field need a required text or select label.
- Changing a rule changes who can reach records, so each app using the action needs approval again. The Fields dialog doesn't change a field a rule uses.

## Write custom rules

For custom rules, copy [the fundraiser example](../../examples/fundraiser/README.md) into the workspace.
Review its synthetic event details and payment instructions before using it.
The dataset descriptor names stable tables, fields, operations, schema source, and operation source.
Prepare and approve that source:

```sh
dohc dataset prepare '{"workspaceId":"WORKSPACE_ID","descriptorPath":"fundraiser/dataset.json"}'
dohc dataset approve '{"workspaceId":"WORKSPACE_ID","preparationId":"PREPARATION_ID","revisionSha256":"REVISION_SHA256"}'
dohc dataset describe '{"workspaceId":"WORKSPACE_ID","datasetPath":"fundraiser/dataset.json"}'
```

Review the captured source before approving its exact revision hash.
Keep app code and Collection views on the same dataset. They do not need separate response stores.

The dataset's operation source assigns synchronous functions to `globalThis.operations`:

```js
globalThis.operations = {
  reserve(ctx, input) {
    if (!Number.isInteger(input.quantity) || input.quantity < 1) {
      ctx.refuse("invalid_quantity", "Enter a positive quantity.");
    }
    const updated = ctx.db.execute(
      "UPDATE stock SET remaining=remaining-? WHERE id=? AND remaining>=?",
      [input.quantity, input.itemId, input.quantity],
    );
    if (updated.changes !== 1) ctx.refuse("stock_full", "There is not enough stock.");
    ctx.db.execute("INSERT INTO orders(id,item_id,quantity) VALUES(?,?,?)",
      [ctx.requestId, input.itemId, input.quantity]);
    return { id: ctx.requestId };
  },
};
```

Declare those tables and operations in the dataset descriptor and schema.
Write code only for actions and for reads, creates, edits, and deletes that need their own rules. When the descriptor declares one that the source leaves out, dohc adds its generated code as you prepare the source, and the source you approve includes it. Its table needs the column `"_record_version" INTEGER NOT NULL DEFAULT 1`.
An operation you write always runs instead of dohc's. Name each one in the object you set `globalThis.operations` to, as above. When a spread or a loop hides names, dohc takes every operation your code mentions for yours and adds nothing for it. Calling one you left out then fails.
An action that changes a row a generated edit or delete can change too adds 1 to `_record_version`. An edit based on the older row is then refused instead of overwriting the change.
`ctx.db.query` returns rows; `ctx.db.execute` returns `{ changes }`.
Operations read and write only their own Collection's tables. They cannot attach databases, run `PRAGMA`, change the schema, or call `load_extension`, `readfile`, `writefile`, `edit`, or `fts3_tokenizer`. `ctx.db.query` only reads.
Name rows by the table's primary key, not `rowid`, unless that key is an `INTEGER PRIMARY KEY` that aliases `rowid`. Read affected rows from `execute`'s `{ changes }`, not `changes()`, `total_changes()`, or `last_insert_rowid()`.
By default, one call gets 64 KiB of input, a 256 KiB result, 1,000 rows and 256 KiB per query, 128 statements, 128 parameters per statement, 24 MiB of memory, and 1 s for the operation's code. A size or count refusal names the limit, its unit, and the actual usage; a time or memory refusal names the limit.
Operations run in an interpreter, so long calculations can take 10 to 80 times longer than in the app's own window.
Run simulations, optimizers, and large file parsing in the app, and use operations to read and save the data.
The operation can't verify a number the app sends, so recompute any it must trust, such as a price or a score. Automations and agents that call an operation have no window, so what they need stays in the operation.
Parameters are strings, finite numbers, or null. Any other value is refused as `invalid_input`, unless the operation catches the error.
One statement's parameters may use 256 KiB as JSON, so a large document fits in one write.
To pass a list, bind it as JSON text and read it with `json_each`, such as `WHERE id IN (SELECT value FROM json_each(?))`.
SQL that the operation can't use, such as a table the operation doesn't list, is refused as `sql_not_allowed` with the table or function named.
The host verifies `ctx.caller`.
`ctx.caller.kind` says who asked: `owner`, `named` for a person the owner granted access, `link` for someone with a share link, `automation` for an automation on the Collection, or `webhook` for an incoming webhook.
A webhook caller has `webhookId`. It runs only an action whose `access` is `"webhook"`, with the post's JSON body as the input, and anyone who has the webhook's address can send that body. No app, grant, link, or folder default can run such an action.
A link caller has `grantId`, the link's ID. The owner copies it from **Share**, the link's **Link options**, then **Copy link ID**.
An automation caller has `automationId`, such as `collection:Invoices#mark-paid`.
It is not the owner: an operation that allows only the owner refuses it.
An action can name its reverse with `"reversedBy": "<action name>"` in the dataset descriptor.
It then returns `{ undo }`, at most 16 KB: the input its reverse takes.
The host refuses to commit a result without it, and an automation run's Undo runs the reverse with that input.
An action can also declare a `contract`, the input it takes and the result it returns, so apps get exact types. With `"checked": true` in it, the host refuses input and results that don't fit. See [typed actions](../reference/app-kit.md#typed-actions).
`ctx.requestId` identifies the request. It and the operation context stay stable during host retries.
A generated Collection names each new record by `ctx.requestId`, so with no sort, records list in the order they were added.
If the clock steps back while the host restarts, a newer record can list before an older one.
`ctx.localDate(timeZone)` returns the date at `ctx.nowMs` in a time zone name, such as `Asia/Singapore`, as `YYYY-MM-DD`.
Use it for "today" checks, such as refusing an entry dated in the future.
The app passes the person's zone in its input. A frontend reads it with `Intl.DateTimeFormat().resolvedOptions().timeZone`.
The caller chooses the zone, so never use the date for access. It is always a date that is today somewhere on Earth at `ctx.nowMs`.
A zone that isn't a time zone name is refused as `invalid_input`, unless the operation catches the error.
Automations don't have `ctx.localDate`. They use `ctx.today()`.
`ctx.sha256(text)` returns the SHA-256 of the text's UTF-8 bytes as 64 lowercase hex characters. Use it for keys that find duplicates, not for passwords.
A lone surrogate, half of a broken emoji, counts as its own three bytes, where `TextEncoder` would replace it.
One text may use as many bytes as one statement's parameters. An app that uses it needs [app level](../reference/workspace-file-versions.md#app-level) 5. Automations don't have it.
A self-hosted server doesn't check the app level, so update the server before you publish an app that uses it. On an older server, those operations fail.
`ctx.search.fts(table, query, options)` finds records by the words in their text columns and returns `[{ id, score }]`, best match first. `id` is the record's primary key.
It works in operations that only read, on tables with a one-column primary key, and searches the table's text columns other than the primary key, or only those `options.columns` names.
Every word must match. Case and accents don't matter, so `cafe` finds `Café`. `options.prefix: true` also matches words that start with each word, and `options.limit` returns 1 to 100 records, 20 by default.
A query has at most 256 characters and 16 words; quotes, `*`, `OR`, and `NEAR` are ordinary words. A blank query returns no records.
dohc indexes each table the first time an operation searches it after the Collection opens, and brings in later changes at the next search. That work doesn't count against the operation's time or CPU.
The index sits beside the open Collection and never enters its files, history, or backups. Languages written without spaces, such as Chinese and Japanese, match only whole runs of text.
`ctx.search.vector(table, column, vector, options)` finds the records whose vector field, by its SQL column name, points the most the same way as `vector`, and returns `[{ id, score }]`, where the score is the cosine similarity from -1 to 1.
`vector` is an array of numbers as long as the field's `dimensions`, not all zero. Records without a vector are left out. `options.limit` returns 1 to 100 records, 20 by default.
dohc has no embedding model. The app or agent computes vectors, with any model, and writes them through create and edit operations.
A vector is stored as JSON text, about 20 bytes a number, so a 128 MiB Collection holds about 4,000 vectors of 1,536 numbers. One operation's input is at most 64 KB, which fits about 3,000 numbers.
All the vectors an open Collection searches are kept in memory, up to 32 MiB; a search past that is refused with the limit and the size used.
`ctx.search.hybrid(table, options)` takes `query`, `column`, and `vector`, plus `limit`, `columns`, and `prefix` as above. It ranks the 100 best records from each search and orders records by Reciprocal Rank Fusion: each search adds 1 / (60 + the record's rank) to its score.
The Collection's search box doesn't use these indexes. Automations don't have `ctx.search`.
`ctx.files.attach(fileId)` associates an admitted upload with the transaction.
Only the Owner, directly or through their agent without an App, attaches files someone else uploaded. Every other caller, an Owner's App included, attaches only its own uploads, and an upload no write attached expires after a day.
Any other file is refused as `file_not_attachable`, so an edit should leave out file fields it doesn't change, and a retry should upload its file again once that upload has expired.
`ctx.refuse(code, message)` rolls back a business-rule failure.
Returning `{ ok: false }` is an ordinary successful result and keeps preceding writes.

Backend operations have no network, filesystem, process, arbitrary dependency, or secret-store access.
They cannot send emails or payments. See [runtime limits and isolation](../../packages/app-backend-runtime/README.md).

### Ask a person before an action runs

Some actions should wait for you even when your own agent calls them, such as closing a month or clearing old orders.
Add `"needsApproval": true` to the action in `dataset.json`:

```json
{ "name": "closeMonth", "table": "orders", "kind": "action", "access": "owner", "readOnly": false, "needsApproval": true }
```

It works on an action that changes records, has `"access": "owner"` and has no `profile`.

When an agent or a command calls the action, dohc runs it without saving anything. A call that the action refuses ends there.
For one that would save, dohc shows a notice in its window. Choose **Review** to see the input, then **Run** or **Don’t run**.
The caller gets `refused` with the code `needs_approval`. It sends the same call again with the same `idempotencyKey` to hear the answer: the saved result, or the code `declined`.
Calls wait until dohc quits or the Collection's rules change. Sent again after that, they ask again.

Running the action yourself in dohc's window counts as your yes. An app, an automation, a phone or `invokeMany` can't run it.
Only a person can change that Collection's rules or delete it, in dohc's window. An agent asks for a rules change with `askToApply`.

This protects one action, not the records it changes. An agent can still change them through the Collection's other owner actions, so leave out the ones it shouldn't have.

## Connect a custom app

Put `app.publish.json` in the app folder. Declare the frontend entry, source inputs, and a `dataset` binding.
Include `"version": 8`, the current app level. See [app level](../reference/workspace-file-versions.md#app-level) for what it means.
Write entryPath, inputs, and packageMap paths relative to the app folder. Start a path with `../` to include a file beside it.
After moving or renaming a dataset folder, update its path in commands and app manifests.
An old path reports a broken reference. dohc does not rewrite app source when files move.
Already approved apps keep their ID-based grants until you withdraw or replace their publication.
The engine resolves the path to the internal dataset ID; the path grants no access.
For direct Collection access in a shared workspace, the owner must include dataset.json in the share.
Published apps keep their approved grants and do not need their audience to read dataset.json.

The binding names the workspace-relative `datasetPath` ending in `dataset.json`, the approved `revision` and `revisionSha256`, and permitted `operationIds`.
Use the [fundraiser declaration](../../examples/fundraiser/app.publish.json) as an example.
Add `"fieldNames": true` to let the app use [field names in place of field IDs](../reference/app-kit.md#field-names-fieldnames).
No private app database path or backend capability is declared.
Then [approve and open the app](#approve-and-open-the-local-app).

## Change fields and rules

Use **Fields and names** to add fields or rename fields, tables, and the Collection.
Renaming keeps authored operation source intact. Adding a field does not expand public or collaborator access.
For custom operations, update their source explicitly before using a new field.
A table can have up to 128 fields. The limit covers table metadata, validation, generated controls, and operation field grants.
It is the tested limit, not a SQLite column limit.
The dataset descriptor must fit 256 KiB, and generated operation source must fit its compilation limit.

Choose **Change field type or requirement** to review supported conversions on generated Collections.
Text-to-number conversions must preserve the original value. Conflicting values stop preparation instead of losing information.
Fix those records and prepare again. Required fields must have values; newly added required fields need a default.
For fields governed by custom rules, the error names the affected actions and source file.
Choose **Review source change** to review the corresponding rule and schema edits.

For custom schema or rule changes, prepare the new dataset descriptor and a migration SQL file:

```sh
dohc dataset prepareMigration '{"workspaceId":"WORKSPACE_ID","datasetPath":"fundraiser/dataset.json","migrationPath":"fundraiser/migration.sql"}'
```

Preparation runs the migration against a saved copy and validates its schema and constraints.
Review the captured source, migration SQL, and each changed record's before and after values.
The returned `candidate.preview.firstPage` contains the first page. Use its `nextCursor` to read subsequent pages:

```sh
dohc dataset migrationPreviewPage '{"workspaceId":"WORKSPACE_ID","preparationId":"PREPARATION_ID","after":"NEXT_CURSOR","limit":100}'
```

Approve the reviewed result using the returned hashes, or discard it:

```sh
dohc dataset approveMigration '{"workspaceId":"WORKSPACE_ID","preparationId":"PREPARATION_ID","revisionSha256":"REVISION_SHA256","approvalDigest":"APPROVAL_DIGEST"}'
dohc dataset discardMigration '{"workspaceId":"WORKSPACE_ID","preparationId":"PREPARATION_ID"}'
```

Approval applies the exact reviewed checkpoint; it does not rerun the SQL.
The change is applied when `approveMigration` returns `kind: "migrated"` with the new `revision`.
Prepare a new review if the data changes, access changes, or the review expires.
Reviews expire after ten minutes. Each dataset can retain one review, with at most four reviews per host.
Rows above 128 KiB or encoded changes above 256 KiB refuse preparation without truncation.
Checkpoint and report storage must each fit the dataset capacity. See the [migration limits](../../packages/app-backend-runtime/README.md#approved-schema-transitions).

Changes limited to display names or source locations keep existing shared apps and collaborator access working.
Changes to executable rules, field structure, or permissions need renewed app and collaborator approval.
Review the affected access before using those apps or grants again.

## Reverse a saved change

Open **History**, expand a **Fields and rules** entry, then choose **Compare change**.
Compare the saved fields, actions, schema, and operation source before and after that change.
The source paths and SHA-256 hashes identify the approved bytes, even if workspace files have since changed.
Choose **Open current rules file** or **Open current schema file** to open its workspace source.
Use that file's History to inspect its file changes. Restoring a file does not activate Collection rules or permissions.

Choose **Review reversal** to prepare a new revision against the current records.
The reversal targets the selected change and preserves unrelated later names, rules, records, and current access.
If the same rules or names changed again, resolve the conflict before approving.
For other structural changes, use **Fields and names** or **Review source migration**. dohc cannot reverse arbitrary SQL automatically.
Review the resulting change, then choose **Approve change**.
If records changed after preparation, prepare a new review. Accepted registrations are never replaced with an older database copy.

Agents use the same immutable source and review path:

```sh
dohc dataset historyRevision '{"workspaceId":"WORKSPACE_ID","datasetPath":"fundraiser/dataset.json","revisionSha256":"SAVED_REVISION_SHA256"}'
dohc dataset prepareHistoryRestore '{"workspaceId":"WORKSPACE_ID","datasetPath":"fundraiser/dataset.json","revision":3,"revisionSha256":"CURRENT_REVISION_SHA256","targetRevisionSha256":"BEFORE_REVISION_SHA256","changedRevisionSha256":"AFTER_REVISION_SHA256"}'
```

Take the before and after hashes from the selected history entry. Approve through `dataset approveMigration` as above.
It returns `kind: "migrated"` with the reversal's new `revision`.

### Undo the latest change, records included

Until a record is saved after the latest **Fields and rules** change, **Review reversal** on that change undoes it completely.
The rules it replaced come back, and so do the records exactly as they were just before it, including values its migration converted, cleared, or removed.
The review says **Undo Collection change**, and only the Owner can approve it.
After the first record is saved, the change can no longer be undone this way. **Review reversal** then prepares a reversal against the current records, as above.
An undo leaves workspace rule files as they are.

To undo an app update that migrated its Collection, undo the Collection change first. Then, in the app's **Earlier versions**, choose **Review** on the version saved before the update and approve it.
It runs on the restored records. Through the CLI, prepare the undo with `dataset prepareHistoryRestore`, approve it with `dataset approveMigration`, then restore the earlier version in dohc. The CLI restores a version only when it reaches no more than the current approval, and an undone change gives the list different rules.

### Restore one field after saving more records

On desktop, open a private local list’s **History**. Expand the latest **Fields and rules** entry and choose **Compare change**, then **Review reversal**.
If that change removed a single optional field, you may see **Restore Delivery** (or the name of your field).
Check the saved values beside the current record names before choosing **Restore Delivery**.
Later edits stay in place. Records added after removal get a blank field, and deleted records stay deleted.
If someone saves a record during review, open History again for a fresh preview.

This review is available to the owner on Main for lists with generated rules, no other versions or drafts, and no grants, connected apps or forms.
The field must belong only to owner actions. Required fields, unique fields, fields with defaults and lists with attachments or relations do not qualify.
The desktop checks the saved records and their IDs before offering a preview. Restoring the field leaves workspace rule files unchanged.
The CLI, agents and Undo notices cannot request this field recovery.

## Archive or delete a Collection

Archive a Collection to stop its operations while retaining its records. Restore it to resume under its existing rules.
Withdrawing an app leaves its dataset intact.

Before permanent deletion, export a private recovery archive and review every affected app in the deletion preview.
Permanent deletion removes the dataset's private data and cannot be undone on that host.
The host retains a deletion record that prevents restoring the same dataset identity there.
An archive can preserve a separate copy for recovery on clean host storage, subject to the recovery requirements below.

## Export and recover

Use **Import or export CSV** for tabular interchange. CSV import invokes the approved create operation for each row.
The saved retry report preserves row identities across interruptions. Each row commits separately.
Spreadsheet-safe CSV export escapes formula-like text and includes only the read operation's declared fields.

Use a private recovery archive to retain data, files, source, history, and retry credentials:

```sh
dohc dataset export '{"workspaceId":"WORKSPACE_ID","datasetPath":"fundraiser/dataset.json","savePath":"C:/Backups/fundraiser.dohc-recovery"}'
```

The destination directory must exist. Existing files require explicit `overwrite:true`.
Protect the archive as private data. Its integrity checks detect corruption; they do not encrypt it.
Quota exhaustion refuses further writes. Exporting an archive does not release storage.
Do not replace an authority that has accepted newer writes with an older archive.
Restore to clean local host storage with the same workspace identity and no existing copy of that Collection.
Do not create an empty Collection first. Recovery refuses every existing dataset, including an inactive or transferred copy.
The target must also have no permanent-deletion record for this dataset. Removing those records is not a supported recovery procedure.

Ask your agent to restore the archive, or prepare it through the CLI:

```sh
dohc dataset prepareRecovery '{"workspaceId":"WORKSPACE_ID","sourcePath":"C:/Backups/fundraiser.dohc-recovery"}'
```

Preparation validates the archive, rules, history, files, and workspace identity. It does not create an active Collection.
Review the returned `recovery`, then stop the old host for this dataset.
Do not restart that old host after recovery.

Submit the returned identity fields without changing them:

```sh
dohc dataset claimRecovery '{"workspaceId":"WORKSPACE_ID","transferId":"TRANSFER_ID","manifestSha256":"MANIFEST_SHA256","sourceCursor":{"workspaceId":"WORKSPACE_ID","datasetId":"DATASET_ID","hostEpoch":"SOURCE_EPOCH","approvedRevisionHash":"REVISION_SHA256","revision":42,"digest":"SOURCE_DIGEST"},"oldHostStopped":true}'
```

The restored Collection retains records, attachments, approved rules, history, and retry receipts.
Recovery restores missing source files without replacing existing files. The result includes its datasetPath.
If source restoration fails, the data stays restored. The result reports sourceError and a null datasetPath.
It receives a new host epoch. Saved sharing grants remain inactive; review and approve access again.
A failed claim can retry with the same identity fields, including after restarting dohc.
Before claiming, cancel with `dataset discardRecovery` and the returned `transferId`.

To recover onto a clean server, restore in a workspace that does not sync, then start syncing it.
dohc stops changes on this computer before the server accepts the Collection. The transfer keeps attachments and retry receipts.
The shared target must have neither an existing copy nor a permanent-deletion record for this dataset.
Recovery never promotes a downloaded replica or replaces a running shared authority.

See [server recovery](self-host-recovery.md) for whole-service restoration.

## Using PowerShell

The examples use POSIX shell quoting. In PowerShell, pipe JSON to `-` so `dohc.cmd` keeps the quotes intact.

```powershell
'{"workspaceId":"WORKSPACE_ID"}' | dohc dataset list -
```

In Windows PowerShell 5.1, first run `$OutputEncoding = [System.Text.UTF8Encoding]::new($false)` to preserve non-ASCII text.
