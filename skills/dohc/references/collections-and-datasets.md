# Collections and datasets

## Document Collections (`collection.yaml`)

Put `collection.yaml` in a folder to make it a Document Collection. `fields` is a YAML mapping keyed by field name, not a list. `select` and `multi-select` `options` are plain strings:

```yaml
version: 1
name: Kyoto Activities
fields:
  Day:
    type: number
  Status:
    type: select
    options:
      - Idea
      - Booked
      - Done
  Cost:
    type: number
```

Supported field types: `text`, `number`, `checkbox`, `date`, `select`, `multi-select`, `person`, `relation`, `url`, `button`.

Create records with `dohc_create_record` (pass `collectionPath`, `name`, optional `fields`). Update fields with `dohc_set_record_fields` (`recordPath`, `fields`). Query records with `dohc_query_collection`.

## Data Collections (`dataset.json`)

A Data Collection keeps its records in a dataset. Every Data Collection is defined by `dataset.json`, a SQLite schema (`schema.sql`), and operations source (`operations.js` or `backend.ts`).

### Choosing between `create`, `prepare` + `approve`, and `app stage`

- **Generated CRUD Collection**: Call `dohc_dataset` with `{ request: { action: "create", workspaceId, definition } }`, where `definition` is a `dataset.json` descriptor object (`formatVersion: 1` or `2`, `name`, `schemaPath`, `operationsPath`, `tables`, `operations`, plus `datasetId` for `formatVersion: 1`). dohc generates `dataset.json`, `schema.sql`, and `operations.js` and approves revision 1 in one step. Generated operations reject unknown keys with `invalid_input` and use these exact input shapes (keyed by field UUIDs from `describe`):
  - `read`: `{}` (all fields optional: `limit` 1–100 default 50, `after: { id, value } | null`, `search`, `filters: [{ fieldId, value }]` up to 20 AND-combined, `sort: { fieldId, direction: "asc" | "desc" }`, `range: { fieldId, start, end }`, `group: { fieldId, value }`; for distinct groups pass `groupBy: fieldId` with an explicit `limit` of 1–8, optional `groupAfter: { value }` only with `groupBy`, and no `after` or `sort`).
  - `create`: `{ values: { "<fieldId>": value } }`.
  - `edit`: `{ id, expectedVersion, values: { "<fieldId>": value } }` (`expectedVersion` is `row.version` from `read`).
  - `delete`: `{ id, expectedVersion }` (no `values`).
  - To add, change, or delete more than a few records, use `invokeMany` with one row per record instead of calling `invoke` or `dohc_call` for each.
- **Custom business rules (`backend.ts` or `operations.js`)**: Write `dataset.json`, `schema.sql`, and `backend.ts` with `dohc_write_file`, then call `prepare` followed by `approve`. Declare the plain `read`, `create`, `edit`, and `delete` operations too and leave them out of `backend.ts`: dohc adds its generated code for each one, with the input shapes above. Their table needs `"_record_version" INTEGER NOT NULL DEFAULT 1` in `schema.sql`. Set `"reversible": true` on such an `edit` so people can undo it. Write only the `"action"` operations and those that need their own rules.
- **Table view needs a read**: dohc's desktop table view opens a table only through a `kind: "read"` operation on that table that takes the generated `read` input above and returns `{ rows: [{ id, version, values: { "<fieldId>": value } }], nextCursor: { id, value } | null }`, or `{ groupBy, groups, nextGroupCursor: { value } | null }` when the input has `groupBy`. A table with only `"action"` operations can't be browsed, even by its owner. Declare one such read per table the owner should browse (`access: "owner"` is fine), and dohc writes its code unless you do. `prepare`, `prepareMigration`, and `create` return `warnings` naming each table without a read.
- **App + Collection created or changed together**: Use `dohc_publish_app` `stage` to save the Collection changes and the local app as one review. The person approves it in dohc under App access, because it creates or changes a Collection. Staging activates only the local app and does not update live share-link publications; share-link apps still require `prepare` + `approve`.

### Read and change records by name

