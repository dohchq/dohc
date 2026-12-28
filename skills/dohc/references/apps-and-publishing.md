# Apps and publishing

An app is a folder of web files in the workspace. When it needs structured data, it binds to approved operations on one or more Data Collections through `app.publish.json` and calls them over the `dohc-app-channel` `MessagePort`.

## Design around the main action

Reuse the person's records and bind only the operations the app needs. Give the app enough context to use it without the Room, a neighboring table or an agent. Let the layout follow the space inside its frame. For instance, a narrow seating plan can show one table and a seat picker. With room for the whole floor, show tables side by side. Keep a way to swap seats without dragging at either size.

Design the handoff separately. A host can review a printable seating plan with names and seats while payment status stays private. Omit private fields from the output. For a published app, restrict what its operations return too. Hiding fields with CSS leaves the data available.

## Building in a private Room

Use `dohc_dataset` action `create` for new lists. Set `unique` explicitly on each field and include an owner-only read. For a visitor form, `createForm` requires a link-eligible create operation. Pass a `datasetPath` ending in `/dataset.json` and an `appRoot` without spaces. Bind only submitted fields and keep private reads out. For owner-only writes, use `dohc_create_app` with an owner operation.

Verify the final source and place the app on this canvas. For a new app with no data or only lists created in this run, use `prepareLocal` then `approve` with the returned `approvalId` and `candidateDigest`. For edits, verify and save directly. Leave other access for the owner in the widget. Keep the result local. Room runs cannot stage or publish.

## `app.publish.json` format

Place `app.publish.json` inside the app folder. Modern manifests omit `inputs`, `packageMap`, `revision`, and `revisionSha256`, and reference operations by name:

```json
{
  "version": 8,
  "entryPath": "src/App.tsx",
  "dataset": {
    "kind": "dataset",
    "datasetPath": "tracker/dataset.json",
    "operations": ["listExpenses", "createExpense"],
    "fieldNames": true
  }
}
```

Rules:

- Always include `"version": 8` and `"entryPath"` (relative to the app folder, no leading `/`). `version` is the app level: the oldest dohc the app runs on. 8 is the current level. When you write or change an app's code, set `version` to 8 if it is lower, because the code may use what older levels lack. Never lower it. When dohc says an app "needs a newer version of dohc", check with `dohc_check_for_update` (`dohc update check`). If an update is available, start it with `dohc_download_update` (`dohc update download`), then check again until `status` is `"ready"` before telling the person **Restart to update** is ready; if the check or download fails, is refused, or no update is available yet, report the reason or ask the person to update dohc. Do not edit the app.
- `inputs` is optional. When omitted, dohc discovers the app folder's source files automatically. When provided, every path is relative to the app folder and must include `entryPath`.
- `packageMap` is optional and defaults to `{}`.
- `dataset.datasetPath` is relative to the workspace root and ends in `dataset.json`.
- Use either `operations: ["opName", ...]` (recommended) or `operationIds: ["<UUID>", ...]`, never both. Omit `revision` and `revisionSha256` so `prepareLocal`, `prepare`, and `stage` pin the latest approved Collection revision automatically.
- Set `"fieldNames": true` in new apps. For the operations dohc wrote, the app then sends field names and gets them back: `values: { "Amount": 4.5 }`, `field: "Amount"` in place of `fieldId` in `filters`, `sort`, `range` and `group`, and `groupBy: "Amount"`. Operations you wrote get their input unchanged. Write those as `globalThis.operations.name = ...`: if a loop, a spread or `Object.assign` adds any, or a variable is named `operations`, every operation of that Collection uses field IDs. An approved app keeps the names it was approved with after a rename. Leave the key out of a Personal app, which uses field IDs, and out of an app whose code already uses them.
- An app can bind up to 16 Collections using `datasets` instead of `dataset`: an object map `"datasets": { "<alias>": { "kind": "dataset", "datasetPath": "...", "operations": [...] } }` (call `backend.invoke` with `dataset: "<alias>"`).
- Only one of `dataset`, `datasets`, or `collection` may appear.
- For typed rows, run `dohc dataset types '{"workspaceId":"...","datasetPath":"..."}'`. It writes `.dohc/types/<name>-<datasetId>.d.ts` from the approved revision and returns the exact `path`. Import it with `import type { FieldIds, Row, Operations } from "<relative path>/.dohc/types/<name>-<datasetId>"` and run it again after each approved change. `Row` and `FieldIds` describe records by field ID, so an app with `fieldNames` declares its own row type. Give a custom `action` a `contract` in `dataset.json` to type it with `Input<"name">` and `Output<"name">`. A contract is `{ "input": type, "output": type, "checked": true }`. A type is `"string"`, `"number"`, `"boolean"`, `"unknown"`, `{ "enum": [...] }`, `{ "array": type }`, `{ "nullable": type }`, or `{ "object": { "key": type }, "optional": ["key"] }`. With `checked`, dohc refuses input and results that don't fit, so the action needs no code for that. Without it, a contract only gives types.
- For public share-link apps, list only `access: "link"` operations. Never include owner-only reads in a public app manifest.
- Don't put the app's icon, title, or summary here: `app.publish.json` refuses unknown keys. They go in the app folder's `dohc.json`, as `{ "title": "Signups", "icon": "🎟️", "summary": "Collect event RSVPs and meal choices" }` (`icon` is a single emoji; `summary` is a short single-line tagline up to 140 characters), which stays outside the app's approval unless this file lists it among its inputs.

