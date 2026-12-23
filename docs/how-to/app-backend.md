# Build an app connected to a Collection

A Collection stores the records in a list on your canvas. Forms, apps and tables can all use the same records. In [Fundraiser](../../examples/fundraiser/README.md), each signup reserves a place on the organizer's list.

Start with a signup form in the desktop app. No code or server needed. If you already have a list, you can [connect a custom app](#connect-a-custom-app), [restrict each person to their own records](#keep-each-persons-records-separate) or [export your data](#export-and-recover).

For the command examples, keep dohc open and run them from your workspace folder.
Find `workspaceId` in `.dohc/manifest.json`. Replace the other uppercase names with the IDs dohc returns. [Using PowerShell?](#using-powershell)

## Create the Collection first

Try a signup form for a club. You can make and use it on your computer without an account, an agent or any code.

1. Choose **+ → Table → New table**. Name the list `Club signups` and choose **Create**. If you already have a list, pick it under **+ → Table** instead.
2. On the list widget, choose **… → More → Create form**. Pick the fields to show and choose **Create form**.
3. A form widget opens beside the list. Check which fields the form can submit, then choose **Allow and open**. This runs it on your computer. Sharing takes a separate step.
4. Submit a sample name in the form. Look for that name in **Club signups**. It's a real record. To remove it, open the row's menu and choose **Delete record…**.

The table needs a create action that allows visitors without a sign-in. The form can submit only the fields you choose.
For a related-record field, first [offer choices for it](#offer-choices-for-a-related-record). Those choices also give the form a read action.

### Where the records live

- **Without a server**, Collections stay on one computer.
- **With sync**, dohc creates Collections on the server. All your computers use the same records. Pausing sync leaves them on the server. Granting access or publishing an app moves nothing.
- **Offline**, each computer keeps a copy of the records it opened. A signed-in owner with a working copy can queue additions, edits and deletions in the list. [Shared copies](#read-shared-records-offline) are read-only offline.

Changes appear immediately while they wait for server confirmation. The server checks queued changes when you reconnect. If it refuses a change, dohc explains why and shows the saved value.

When you start sync, dohc first sends this computer's Collections to the server, once each.
If a transfer fails, sync doesn't start and dohc explains why.

- Completed transfers stay on the server. This computer opens those Collections there.
- A partial transfer finishes on the same server when you open that Collection.
- The rest stay on this computer until you start sync again.
- If the server already has a Collection with the same ID, dohc keeps this computer's records and replaces nothing.

To take a Collection off the server, download its recovery export and restore it in a workspace that does not sync.
dohc refuses a restore in a workspace that syncs.
See [Export and recover](#export-and-recover).

The desktop compiles Collection actions on Windows x64, Apple silicon Macs, and Linux.
Opening or publishing an app that uses them requires Windows x64, an Apple silicon Mac running macOS 13.5 or later, or Linux x64 with Linux 5.13 or later and Landlock enabled.

## Approve and open the local app

**An app can send what it reads over the internet.**

1. Choose **+ → Apps** and select your app.
2. On the widget, choose **… → App access**.
3. Check the code in the app folder and review the lists and actions before choosing **Approve and open**.

For an app with an approved Collection, you can also use the CLI. Review the source and requested dataset operations before approving.

```sh
dohc app prepareLocal '{"workspaceId":"WORKSPACE_ID","appRoot":"fundraiser"}'
dohc app approve '{"workspaceId":"WORKSPACE_ID","approvalId":"APPROVAL_ID","candidateDigest":"CANDIDATE_DIGEST"}'
dohc app launchLocal '{"workspaceId":"WORKSPACE_ID","publicationId":"PUBLICATION_ID"}'
```

Approval grants access to the approved dataset without creating a second database.
The app is ready when `launchLocal` returns `kind: "localLaunched"` with a `url`.
This URL starts a browser session on this computer. It isn't a public share link. Keep dohc open while using it.

### Form limits

- **Fields.** A form supports several file fields and up to 128 fields in all, the same as a table.
- **Files.** Each file can be up to 100 MiB. A response can attach up to 32 files, the maximum per operation. You can offer more optional file controls but can't require more files than the operation accepts.
- **Response size.** The whole response, including file references, must fit the 64 KiB operation input limit. Long answers can reach it even if some fields are below their text limits.

The form checks the file count and response size before uploading anything.
It uploads one file at a time, each with its own retry identity. It stores the completed response before calling the create action.

When you reopen a generated form, it checks for a receipt. If the response was saved, choose **Submit another response** to start again.
If the result is uncertain, **Try again** reuses the answers and request identity to prevent duplicates.
Use separate browser profiles for private answers on a shared computer. Visitors in one profile share the same retry.

## Share the app

Configure a [self-hosted server](self-host.md) with the [app-origin and publication settings](../../services/share-web/README.md).
Enable `DOHC_RELAY_APP_PUBLICATIONS=1`.
Use the release tooling so the server includes its compiled runtime and QuickJS dependencies.

Turn on workspace sync and check the app folder for private files.
**Anyone with the returned `url` can read the shared files, even before publication. Keep it private.**
Create a view link with a fresh UUID for `NEW_UUID`. Reuse the same UUID if you retry this request.

```sh
dohc app createLink '{"workspaceId":"WORKSPACE_ID","appRoot":"fundraiser","access":"view","operationId":"NEW_UUID"}'
```

Use `shareId` and `grantId` for the next command. Review the files and requested operations before approving.

```sh
dohc app prepare '{"workspaceId":"WORKSPACE_ID","appRoot":"fundraiser","shareId":"SHARE_ID","grantId":"LINK_GRANT_ID"}'
dohc app approve '{"workspaceId":"WORKSPACE_ID","approvalId":"APPROVAL_ID","candidateDigest":"CANDIDATE_DIGEST"}'
```

Insert the returned `appQuery` just before the `#` in `url` to make the app link. The Collection is already on the workspace's server, so publishing moves nothing.
Keep the server online while friends submit.
Dataset records and uploaded files do not require ordinary file-share selectors.

To update the app, repeat `prepare` and `approve` on the same link. On the widget, use **… → Publish app → Publish changes** and confirm with **Publish**.

- The new version replaces the old one only after its Collections connect. The link never opens an app without its records.
- The share link and all earlier app links open the new version. Anyone still using the old version sees a message to reopen the share link.
- If someone shared another version after you prepared yours, approval fails. Prepare again.

To go back, open **… → Publish app → Manage publications**. Choose **Review and republish** on the earlier version. It replaces the current version the same way.

Friends open the share link and launch the app. The browser broker supplies only granted operations and files.
It does not supply owner credentials. The frontend can use ordinary networking, so review where it sends data.

Apps using a `collection-create` capability save responses as shared Markdown files.
Anyone with that share can read every response field, including fields outside `readFields`.
Use a dataset with explicitly authorized reads for private responses.

## Manage the same records

Drag a column heading to move it. Open the heading menu to fit the column to the values on screen or reset the layout.
Column order and widths stay on this device for the current view.

To find one of two people with the same name, choose **… → Search and filter**. Search for the name, then choose **Filter** and pick a field such as Role.
Choose the filter above the table to change it, or use its × to remove it. Each widget keeps its own filters.

To bring in a list from a spreadsheet, select a cell and paste the rows. In an empty list, click the table first.
The owner can check the columns, mark a heading row and review the number of records to add.
Confirm to add the rows as new records. Existing records stay as they were.
To change an editable text cell, select it, paste one value and press Enter.

On the widget, choose **… → View as** and pick **Table**, **Board** or **Calendar**.
Use **Group by** to choose a board's grouping field or **Date field** to choose a calendar's date field.
To keep a table on one canvas and a board on another, choose **+ → Board** on the second canvas and select the same list. Each widget keeps its own view.
Boards page through groups and their records. Calendars request the visible date range.
Moving a card or date invokes the permitted edit operation with the record's current version.
Read-only access cannot move records. A refused move leaves the saved record unchanged.

Generated read actions support these layouts. Custom actions must support the requested grouping or date range.
If a custom action refuses a view, update its source and review the change before reopening that view.

Use the Collection controls for permitted reads and edits, or invoke an approved operation:

```sh
dohc dataset invoke '{"workspaceId":"WORKSPACE_ID","datasetPath":"fundraiser/dataset.json","revision":1,"revisionSha256":"REVISION_SHA256","operationId":"OPERATION_ID","idempotencyKey":"REQUEST_ID","input":{}}'
dohc dataset history '{"workspaceId":"WORKSPACE_ID","datasetPath":"fundraiser/dataset.json","limit":50}'
dohc dataset permissions '{"workspaceId":"WORKSPACE_ID","datasetPath":"fundraiser/dataset.json"}'
```

Generate a fresh retry key for each intended change. After a lost response, reuse the same key and exact input.
dohc refuses changed input under the same key. A saved result cannot restore revoked access.

On a list widget, **… → More → History** shows the owner saved record operations and changes to fields or rules.
For reversible edits that qualify under the current approved rules, it also shows previous values for the operation's declared fields.
It excludes other input and result fields. If the record hasn't changed, choose **Undo edit** to restore the values shown.

Manage explicit data grants through **… → More → Manage access** or `dataset setGrant` and `dataset removeGrant`.
Source-folder access alone does not grant Collection access. An app binding and a data grant are separate permissions.

In a server-hosted workspace, an Admin can list and describe every Collection and run every read-only action without a grant, including Owner-only actions.
Their agents have the same read access. Changing records still requires a grant or a default.

Run `dohc dataset --help` to list the verbs. Run `dohc dataset <verb> --help` for a verb's fields.
The [CLI, MCP, and SDK reference](../reference/cli-mcp-sdk.md) also lists each verb's result, and shows how an app page calls an approved operation.
For React, backend hooks, UI components, and charts without vendoring `node_modules`, see the [built-in app kit reference](../reference/app-kit.md).

## Read shared records offline

As a named collaborator, open the Collection and each view or page you need while connected.
You can reopen saved pages offline on the same device.

The device saves only successful, permitted reads for that account, workspace and share.
In the background, it saves only the pages you opened. It may remove older pages to make room.
An online response doesn't confirm an offline save. If saving fails, that page won't be available offline.

Offline reads require the same action, revision, filters, and page request that the device saved.
A different search, page, or date range may require reconnecting. Offline views identify saved pages and their save time.
Connect to change records, upload files, or open attachments. Attachment bytes are not saved for collaborators.

Known revocation, changed permissions, account changes, or a narrower local share remove the affected saved pages.
A disconnected device cannot learn about remote revocation until it reconnects.
Revoking access cannot erase information that someone already downloaded outside dohc.

## Offer choices for a related record

**Anyone with the form can call the read action you choose here and read its entire output.** Choose **Review action source** and expose only public data.
Never expose a private read action as a shortcut.

Under **Public choices**, choose an approved public read action and its label for the related-record field.
The action must belong to the target table and declare only its key and label fields.
Declaring those fields doesn't filter the output.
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
- `caller.id` is a member's account, or a share-link visitor's sign-in. A visitor who hasn't signed in is refused with `sign_in_required`. The app can offer **Sign in** with [`useAppUser`](../reference/app-kit.md#who-signed-in-on-a-share-link-useappuser), and one sign-in covers the apps on that link.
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
`ctx.db.query` is read-only and returns rows. `ctx.db.execute` returns `{ changes }`.
Operations can read and write only their own Collection's tables.
They cannot attach databases, run `PRAGMA`, change the schema or call `load_extension`, `readfile`, `writefile`, `edit` or `fts3_tokenizer`.
Use the table's primary key to identify rows. Use `rowid` only if the key is an `INTEGER PRIMARY KEY` that aliases `rowid`.
Read the affected row count from `execute`'s `{ changes }`. Don't use `changes()`, `total_changes()` or `last_insert_rowid()`.

**Where to run calculations**

Run simulations, optimizers and large file parsers in the app. Long calculations can take 10 to 80 times longer in the operation's interpreter.
Use the operation to read and save data. Recalculate any value the operation must trust, such as a price or score. Agents and automations can call the operation without an app window, so keep the logic they need in the operation.

**Default limits per call**

- 64 KiB of input and a 256 KiB result
- 1,000 rows and 256 KiB per query
- 128 statements and 128 parameters per statement
- 24 MiB of memory and 1 s for the operation's code

Size and count refusals give the limit, unit and actual usage. Time and memory refusals give the limit.

Parameters must be strings, finite numbers or null. Other values cause `invalid_input` unless the operation catches the error.
One statement's parameters may use 256 KiB as JSON, so a large document fits in one write.
To pass a list, bind it as JSON text and read it with `json_each`, as in `WHERE id IN (SELECT value FROM json_each(?))`.
Disallowed SQL, such as a reference to an undeclared table, returns `sql_not_allowed` and names the table or function.

**Caller identity**

The host verifies `ctx.caller`. Check `ctx.caller.kind` to identify the caller.

- `owner` is the owner.
- `named` is someone who received access from the owner.
- `link` is someone with a share link.
- `automation` is an automation on the Collection.
- `webhook` is an incoming webhook.

A webhook caller has `webhookId`. It can run only an action with `access` set to `"webhook"`.
The JSON body of the POST request becomes the input. Anyone with the webhook address can send that body.
No app, grant, link or folder default can run such an action.

A link caller has `grantId`, the link's ID. The owner can find it under **dohc → Settings → Sync and sharing → Sharing**. Expand the folder under **Shared by me**, choose **Open Share…**, then **Link options → Copy link ID**.

An automation caller has `automationId`, such as `collection:Invoices#mark-paid`.
Owner-only operations refuse it.

**Undo and retries**

An action can declare its reverse with `"reversedBy": "<action name>"` in the dataset descriptor.
It must then return `{ undo }` with up to 16 KB of input for the reverse.
Without it, the host refuses to commit the result. Undo for an automation run calls the reverse with that input.
An action can also declare a `contract`, the input it takes and the result it returns, so apps get exact types. See [typed actions](../reference/app-kit.md#typed-actions).
`ctx.requestId` identifies the request. It and the operation context stay stable during host retries.
A generated Collection names each new record by `ctx.requestId`, so with no sort, records list in the order they were added.
If the clock steps back while the host restarts, a newer record can list before an older one.

**Dates**

`ctx.localDate(timeZone)` returns the date at `ctx.nowMs` as `YYYY-MM-DD` in a named time zone such as `Asia/Singapore`.
Use it for "today" checks, such as refusing an entry dated in the future.
The app passes the person's zone in its input. A frontend reads it with `Intl.DateTimeFormat().resolvedOptions().timeZone`.
The caller chooses the zone, so never use the date for access. It is always a date that is today somewhere on Earth at `ctx.nowMs`.
A zone that isn't a time zone name is refused as `invalid_input`, unless the operation catches the error.
Automations don't have `ctx.localDate`. They use `ctx.today()`.

**Find duplicates**

`ctx.sha256(text)` returns the SHA-256 hash of the text's UTF-8 bytes as 64 lowercase hexadecimal characters. You can use it to spot duplicate entries. Never use it to store passwords.

- The text has the same byte limit as one statement's parameters. A lone surrogate, such as half of a broken emoji, counts as its own three bytes. `TextEncoder` would replace it.
- This function requires [app level 5](../reference/workspace-file-versions.md#app-level). Automations can't use it.
- Update your self-hosted server before publishing. The server doesn't check the app level, so calls that use this function fail on older servers.

**Search**

`ctx.search.fts(table, query, options)` finds words in text columns and returns `[{ id, score }]`, best match first. `id` is the record's primary key.

- Use it only in read-only operations on tables with a single-column primary key. It searches all text columns except the primary key, or just those in `options.columns`.
- Every word must match. Case and accents don't matter, so `cafe` finds `Café`. Use `options.prefix: true` to match words starting with each search term.
- `options.limit` returns 1 to 100 records, 20 by default.
- A query can contain up to 256 characters and 16 words. Quotes, `*`, `OR` and `NEAR` are ordinary words. A blank query returns no records.
- Languages written without spaces, such as Chinese and Japanese, match only whole runs of text.

dohc indexes each table on its first search after the Collection opens. It applies later changes at the next search.
Indexing doesn't count against the operation's time or CPU. The index stays beside the open Collection, outside its files, history and backups.

`ctx.search.vector(table, column, vector, options)` finds records whose vectors are closest to `vector` by cosine similarity. Pass the vector field's SQL column name.
The result is `[{ id, score }]`, with scores from -1 to 1.

- `vector` must contain as many numbers as the field's `dimensions`. They can't all be zero. The search skips records without a vector.
- `options.limit` returns 1 to 100 records, 20 by default.
- dohc has no embedding model. The app or agent computes vectors with any model and writes them through create and edit operations.
- JSON text storage takes about 20 bytes per number. A 128 MiB Collection holds about 4,000 vectors of 1,536 numbers. One operation's 64 KB input fits about 3,000 numbers.
- An open Collection keeps all vectors it searches in memory, up to 32 MiB. A search over that limit fails and reports the limit and size used.

`ctx.search.hybrid(table, options)` takes `query`, `column` and `vector`, plus `limit`, `columns` and `prefix` as above.
It combines the top 100 records from each search using Reciprocal Rank Fusion. Each search adds 1 / (60 + the record's rank) to the score.

The Collection's search box doesn't use these indexes. Automations don't have `ctx.search`.

**Files and failures**

`ctx.files.attach(fileId)` attaches an admitted upload to the transaction.
Only the Owner, directly or through their agent without an App, can attach someone else's upload.
Every other caller, including the Owner's App, can attach only its own uploads.
Uploads expire after a day if no write attaches them.

Other files fail with `file_not_attachable`. Omit unchanged file fields from edits. If an upload expires, upload the file again before retrying.

Use `ctx.refuse(code, message)` to roll back a business-rule failure.
Returning `{ ok: false }` counts as success and keeps preceding writes.

Backend operations have no network, filesystem, process, arbitrary dependency, or secret-store access.
They cannot send emails or payments. See [runtime limits and isolation](../../packages/app-backend-runtime/README.md).

## Connect a custom app

Put `app.publish.json` in the app folder. Declare the frontend entry, source inputs, and a `dataset` binding.
Include `"version": 5`, the current app level. See [app level](../reference/workspace-file-versions.md#app-level) for what it means.
Write entryPath, inputs, and packageMap paths relative to the app folder. Start a path with `../` to include a file beside it.
After moving or renaming a dataset folder, update its path in commands and app manifests.
An old path reports a broken reference. dohc does not rewrite app source when files move.
Already approved apps keep their ID-based grants until you withdraw or replace their publication.
The engine resolves the path to the internal dataset ID; the path grants no access.
For direct Collection access in a shared workspace, the owner must include dataset.json in the share.
Published apps keep their approved grants and do not need their audience to read dataset.json.

The binding names the workspace-relative `datasetPath` ending in `dataset.json`, the approved `revision` and `revisionSha256`, and permitted `operationIds`.
Use the [fundraiser declaration](../../examples/fundraiser/app.publish.json) as an example.
No private app database path or backend capability is declared.
Then [approve and open the app](#approve-and-open-the-local-app).

## Change fields and rules

On a list widget, use **… → Fields and names** to add a field or rename a field or the list.
Renaming keeps authored operation source intact. Adding a field does not expand public or collaborator access.
For custom operations, update their source explicitly before using a new field.
A table can have up to 128 fields. The limit covers table metadata, validation, generated controls, and operation field grants.
It is the tested limit, not a SQLite column limit.
The dataset descriptor must fit 256 KiB, and generated operation source must fit its compilation limit.

Under **Change**, choose **Edit field** to review supported conversions on generated Collections.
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

On the list widget, open **… → More → History**. Expand a change to the fields or rules, then choose **Compare change**.
Compare the saved fields, actions, schema, and operation source before and after that change.
The source paths and SHA-256 hashes identify the approved bytes, even if workspace files have since changed.
Choose **Open current rules file** or **Open current schema file** to open its workspace source.
Use **History → All changes** on the canvas to inspect that file's changes. Restoring a file does not activate Collection rules or permissions.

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

Only the owner can undo the latest field or rule change, and only until someone saves a record.
Choose **Review reversal** on that change. On a canvas, the review says **Undo list change**.
Choose **Undo change** to restore the previous rules and records exactly as they were, including converted, cleared or removed values.
Workspace rule files stay unchanged.

After the first record is saved, you can't undo the change this way. **Review reversal** then prepares a reversal against the current records, as above.

To undo an app update that migrated its Collection, undo the Collection change first. Then choose **… → App access** on the app widget. Under **Earlier versions**, choose **Review** on the version saved before the update and confirm with **Restore version**.
It runs on the restored records. Through the CLI, prepare the undo with `dataset prepareHistoryRestore`, approve it with `dataset approveMigration`, then run `app reviewReactivation` and `app approve` for the earlier version.

### Restore one field after saving more records

In a private local list, open **… → More → History**. Expand the latest change to fields or rules and choose **Compare change**, then **Review reversal**.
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

Use **… → More → Import or export CSV** for tabular interchange. CSV import invokes the approved create operation for each row.
The saved retry report preserves row identities across interruptions. Each row commits separately.
Spreadsheet-safe CSV export escapes formula-like text and includes only the read operation's declared fields.

Use a private recovery archive to keep data, files, source, history and retry credentials.
The destination directory must exist. Replacing existing files requires explicit `overwrite:true`.
Protect the archive as private data. Integrity checks detect corruption but don't encrypt it.

```sh
dohc dataset export '{"workspaceId":"WORKSPACE_ID","datasetPath":"fundraiser/dataset.json","savePath":"C:/Backups/fundraiser.dohc-recovery"}'
```

Quota exhaustion refuses further writes. Exporting an archive does not release storage.
Do not replace an authority that has accepted newer writes with an older archive.
Restore to clean local host storage with the same workspace identity.

- Do not create an empty Collection first. Recovery refuses every existing copy of the dataset, including inactive or transferred copies.
- The target must have no permanent-deletion record for this dataset. Removing those records is not a supported recovery procedure.

Prepare the private archive through the CLI.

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