In a workspace you own, use `dohc_call`, or `dohc dataset call '<JSON>'` with a `workspaceId`. It takes operation and field names, and runs under the rules approved at that moment, so skip `describe`:

```json
{ "datasetPath": "tasks/dataset.json", "operation": "listTasks", "input": { "filters": [{ "field": "Status", "value": "Open" }] } }
{ "datasetPath": "tasks/dataset.json", "operation": "createTask", "input": { "values": { "Title": "Ship it" } }, "idempotencyKey": "<new key>" }
{ "datasetPath": "tasks/dataset.json", "operation": "editTask", "input": { "id": "ID", "expectedVersion": 1, "values": { "Status": "Done" } }, "idempotencyKey": "<another new key>" }
```

- If you don't know a name, call with your best guess. A wrong operation name changes nothing, and the answer lists the ones there are. So does a wrong field or value where dohc wrote the operation, with what it takes.
- An operation someone wrote in `backend.ts` or `operations.js` gets `input` unchanged, and a guess may save. Read its code first.
- Generated operations take the input shapes above with `field` in place of `fieldId` and field names as the keys of `values`, and answer the same way. In a Collection whose code adds operations with a loop, a spread or `Object.assign`, they take field IDs. `limit` is 1 to 100, and `after` takes the `nextCursor` of the page before.
- `id` and `expectedVersion` are a read row's `id` and `version`.
- Every change needs a new `idempotencyKey`, never used before, such as a short name and random characters. If no answer comes, send the same call with the same key and `expectedDatasetId`, and it saves once. If that is refused, read the records before you use a new key.
- `replayed: true` means an earlier call with that key saved the change, and this one changed nothing.
- `refused` with the code `needs_approval` means dohc asks a person about this call in its window. Tell them what it will do, and don't look for another way to make the change. Send the same call with the same key to hear the answer. `declined` means they said no.
- `expectedDatasetId` refuses a call when another Collection now has that path.

### Exact `dataset.json` rules

Every violation fails validation (for full slug-based `formatVersion: 2` details, see `docs/reference/app-kit.md`):

- `formatVersion` may be `1` (explicit UUIDs for `datasetId`, `tableId`, `fieldId`, and `operationId`) or `2` (`datasetId` is still required in authored `dataset.json` files, while `tableId`, `fieldId`, and `operationId` may be omitted and are derived deterministically via UUIDv5 from `datasetId`, `sqlName`, `sqlColumn`, and operation `name`; only `dohc_dataset` `create` generates a missing `datasetId`).
- In `formatVersion: 1`, `datasetId`, every `tableId`, every `fieldId`, and every `operationId` must be valid UUIDs and globally unique across the entire definition.
- `schemaPath` ends in `.sql` and `operationsPath` ends in `.js` or `.ts`. In `formatVersion: 1` and `dohc_dataset` `create`, both are workspace-relative; in authored `formatVersion: 2` descriptors they resolve relative to `dataset.json` (defaulting to `"schema.sql"` and `"operations.js"`).
- Each table has `name`, `sqlName`, `primaryKey`, and `fields` (plus `tableId` in v1). `primaryKey` must match a column field's `sqlColumn` whose `type` is `"text"` or `"number"`, with `required: true`, `unique: true`, and no `default`.
- Optional `"generated": "record-id"` is valid only on the primary key field when `type: "text"`, `required: true`, `unique: true`, and no `default`.
- Column field types: `text`, `number`, `checkbox`, `date`, `select`, `multi-select`, `url`, `attachment`, `relation`, `vector` (plus `button` fields which have only `{ fieldId?, name, type: "button" }`).
- A `vector` field needs `dimensions` (1 to 4096) and can't be required, unique, the primary key, or have a default. Create and edit operations write it as an array of exactly that many numbers; no read operation may list it. Add one in the Collection's definition: the Fields dialog doesn't add or change vectors.
- `select` and `multi-select` require non-empty unique `options: string[]`. Other field types must omit `options`.
- Each operation has `name`, `label`, `tableId` (or `table` in v2), `kind` (`"read" | "create" | "edit" | "delete" | "action"`), `access` (`"link" | "helper" | "owner" | "webhook"`), `readOnly`, and `fieldIds` (or `fields` in v2). Only a writable `"action"` can have `"webhook"` access, and only the owner and that action's incoming webhooks run it.
- `readOnly` must be `true` when `kind === "read"`, and `false` when `kind` is `"create"`, `"edit"`, or `"delete"`. `"action"` may be either.
- `needsApproval: true` on a writable `"action"` with `"owner"` access and no `profile` makes a person approve each call in dohc. Use it for an action that is hard to take back. Afterwards only a person can change that Collection's rules or delete it, so propose rules changes with `dohc_dataset` and the action `askToApply`.
- `kind === "delete"` must have `fieldIds: []`.
- `kind === "create"` must NOT list a `generated: "record-id"` field in `fieldIds`.
- `kind === "edit"` must NOT list the table's `primaryKey` field in `fieldIds`.
- Every field referenced by an operation must belong to a column field (not a button) on the operation's table.
- Row rules keep each person's records separate. Add `rowFilter: { field, equals }` to a `read`, `edit`, or `delete`, or `rowStamp: { field, value }` to a `create` (`fieldId` instead of `field` in v1). The value is `"caller.id"` (a signed-in person's account or an app user's sign-in) or `"caller.grantId"` (the share the caller came through, shared by every visitor of one link). The field must be an optional `text` column of the same table and not the primary key. A create must not list the field it stamps, and only `access: "owner"` creates and edits may list a field any rule uses. The owner and automations reach every record and stamp `null`. A link visitor without a sign-in gets `sign_in_required`; another person's record gets `not_found`. On a share link, offer sign-in with `useAppUser()` from `dohc/app` (`{ user, canSignIn, signIn, signOut }`; call `signIn()` from a click). One sign-in covers the apps on that link. Rules need generated operations: no custom source and no `"action"` operations.