## Built-in app kit and TypeScript/JSX

The closed app compiler bundles `.ts`, `.tsx`, `.js`, `.jsx`, and `.css` with extensionless relative imports and ships a built-in kit without needing `node_modules`:

- `react`, `react-dom`, `react-dom/client`, `react/jsx-runtime`
- `dohc/app` (backend client and hooks), `dohc/ui` (optional themed controls and formatters), `dohc/charts` (optional SVG charts)
- `dohc/icons` (a curated set of Lucide icons, such as `Plus`, `Trash2`, `Receipt`, and `Wallet`; unused icons are left out of the bundle)
- `dohc/money` (`formatCents` and `parseCents` for exact whole-cent amounts) and `dohc/csv` (`parseCsv` and formula-safe `toCsv`)

Other packages, including `lucide-react`, need their files in the app folder and a `packageMap` entry.

### Choosing styles

New apps from `dohc_create_app` start with plain React and `src/styles.css`, without importing `dohc/ui`.

- **Default to app-owned CSS.** Design the layout, palette, typography, and density around the app's job and audience, especially for public share links, full-viewport tools, workbenches, and games.
- **Opt into `dohc/ui` for quick internal utilities.** Use `dohc/ui` and `AppShell` when building a fast workspace dashboard, tracker, or list view that benefits from ready-made accessible controls.
- **Mix selectively when useful.** You can import individual controls such as `Modal` or `DateField` from `dohc/ui` without using `AppShell`. The kit places all its rules in `@layer dohc-kit`, so unlayered rules in your CSS and Tailwind utilities override them regardless of import order. Put element resets such as `button { font: inherit; color: inherit; }` in `@layer base` so they stay under kit controls. Override `--kit-*` tokens and `color-scheme` in `:root`, adding `@media (prefers-color-scheme: dark)` when your app supports both themes.

- **Tailwind CSS is built in.** Start a stylesheet with `@import "tailwindcss";` to use Tailwind 4 utilities. Write class names whole (`bg-red-500`, not `` `bg-${color}-500` ``). Customize with `@theme`, `@utility`, and `@custom-variant`; `@plugin`, `@config`, and `@source` are refused. `dark:` follows `prefers-color-scheme`. Utilities restyle `dohc/ui` controls through `className`.

### Showing changes, results, and refusals

`dohc/ui` has the three short effects dohc uses itself, with reduced motion handled. Use them instead of designing your own motion:

- Someone else changed the data: `<DataTable rows={query.data ?? []} outsideChanges={query.outsideChanges}>`, or call `playEffect(element, "changed")` on the value that differs when `query.outsideChanges.count` goes up. Send writes with `useDatasetMutation` and reads with a query hook or `client.read`, so the app's own changes stay unmarked.
- The person's action finished: `playEffect(element, "done")`.
- The person's action was refused: raise `<Field refusal={count}>`, or call `playEffect(element, "refused")`. Keep the error text.

**One rule:** only for something that really happened, on the thing it happened to. Never on load, on a timer, or to draw attention. When time alone makes something true, such as an item turning overdue while the page is open, call `playEffect(element, "changed")` yourself.

## Calling Collection operations (`dohc-app-channel`)