### Custom operations (`backend.ts` / `operations.js`)

Operations run synchronously inside an isolated QuickJS sandbox with no `import`, `require`, network, or filesystem access. Assign functions to `globalThis.operations`:

```ts
globalThis.operations = {
  bookSeat(ctx, input) {
    const seats = Number(input?.seats ?? 1);
    if (!Number.isInteger(seats) || seats < 1) {
      ctx.refuse("invalid_seats", "Choose at least 1 seat.");
    }
    const taken = Number(ctx.db.query("SELECT COALESCE(SUM(seats), 0) AS n FROM bookings")[0]?.n ?? 0);
    if (taken + seats > 8) {
      ctx.refuse("workshop_full", "All 8 seats are taken.");
    }
    ctx.db.execute(
      "INSERT INTO bookings(id, name, seats) VALUES(?, ?, ?)",
      [ctx.requestId, String(input?.name ?? ""), seats],
    );
    return { id: ctx.requestId, seats };
  },
};
```

- dohc approves and runs your source with its code for left-out operations added at the end. An operation you write always runs instead of dohc's. Name each one in the object you set `globalThis.operations` to. When a spread or a loop hides names, dohc adds nothing for an operation your code mentions, and calling one you left out fails.
- When an action changes a row that a generated edit or delete can change too, add `_record_version = _record_version + 1` to its `UPDATE`, so an edit from an older read is refused as `stale_record`.
- `ctx.db.query(sql, params)` returns rows; `ctx.db.execute(sql, params)` returns `{ changes }`. Parameters are strings, finite numbers, or `null`, up to 256 KiB as JSON per statement. Another type is refused as `invalid_input`.
- Pass a list as JSON text and read it with `json_each(?)`. SQL the operation can't use is refused as `sql_not_allowed`, naming the table or function.
- `ctx.refuse(code, message)` rolls back the transaction and returns a structured refusal (`code` matches `/^[a-z][a-z0-9_]{0,63}$/`).
- `ctx.caller.kind` is `"owner"`, `"named"`, `"link"`, `"automation"`, or `"webhook"` (with `webhookId`). A `"link"` caller has `grantId`, the link's ID. The owner copies it from Share → Link settings (**…**) → Connect → **Copy link ID**; `dohc_publish_app` `createLink` returns it too.
- `ctx.localDate(timeZone)` returns today's `YYYY-MM-DD` at `ctx.nowMs` in a zone name such as `Asia/Singapore`. The caller picks the zone, so use it for calendar checks, never access.
- `ctx.sha256(text)` returns 64 lowercase hex characters. Use it instead of writing a hash in JavaScript, such as for duplicate keys. The app needs `"version": 5`, and a self-hosted server must be updated first, or the operation fails there.
- `ctx.search.fts(table, query, { columns, limit, prefix })` returns `[{ id, score }]`, best first, matching every word in the table's text columns, ignoring case and accents. Read-only operations only; at most 256 characters, 16 words, and 100 results (20 by default). Search syntax counts as plain words. The Collection's search box doesn't use it.
- `ctx.search.vector(table, column, vector, { limit })` returns `[{ id, score }]`, most similar first by cosine, from a vector field's SQL column. The search vector has the field's length. `ctx.search.hybrid(table, { query, column, vector, limit, columns, prefix })` ranks with both searches and fuses the ranks. dohc stores no embedding model: the app or agent computes vectors and writes them.
- Operations read and write only their own Collection's tables. No `ATTACH`, `PRAGMA`, schema changes, `load_extension`, `readfile`, `writefile`, `edit`, or `fts3_tokenizer`. `ctx.db.query` only reads.
- Name rows by the table's primary key, not `rowid` (allowed only when the key is an `INTEGER PRIMARY KEY` that aliases `rowid`). Use `execute`'s `{ changes }`, not `changes()`, `total_changes()`, or `last_insert_rowid()`.
- Default limits per call: 64 KiB input, 256 KiB result, 1,000 rows and 256 KiB per query, 128 statements, 128 parameters per statement, 24 MiB memory, and 1 s for the operation's code. Size and count refusals name the limit, its unit, and the actual usage; time and memory refusals name the limit.
- Put heavy calculation, such as simulations, optimizers, and large file parsing, in the app's own window, where it can run 10 to 80 times faster, and use operations to read and save data. An operation can't verify numbers the app sends, so recompute any it must trust. Automations and direct calls have no window, so keep what they need in the operation.