The host delivers one `MessagePort` to the app window on load. Wait for `{ kind: "dohc-app-channel", version: 1 }` and send `backend.invoke` messages on that port. Give each request a timeout, and refresh when the port posts `{ kind: "dataset.changed", dataset, revision }` after someone else changes the Collection:

```js
let channelPort;
const pending = new Map();
const queue = [];

function send(message, timeoutMs = 90_000) {
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    const frame = { id, ...message };
    const timer = setTimeout(() => {
      pending.delete(id);
      // Retry with the same idempotencyKey so a write that did land is not repeated.
      reject(new Error("The response is unconfirmed. Try the same request again."));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    if (channelPort) channelPort.postMessage(frame);
    else queue.push(frame);
  });
}

window.addEventListener("message", (event) => {
  if (
    channelPort ||
    event.source !== window.parent ||
    event.data?.kind !== "dohc-app-channel" ||
    event.data?.version !== 1 ||
    event.ports.length !== 1
  ) {
    return;
  }
  channelPort = event.ports[0];
  channelPort.onmessage = ({ data }) => {
    if (data?.kind === "dataset.changed") {
      refresh(data.dataset); // your function that re-reads the changed Collection
      return;
    }
    const req = pending.get(data?.id);
    if (!req) return;
    pending.delete(data.id);
    clearTimeout(req.timer);
    if (data.ok) req.resolve(data.value);
    else req.reject(new Error(data.error?.message ?? `Request failed (${data.status})`));
  };
  channelPort.start();
  while (queue.length) channelPort.postMessage(queue.shift());
});

// Single-Collection call (add `dataset: "<alias>"` for multi-Collection apps):
// const { result } = await send({
//   op: "backend.invoke",
//   operation: "listExpenses",
//   input: {},
//   idempotencyKey: crypto.randomUUID(),
// });
```

Other channel operations: `backend.upload` (`name`, `contentType`, `bytes` as a transferred `ArrayBuffer` up to 100 MiB, `idempotencyKey`), `backend.file` (`fileId`, `operation`, `input`; replies `{ file, bytes }` with `bytes` as a transferred `ArrayBuffer`), `backend.attempt` (`operation`, `request`), `host.copy` (`text`, up to 65,536 UTF-8 bytes, user-activated), `host.print` (optional `height`, 1 to 50,000 CSS pixels, user-activated), and for document-Collection share-link apps: `collection.list` and `collection.create`.

## Sandbox constraints (`window.origin === "null"`)

Every app runs in a sandboxed `srcdoc` iframe with an opaque origin (`window.origin === "null"`), without `allow-same-origin` or `allow-modals`:

- Do not read or write `sessionStorage`, `localStorage`, `indexedDB`, or `document.cookie`. They throw `SecurityError` in an opaque origin. Keep UI state in memory and persist data in Collections.
- Do not call `navigator.clipboard.writeText(...)` directly inside the app frame. Chromium logs a Permissions Policy `console.error` even inside `try/catch`, which fails `verifyFrontend`. Import `copyText(text)` from `dohc/app` (or send `host.copy` over `dohc-app-channel`) from a click or key handler.
- Do not call `window.print()` directly inside the app frame. Chromium ignores it without `allow-modals`. Import `print()` from `dohc/app` (or send `host.print` over `dohc-app-channel`) from a click or key handler. When the printable area scrolls inside a fixed-height container, expand it in `@media print` (`height: auto; overflow: visible`) and pass `{ height }` with the container's full scroll height so rows below the viewport are not clipped. For standalone offline exports, generate a Blob download via `allow-downloads`.
- From a click or key handler, call `openCollection({ table, history })` from `dohc/app` to ask the desktop to show a table beside the app. Use the stable `tableId` of a table used by one of the app's approved operations. Pass `history: true` to ask for the Collection's History, or pass `record` with a record's `id` as the app reads it, as text or a safe integer, to open that record with focus on its first field that edits. A request with both resolves to `false`. Use `client.dataset(alias).openCollection({ table, history, record })` to choose a binding when the app uses several Collections.
- The request resolves to `true` when the desktop accepts it. The window may leave the tabs as they are, for example while a dialog is open or at the tab limit. A `record` the table doesn't hold opens the table with no record. A refusal resolves to `false`, including in a browser, on a share link or phone, in the site demo, in a version preview, in a synced workspace whose server is out of reach or whose Collection's rules changed after the app was approved, during `verifyFrontend`, and on older versions of dohc. The app receives only that boolean.
- Call `requestFullscreen()` only when `document.fullscreenEnabled` is `true`, from a click or key handler. A share link allows full screen; dohc's own tab and `verifyFrontend` don't, and there it rejects and logs a Permissions Policy `console.error` that fails `verifyFrontend`. Fill the frame with CSS (`height: 100vh`).
- Give an `IntersectionObserver` an explicit `root` (`document` or the scrolling element) when it uses `rootMargin`. Without one, the opaque-origin frame ignores `rootMargin`, and content loads only once it is already visible.