### Follow a link from chat

On a received canvas, `dohc_links_work` resolves only available file widgets and granted list widgets. For a granted list, use `dohc_collection_access` with `action: "describe"` and its `datasetId`, then `action: "invoke"` with the same ID, a granted operation, revision, revisionSha256, input and a stable idempotencyKey. The CLI takes the same fields with `workspaceId` for `dohc dataset describe` and `dohc dataset invoke`. Only Edit can change records, and only through granted operations. The relay records the recipient account.

In a home, pass the 43 characters inside `@[work:REF]` to `dohc_links_work` as `{ "references": ["REF"] }`, or run `dohc links work --json -- REF`. Read each `links[].open` in order. Only apps, Data Collections and their records resolve. An app's folder is in `open.path`. A Data Collection opens by `datasetPath`, `datasetId` and `tableId`. A record also has a `recordId`.

`open: null` means the lookup has no target to show. It hides paths even for existing Markdown pages. Never guess a path or use `dohc_link` or `dohc chat link` to test candidates. Both can create links. Use a separately supplied exact path for that page only if authorized. If the source is unclear, ask in the original thread before changing anything that depends on it.

To edit a linked Data Collection record, verify the row first.

1. Use `describe` with `open.datasetPath` and `expectedDatasetId` set to the returned `datasetId`. Carry both into each invocation.
2. Find the matching table and its approved read operation. Filter on the primary key with the exact `recordId`. The text `"007"` and the number `7` identify different records. Check that exactly one row matches and its ID has the same type and value. Stop if you can't verify it.
3. Change only the requested fields. For a generated edit, pass the row's current `version` as `expectedVersion`. On conflict, read again, preserve unrelated changes and ask before replacing a competing choice. Confirm the result with a fresh read.

To link back, give `dohc_link` the Collection folder as `path`, plus `tableId` and `recordId`. Include its `link` in your message. A link carries no permissions or snapshot of the row.

### `dohc_dataset` action cheat sheet

Pass `{ request: { action, ... } }` to `dohc_dataset`. To read or change records, use `dohc_call` instead of `describe` and `invoke`. Through MCP, leave out `workspaceId` and dohc fills in the workspace the server serves. `expectedDatasetId` (the `datasetId` from `describe`) refuses a request when the path now names another Collection.

| Action | Required fields | Notes |
| --- | --- | --- |
| `list` | `workspaceId` | Returns approved Collections with `datasetPath`, `revision`, `revisionSha256`. |
| `describe` | `workspaceId`, `datasetPath` | Returns tables, fields, operations, `revision`, `revisionSha256`. |
| `permissions` | `workspaceId`, `datasetPath` | Returns `place` (`{ kind: "here" }` on this computer or `{ kind: "server", host }` on the workspace's server), `rules`, collaborator grants, app bindings, `boundApps` with `scope` (`"local"`, `"link"`, `"workspace"`, `"owner"`, or `"form"` for a form published from a List kept on this computer) and drift `status` (`"compatible"`, `"needs-refresh"`, `"incompatible"`) and `reasons`, and `boundAppsIncomplete: true` if discovery failed or results are paginated (do not treat omitted `boundApps` as a complete check when `boundAppsIncomplete` is set). |
| `create` | `workspaceId`, `definition` | Writes generated files and approves revision 1. |
| `prepare` | `workspaceId`, `descriptorPath` | Captures edited `dataset.json`, `schemaPath`, `operationsPath`. Returns `preparationId` and `revision.revisionSha256`. |
| `approve` | `workspaceId`, `preparationId`, `revisionSha256` | Approves a preparation. Do not pass `datasetPath` or `sourceDigest`. |
| `invoke` | `workspaceId`, `datasetPath`, `operationId`, `revision`, `revisionSha256`, `input`, `idempotencyKey` | Runs an approved operation and returns `revision`, `replayed`, and `place` (`{ kind: "here" }` or `{ kind: "server", host }`). Check the operation's `readOnly` flag in `describe` to distinguish reads from writes: when `place.kind === "server"`, writes (`readOnly: false`) run directly on `place.host` and fail offline rather than queuing, so a successful write proves `revision` committed on that server. When `copy` (`offline`, `savedAtMs`, `host`) is present, the read ran on a local replica or saved copy; direct relay reads omit `copy`. Use a fresh `idempotencyKey` per intended write; reuse the same key and input to retry an uncertain write. |
| `invokeMany` | `workspaceId`, `datasetPath`, `operationId`, `revision`, `revisionSha256`, `rows` | Owner only. Runs one create, edit, or delete operation on up to 500 records in one call. `rows` is `[{ input, idempotencyKey }]`: `input` is what `invoke` takes, and every row needs its own key. The answer's `rows` match by position. `saved` changed the record. `refused` and `failed` did not, and `message` says why. `uncertain` may be saved. Send `not_run` and `uncertain` rows again with the same keys until none are left: a call stops after about a second of work, and a saved row is never saved twice. `not_run` only means this call did not reach the row. Stop and read `message` when calls answer `failed` without saving anything. If the call itself fails, send all of its rows again the same way. |
| `prepareSchemaChange` | `workspaceId`, `datasetPath`, `revision`, `revisionSha256`, `change` | `change.kind`: `addField`, `renameField`, `changeField`, `renameTable`, `renameCollection`, `addButton`. Required `addField` needs `default`. Returns `boundApps` and, if checks were incomplete or paginated, `boundAppsIncomplete: true`. |
| `prepareMigration` | `workspaceId`, `datasetPath`, `migrationPath` | Prepares edited source + SQL migration file for custom Collections. Pass `migrationPath: null` when only operations or metadata changed without schema SQL edits. Returns `boundApps` and, if checks were incomplete or paginated, `boundAppsIncomplete: true`. |
| `prepareRelationChoices` | `workspaceId`, `datasetPath`, `revision`, `revisionSha256`, `tableId`, `fieldId`, `labelFieldId` | Adds a public read operation returning only key + `labelFieldId` for a relation field. Returns `boundApps` and, if checks were incomplete or paginated, `boundAppsIncomplete: true`. |
| `approveMigration` | `workspaceId`, `preparationId`, `revisionSha256`, `approvalDigest` | Applies a prepared schema change, migration, or relation choices. Do not pass `datasetPath`. |
| `createForm` | `workspaceId`, `datasetPath`, `revision`, `revisionSha256`, `tableId`, `createOperationId`, `appRoot`, `fieldIds` | Optional `title`, `relationChoices: [{ fieldId, operationId, labelFieldId }]`. Generated `app.publish.json` omits `revision` and `revisionSha256` so re-preparing picks up later approved revisions automatically. |
| `types` | `workspaceId`, `datasetPath` | Writes a `.d.ts` file under `.dohc/types/` with TypeScript types for the approved tables and operations, and returns its workspace-relative `path`. An app imports that file with `import type`, using a path relative to the importing source file. |
| `sql` | `workspaceId`, `datasetPath`, `sql` | Owner only. Runs one read-only SQL query under the SQLite authorizer, or `EXPLAIN QUERY PLAN` with `explain: true`. |
| `trace` | `workspaceId`, `datasetPath` | Lists recent in-memory operation timings and SQL metrics. A failed entry's `diagnostic` is what the operation's code threw. |
| `history`, `historyRevision` | `workspaceId`, `datasetPath`; `revisionSha256` for `historyRevision` | `history` queries the Collection's authority directly and returns `headRevision`, `place`, record edits, and schema and rule revisions. Pass `limit: 1` when `place.kind === "server"` to confirm the server's latest revision. `historyRevision` reads one revision's saved source. |
| `watch` | `workspaceId`, `datasetPath` | Waits up to 25 seconds for the next change, or answers at once with changes after `afterRevision`, such as `headRevision` from `history`. Returns `changes` oldest first, each with its operation, and who made it (`actor`) and the tables it changed (`tableIds`, not from the workspace's server) when known, and the `afterRevision` to pass next. No `changes` means none came: call it again. To wait longer, run `dohc dataset watch` in the background: it prints one line of JSON for each batch until stopped, or ends at the first changes with `--once`. |
| `prepareHistoryRestore` | `workspaceId`, `datasetPath`, `revision`, `revisionSha256`, `targetRevisionSha256`, `changedRevisionSha256` | Prepares a reviewed forward change back to a past revision against current records, keeping current access. Apply it with `approveMigration`. Restoring source files alone never activates rules. |
| `approval`, `confirmApproval` | `workspaceId`, `datasetPath`; `revisionSha256` for `confirmApproval` | `approval` says who approved the rules the Collection runs. When `needsOwnerConfirmation` is true, the Admin who approved them no longer is one: `confirmApproval` with that `revisionSha256` records the Owner as their approver without changing the rules. |
| `export` | `workspaceId`, `datasetPath`, `savePath` | Streams a private recovery archive, with private records, files, history, and retry credentials. `savePath` is absolute, outside the workspace, and ends in `.dohc-recovery`. |
| `prepareRecovery` | `workspaceId`, `sourcePath` | Reads an archive at `sourcePath` (relative to the MCP server folder, or absolute) and returns `recovery`. |
| `claimRecovery` | `workspaceId`, `transferId`, `manifestSha256`, `sourceCursor`, `oldHostStopped` | Copy `recovery.sourceCursor.workspaceId`, `recovery.transferId`, `recovery.manifestSha256`, and `recovery.sourceCursor` from `prepareRecovery`. Stop the old host first, then pass `oldHostStopped: true`. |
| `discardRecovery` | `workspaceId`, `transferId` | Cancels a prepared recovery before it installs. Copy `recovery.transferId` from `prepareRecovery`. |