## Verifying an app frontend (`dohc_publish_app` `verifyFrontend`)

`verifyFrontend` works in a workspace you own, and for a Personal app on a canvas shared with you: pass `personal: true` and its `appRoot` from `personalFolder`, on Main. A Personal app runs only your own actions. A canvas share never holds its lists' rule files, so there an app that uses a shared list fails with `collection_rules_unavailable` once the frontend compiles; go on to `prepareLocal`, then `approve` an update within its access, or say that it waits for the person in **Your apps**. Without `personal`, `appRoot` names an app in the shared folder: in a share you received, pass the app's `appRoot`; it runs at your share level against an empty copy built from the rule files in the share, never the owner's approved rules, and warns with `collection_rules_as_shared`. When the share doesn't hold those files, the frontend still compiles and verification fails with `collection_rules_not_shared`. Apps that call outside services can't be verified there. Before publishing or handing an app to a user, verify its compiled frontend inside dohc's real sandboxed document, CSP, and `dohc-app-channel` broker with `{ action: "verifyFrontend", workspaceId, appRoot }` (candidate source) or `{ action: "verifyFrontend", workspaceId, publicationId }` (active local publication). Specify exactly one of `appRoot` or `publicationId`.

- Runs completely offline against a fresh, empty ephemeral Collection database (never reads or mutates live Collection rows, uploaded files, or workspace files).
- Catches manifest/input errors, bundle compile errors, CSP violations (inline scripts, native form submission without `event.preventDefault()`), uncaught page/console errors, broken `dohc-app-channel` handshakes, malformed broker messages, and unapproved operations.
- Optional checks:
  - `expectStartupBackend`: array of `{ op?, operation?, status?, refusalCode? }` expected during startup.
  - `steps`: ordered UI checks (`{ kind: "waitFor", selector, textIncludes? }`, `{ kind: "fill", selector, value }`, `{ kind: "click", selector, expectBackend? }`).
  - `timeoutMs`: `1000`–`30000` (default `10000`).
  - `seed`: up to 50 steps that add rows to the temporary Collection before the app starts, so read-only screens have something to show. `{ kind: "invoke", dataset?, operation, input? }` runs one of the Collection's approved actions that adds or changes rows, even one the app doesn't bind. `{ kind: "record", fields }` adds a Document Collection record using any field in `collection.yaml`. A failing step stops verification with a `seed_error` diagnostic before the app starts.
  - `exampleData: true`: adds 3 made-up rows to each table through the Collection's generated add action, or 3 records to a Document Collection. A Collection with custom actions, or a table with a required file or relation field, gets none and an `example_data_skipped` warning. The owner's Preview offers the same rows under **With example data**.
- Use `dohc_test_app` for quick folder detection and entry presence checks; use `verifyFrontend` to compile and run the frontend end to end against an ephemeral Collection that starts empty unless you add `seed` or `exampleData`.
- Exercise the main action and check the visible result. For writes, check the expected backend call too. `verifyFrontend` has no viewport size setting. Report resize checks, live saves and publication separately, only when observed.

```json
{
  "request": {
    "action": "verifyFrontend",
    "workspaceId": "<workspaceId>",
    "appRoot": "apps/booking",
    "steps": [
      { "kind": "fill", "selector": "#name", "value": "Ada" },
      { "kind": "fill", "selector": "#seats", "value": "5" },
      {
        "kind": "click",
        "selector": "#submit",
        "expectBackend": { "op": "backend.invoke", "operation": "createBooking", "status": 200 }
      },
      { "kind": "waitFor", "selector": "#status", "textIncludes": "Booked" }
    ]
  }
}
```

## Local approval, staging, and launch (`dohc_publish_app`)

A person approves what an app reaches. From MCP or the CLI you can approve an app that stays within its active approval, and open a new app that uses no data. `approve` and `approveStaged` refuse these and change nothing:

- a new app that uses data
- an app that asks for another list, another action, more fields, or sign-in
- an app whose approval was removed
- an app that calls outside services, reads the work summary, or messages an agent

Run `verifyFrontend`, tell the person what the app asks for and that it waits in dohc under **App access**, then stop. Don't retry, and don't look for another way to open it. `checkLocal` later shows whether they approved it. A private Room can still open its own new app over lists its run created.

A list's changed rules don't need the person when the app's actions gained no field. An app on the owner's phone gets updates within the approval by itself, and waits with the rest otherwise.

Pass `{ request: { action, ... } }` to `dohc_publish_app`:

- **App-only local approval**:
  1. `{ action: "prepareLocal", workspaceId, appRoot }` -> returns `approvalId`, `candidateDigest`, and, for an app already approved, `change`: what the build adds to its access and drops from it. You can approve it when `change.adds` is empty. On Main, an app whose bound Collection is not set up yet answers `{ kind: "staged", stage }` instead: it saved a staged review. It creates the Collection, so it waits for the person.
  2. `{ action: "approve", workspaceId, approvalId, candidateDigest }` -> returns `publicationId`.
  3. `{ action: "launchLocal", workspaceId, publicationId }` -> returns a local `url` while dohc is open.
- **Combined app + Collection staging** (creates or migrates bound Collections and approves the local app in one review):
  1. `{ action: "stage", workspaceId, appRoot, migrations?: { "<datasetPath>": "<migration.sql>" } }` -> returns `stage.stageId` and `stage.reviewDigest`. Omit a Collection's entry from `migrations` (or omit `migrations`) for operations-only updates without schema SQL changes.
  2. `{ action: "approveStaged", workspaceId, stageId, reviewDigest }` -> applies Collection changes and activates the local app. It works from here only when the app stays within its approval, no Collection is created, and none changes what the app reaches; otherwise the person approves the staged review in dohc.
- **Rolling back a local approval**:
  1. `{ action: "listLocal", workspaceId, appRoot }` -> returns `publications` (active approval) and up to 3 earlier approved versions in `history` (newest first).
  2. `{ action: "reviewReactivation", workspaceId, publicationId }` -> prepares the stored earlier bundle for review (re-binding Collection operations if the Collection changed without removing or changing those operations) and returns `approvalId`, `candidateDigest`. Restoring changes only the approved bundle, not the source files on disk.
  3. `{ action: "approve", workspaceId, approvalId, candidateDigest }` -> switches this device back to the restored version. A version that reaches more than the active approval is restored by the person: in dohc, they open the app, choose **App access**, then **Review** beside that version under **Earlier versions**.
- **Iterating safely on a live app**:
  - To try a larger change away from the live app, work in a private copy (`dohc_create_private_copy`) and run the app there with `dohc-dev`. A merge a person approves brings the files back. Then prepare and approve the app here as usual.
  - For incremental edits, edit the app in place and rely on earlier versions in `listLocal` `history` to roll back if needed.
  - For a side-by-side rewrite over the same Collection (for example `Money v3/` beside `Money/`), create a sibling app folder with its own `app.publish.json` pointing at the same `datasetPath`. When the new app needs different backend logic, add new Collection operations (for example `catalogGetV3`) rather than mutating operations the existing app depends on. Adding an operation changes the Collection's `operationsSha256`, so existing sibling apps still require re-approval (`dataset permissions` `boundApps` shows `needs-refresh`), but they remain re-approvable without changing their source code.

## Including an app for a named canvas recipient (`dohc_publish_app`)

An owner can share a reviewed Main build with one person already invited to a canvas. Place the app on the canvas and include any lists this person needs. Placing the app alone grants nothing.

1. Use `{ action: "list", workspaceId, canvasGrantId: grantId }` for the person's current grant. Keep the returned `generation` and the publication ID for the app widget's `reference`, if present.
2. Use `{ action: "prepare", workspaceId, appRoot, shareId, grantId, canvas: { reference, generation, expectedCurrentPublicationId } }`. Pass `null` for the first inclusion; a person includes an app that uses lists the first time, in the canvas's **Share** window. Review the recipient and requested operations in `canvasPrepared`. The app has no internet access. Keep source files outside the shared folder if they should stay private.
3. To publish that build, use `{ action: "approve", workspaceId, approvalId, candidateDigest }`. It returns `published` without a link. Saved edits do not change the published app. Repeat these steps to update it with the same or fewer actions on the same list revisions.
4. To stop sharing the build, use `{ action: "withdraw", workspaceId, publicationId, expectedAuthorityRevision }` with the ID and authority revision from a fresh list. To restore it or change the permissions, include it again.

## Publishing to a share link (`dohc_publish_app`)

`createLink`, `prepare`, and `approve` need a workspace that syncs with a server. Without one, they fail with "Sync this workspace before sharing." Check live sync with `dohc_workspace_status` or `dohc workspace status` (`role`, `synced`, `sync.state`, `sync.caughtUp`, `sync.pendingChangeCount`, `sync.lastSyncedAtMs`, `syncFailure`). The `synced` field in `.dohc/sync-history.json` does not show whether the workspace syncs now. For regular file and note writes, `sync.state` and `sync.pendingChangeCount` cover edits the engine has already recorded, so also verify that `sync.lastSyncedAtMs` is later than the write and `pendingShare` is empty. After `approve`, link holders' reads and writes run on that server, so the app works while the owner's computer is off.

1. **Create link**: `{ action: "createLink", workspaceId, appRoot, operationId: "<fresh UUID>" }` -> returns `shareId`, `grantId`, and one-time bearer `url`. Reuse the same `operationId` on retry.
2. **Prepare**: `{ action: "prepare", workspaceId, appRoot, shareId, grantId }` -> returns `approvalId`, `candidateDigest`.
3. **Approve**: `{ action: "approve", workspaceId, approvalId, candidateDigest }` -> returns `publicationId` and `appQuery` (`?app=<publicationId>`).
4. Append `appQuery` before the `#` fragment of the share link URL. Keep the share link secret out of workspace files and dohc requests.

A share link URL is a bearer credential at its stated access level: anyone holding it can use it. Rotating a link stays in the desktop. `agentLabel` values are what the agent declares, shown as provenance.

### One-step deploy and rollback (`dohc_publish_app` `deploy`, `rollback`)

A person shares an app that uses data for the first time, and any version that asks for more than the live one: in dohc, open the app’s widget menu and choose **Publish app**. `deploy`, `rollback` and `approve` refuse it and say what it asks for. Tell the owner, then stop. The live version keeps running.

For an update whose access is unchanged, `deploy` does verify + prepare + approve in one call. A first `deploy` also creates the link once the owner confirms the review; it returns the bearer `appUrl` only on that first publish. Later updates and `rollback` never return the bearer URL.

1. **Deploy an update**: `{ action: "deploy", workspaceId, appRoot, operationId: "<fresh UUID>" }`. Returns `deployed` with `appQuery` when access is unchanged and the app has no likely secrets; returns `deployed` with `unchanged: true` when the candidate matches the live bundle; returns `deployReview` with its `reason` (`firstPublish`, `capabilitiesChanged`, `likelySecrets`) otherwise. Show the review to the owner; on their yes, call `deploy` again with the same `operationId`, the returned `approvalId`, and the returned `candidateDigest`. Reuse `operationId` on retry so the same link is reused on a first publish.
2. **Roll back**: `{ action: "rollback", workspaceId, appRoot }` restores the newest earlier version the server operator did not disable. Pass `publicationId` from `list` to choose another. Always returns `deployReview` for `rollback` so the owner confirms before the stored bundle goes live again; confirm the same way with `approvalId` and `candidateDigest`.
3. Pass `expectedCurrentPublicationId` from `list` to refuse the call if another device or agent changed the live version first. `linkReads` defaults to the live version's.

A Room agent can only `deploy` what the owner already shares with unchanged access and no likely secrets, and it can never confirm a `deployReview`. `rollback` is unavailable to Room agents since every rollback needs owner review.

## Personal apps (on a canvas shared with you)

"Personal app" means a private local app on work someone else owns: a canvas someone shared with you by name. A named share qualifies until it ends. Copies opened from a share link don't build Personal apps, and neither do shares of a saved version. It does not apply to a workspace you own (`role: "owner"`), even if that workspace is named "Personal".

You can build private Personal apps on this computer. `personalFolder` returns your Personal app folder on this computer. `prepareLocal`, `listLocal`, and `checkLocal` take one of its subfolders as `appRoot`, `verifyFrontend` takes it with `personal: true`, and `approve`, `cancel`, `reviewReactivation`, `launchLocal`, and `withdraw` work as they do in a workspace you own. A Personal app stays on this computer, never syncs, and runs only the Collection actions your own access allows.

You can open a Personal app that asks for nothing, and update one within the access its person gave. `approve` refuses a new app that uses a list, wider access, and an app whose approval was removed. A list's changed rules wait too, because a Personal app can't read them. Tell the person what the app asks for and that it waits in dohc: they choose **Your apps** above that canvas, then **App access** beside the app. Then stop. They open, review and stop their apps there.

On a canvas shared with you, name a list the share includes by its `datasetId`, from `dohc_links_work` and the `dohc_collection_access` `describe`, which also lists the actions you can use:

```json
{ "dataset": { "kind": "dataset", "datasetId": "<datasetId>", "operations": ["listTrips"] } }
```

The share's level caps what the app does: changing records needs the share at Edit.

### Offer a Personal app to the canvas's owner (`offer`)

When the person wants the canvas's owner to have the app, send it with `{ action: "offer", workspaceId, appRoot, operationId: "<fresh UUID>" }`. Ask the person first: the owner, and everyone on the canvas once it's accepted, can read the app's files. The person can also choose **Your apps** above the canvas, then **Offer to owner**.

- It needs a canvas shared with them by name at Edit, and an `app.publish.json` in the app.
- It sends only the app's files, never list records. It stops if one looks like it holds a secret or sits outside the app's folder.
- If the folder has data or images, list the app's files in `inputs`. Without that list, dohc can't tell them from the person's own files, so it refuses to send the app.
- The owner sees which lists the app asks for, then accepts or declines. Accepting adds the files to the canvas. It runs nothing and grants nothing: the owner still reviews the app before opening it.
- Keep `datasetId` in `app.publish.json`. It resolves to the same list in the owner's workspace.
- `state` is `open` until the owner decides. Reuse `operationId` to retry. If you change the app, a retry sends a new offer.
- If the canvas already has something with that name, rename the app's folder and offer it again.

## Opening an app on another device (`dohc_publish_app`)

Apps reach other devices in three distinct ways:

- **Owner's other desktop**: syncs the workspace's files and approves the app locally (`boundApps` `scope: "local"`).
- **Owner's phone**: dohc Desktop auto-publishes an `audience: "owner"` version to the server when the workspace is caught up. The app must be approved on that computer, and reaches the phone only within that approval. If someone else can edit the app, or could, only the exact approved source goes. `app list` only lists `link` publications. For apps bound to a Collection, check `dataset permissions` `boundApps` for `scope: "owner"` and `status: "compatible"` (apps without Collection bindings have no `boundApps` entry, and phone launch checks approval separately). The owner gets every bound operation (`owner`, `helper`, and `link`).
- **People you share it with**: publish it on a share link (above), or include it in a canvas you share with someone.

## Re-approving apps after a standalone Collection migration

1. Inspect `boundApps` returned by `prepareSchemaChange`, `prepareMigration`, `prepareRelationChoices`, `prepareHistoryRestore`, or `dataset permissions`.
2. Each entry reports `scope` (`"local"`, `"link"`, `"workspace"`, `"owner"`, or `"form"`), `appRoot`, `shareId`/`grantId` (for share links), `status` (`"compatible"`, `"needs-refresh"`, or `"incompatible"`), and plain-English `reasons` when incompatible. If `boundAppsIncomplete` is `true`, check `dataset permissions` after applying the change.
   A `"form"` entry is a form published from a List kept on this computer. It follows the List's changes by itself, so there is nothing to re-approve, and it has no `authorityRevision`. An `"incompatible"` form means the change would stop it and is refused when applied: keep what the form uses, or end its link in Settings → Published apps first.
3. For `"incompatible"` apps, update the app's source or `app.publish.json` to match the changed actions or fields first.
4. For older apps whose `app.publish.json` still pins `revision` and `revisionSha256`, remove those two fields once.
5. Re-approve each affected local app with `prepareLocal` + `approve`. When one of its actions gained a field, the person approves it instead, in dohc under App access. Re-approve each affected share-link app with `prepare` + `approve` using its `shareId` and `grantId`. Re-publishing a share-link app returns a new `appQuery` (`?app=<newPublicationId>`); withdraw the previous `publicationId` explicitly when ready.
