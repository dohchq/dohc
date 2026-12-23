# Apps and publishing

An app is a folder of web files in the workspace. When it needs structured data, it binds to approved operations on one or more Data Collections through `app.publish.json` and calls them over the `dohc-app-channel` `MessagePort`.

## `app.publish.json` format

Place `app.publish.json` inside the app folder. Modern manifests omit `inputs`, `packageMap`, `revision`, and `revisionSha256`, and reference operations by name:

```json
{
  "version": 5,
  "entryPath": "src/App.tsx",
  "dataset": {
    "kind": "dataset",
    "datasetPath": "tracker/dataset.json",
    "operations": ["listExpenses", "createExpense"]
  }
}
```

Rules:

- Always include `"version": 5` and `"entryPath"` (relative to the app folder, no leading `/`). `version` is the app level: the oldest dohc the app runs on. 5 is the current level. When you write or change an app's code, set `version` to 5 if it is lower, because the code may use what older levels lack. Never lower it. When dohc says an app "needs a newer version of dohc", check with `dohc_check_for_update` (`dohc update check`). If an update is available, start it with `dohc_download_update` (`dohc update download`), then check again until `status` is `"ready"` before telling the person **Restart to update** is ready; if the check or download fails, is refused, or no update is available yet, report the reason or ask the person to update dohc. Do not edit the app.
- `inputs` is optional. When omitted, dohc discovers the app folder's source files automatically. When provided, every path is relative to the app folder and must include `entryPath`.
- `packageMap` is optional and defaults to `{}`.
- `dataset.datasetPath` is relative to the workspace root and ends in `dataset.json`.
- Use either `operations: ["opName", ...]` (recommended) or `operationIds: ["<UUID>", ...]`, never both. Omit `revision` and `revisionSha256` so `prepareLocal`, `prepare`, and `stage` pin the latest approved Collection revision automatically.
- An app can bind up to 16 Collections using `datasets` instead of `dataset`: an object map `"datasets": { "<alias>": { "kind": "dataset", "datasetPath": "...", "operations": [...] } }` (call `backend.invoke` with `dataset: "<alias>"`).
- Only one of `dataset`, `datasets`, or `collection` may appear.
- For typed rows, run `dohc dataset types '{"workspaceId":"...","datasetPath":"..."}'`. It writes `.dohc/types/<name>-<datasetId>.d.ts` from the approved revision and returns the exact `path`. Import it with `import type { FieldIds, Row, Operations } from "<relative path>/.dohc/types/<name>-<datasetId>"` and run it again after each approved change. Give a custom `action` a `contract` in `dataset.json` to type it with `Input<"name">` and `Output<"name">`. A contract is `{ "input": type, "output": type }`. A type is `"string"`, `"number"`, `"boolean"`, `"unknown"`, `{ "enum": [...] }`, `{ "array": type }`, `{ "nullable": type }`, or `{ "object": { "key": type }, "optional": ["key"] }`. dohc does not check values against it, so the action still checks its input.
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

`verifyFrontend` works in a workspace you own, and for a Personal app in a workspace you joined or on a canvas shared with you: pass `personal: true` and its `appRoot` from `personalFolder`, on Main. A Personal app runs only your own actions, against an empty copy built from the Collection rule files synced to your workspace. In a joined workspace it fails with `collection_rules_unavailable` when those files are hidden from you, still syncing, or differ from the rules the owner approved. A canvas share never holds its lists' rule files, so there an app that uses a shared list fails with `collection_rules_unavailable` once the frontend compiles; go on to `prepareLocal` and `approve`. Without `personal`, `appRoot` names an app in the shared folder: in a share you received, pass the app's `appRoot`; it runs at your share level against an empty copy built from the rule files in the share, never the owner's approved rules, and warns with `collection_rules_as_shared`. When the share doesn't hold those files, the frontend still compiles and verification fails with `collection_rules_not_shared`. Apps that call outside services can't be verified there. Before publishing or handing an app to a user, verify its compiled frontend inside dohc's real sandboxed document, CSP, and `dohc-app-channel` broker with `{ action: "verifyFrontend", workspaceId, appRoot }` (candidate source) or `{ action: "verifyFrontend", workspaceId, publicationId }` (active local publication, or a workspace-audience app's served bundle; add `memberId` to run as one member's actions). Specify exactly one of `appRoot` or `publicationId`.

- Runs completely offline against a fresh, empty ephemeral Collection database (never reads or mutates live Collection rows, uploaded files, or workspace files).
- Catches manifest/input errors, bundle compile errors, CSP violations (inline scripts, native form submission without `event.preventDefault()`), uncaught page/console errors, broken `dohc-app-channel` handshakes, malformed broker messages, and unapproved operations.
- Optional checks:
  - `expectStartupBackend`: array of `{ op?, operation?, status?, refusalCode? }` expected during startup.
  - `steps`: ordered UI checks (`{ kind: "waitFor", selector, textIncludes? }`, `{ kind: "fill", selector, value }`, `{ kind: "click", selector, expectBackend? }`).
  - `timeoutMs`: `1000`–`30000` (default `10000`).
  - `seed`: up to 50 steps that add rows to the temporary Collection before the app starts, so read-only screens have something to show. `{ kind: "invoke", dataset?, operation, input? }` runs one of the Collection's approved actions that adds or changes rows, even one the app doesn't bind; with `memberId`, only actions that member holds. `{ kind: "record", fields }` adds a Document Collection record using any field in `collection.yaml`. A failing step stops verification with a `seed_error` diagnostic before the app starts.
  - `exampleData: true`: adds 3 made-up rows to each table through the Collection's generated add action, or 3 records to a Document Collection. A Collection with custom actions, or a table with a required file or relation field, gets none and an `example_data_skipped` warning. The owner's Preview offers the same rows under **With example data**.
- Use `dohc_test_app` for quick folder detection and entry presence checks; use `verifyFrontend` to compile and run the frontend end to end against an ephemeral Collection that starts empty unless you add `seed` or `exampleData`.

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

Pass `{ request: { action, ... } }` to `dohc_publish_app`:

- **App-only local approval**:
  1. `{ action: "prepareLocal", workspaceId, appRoot }` -> returns `approvalId`, `candidateDigest`. On Main, an app whose bound Collection is not set up yet answers `{ kind: "staged", stage }` instead: it saved a staged review, which `approveStaged` approves as below.
  2. `{ action: "approve", workspaceId, approvalId, candidateDigest }` -> returns `publicationId`.
  3. `{ action: "launchLocal", workspaceId, publicationId }` -> returns a local `url` while dohc is open.
- **Combined app + Collection staging** (creates or migrates bound Collections and approves the local app in one review):
  1. `{ action: "stage", workspaceId, appRoot, migrations?: { "<datasetPath>": "<migration.sql>" } }` -> returns `stage.stageId` and `stage.reviewDigest`. Omit a Collection's entry from `migrations` (or omit `migrations`) for operations-only updates without schema SQL changes.
  2. `{ action: "approveStaged", workspaceId, stageId, reviewDigest }` -> applies Collection changes and activates the local app.
- **Rolling back a local approval**:
  1. `{ action: "listLocal", workspaceId, appRoot }` -> returns `publications` (active approval) and up to 3 earlier approved versions in `history` (newest first).
  2. `{ action: "reviewReactivation", workspaceId, publicationId }` -> prepares the stored earlier bundle for review (re-binding Collection operations if the Collection changed without removing or changing those operations) and returns `approvalId`, `candidateDigest`. Restoring changes only the approved bundle, not the source files on disk.
  3. `{ action: "approve", workspaceId, approvalId, candidateDigest }` -> switches this device back to the restored version.
- **Iterating safely on a live app**:
  - Do not use a workspace Version to iterate on an app; non-Main versions run read-only previews and refuse Collection schema or rule changes.
  - For incremental edits, edit the app in place and rely on earlier versions in `listLocal` `history` to roll back if needed.
  - For a side-by-side rewrite over the same Collection (for example `Money v3/` beside `Money/`), create a sibling app folder with its own `app.publish.json` pointing at the same `datasetPath`. When the new app needs different backend logic, add new Collection operations (for example `catalogGetV3`) rather than mutating operations the existing app depends on. Adding an operation changes the Collection's `operationsSha256`, so existing sibling apps still require re-approval (`dataset permissions` `boundApps` shows `needs-refresh`), but they remain re-approvable without changing their source code.

## Including an app for a named canvas recipient (`dohc_publish_app`)

An owner can share a reviewed Main build with one person already invited to a canvas. Place the app on the canvas and include any lists this person needs. Placing the app alone grants nothing.

1. Use `{ action: "list", workspaceId, canvasGrantId: grantId }` for the person's current grant. Keep the returned `generation` and the publication ID for the app widget's `reference`, if present.
2. Use `{ action: "prepare", workspaceId, appRoot, shareId, grantId, canvas: { reference, generation, expectedCurrentPublicationId } }`. Pass `null` for the first inclusion. Review the recipient and requested operations in `canvasPrepared`. The app has no internet access. Keep source files outside the shared folder if they should stay private.
3. To publish that build, use `{ action: "approve", workspaceId, approvalId, candidateDigest }`. It returns `published` without a link. Saved edits do not change the published app. Repeat these steps to update it with the same or fewer actions on the same list revisions.
4. To stop sharing the build, use `{ action: "withdraw", workspaceId, publicationId, expectedAuthorityRevision }` with the ID and authority revision from a fresh list. To restore it or change the permissions, include it again.

## Publishing to a share link (`dohc_publish_app`)

`createLink`, `prepare`, and `approve` need a workspace that syncs with a server. Without one, they fail with "Sync this workspace before sharing." Check live sync with `dohc_workspace_status` or `dohc workspace status` (`role`, `synced`, `sync.state`, `sync.caughtUp`, `sync.pendingChangeCount`, `sync.lastSyncedAtMs`, `syncFailure`). The `synced` field in `.dohc/sync-history.json` does not show whether the workspace syncs now. For regular file and note writes, `sync.state` and `sync.pendingChangeCount` cover edits the engine has already recorded, so also verify that `sync.lastSyncedAtMs` is later than the write and `pendingShare` is empty. After `approve`, link holders' reads and writes run on that server, so the app works while the owner's computer is off.

1. **Create link**: `{ action: "createLink", workspaceId, appRoot, operationId: "<fresh UUID>" }` -> returns `shareId`, `grantId`, and one-time bearer `url`. Reuse the same `operationId` on retry.
2. **Prepare**: `{ action: "prepare", workspaceId, appRoot, shareId, grantId }` -> returns `approvalId`, `candidateDigest`.
3. **Approve**: `{ action: "approve", workspaceId, approvalId, candidateDigest }` -> returns `publicationId` and `appQuery` (`?app=<publicationId>`).
4. Append `appQuery` before the `#` fragment of the share link URL. Keep the share link secret out of workspace files and dohc requests.

A share link URL is a bearer credential at its stated access level: anyone holding it can use it. An app for members returns no `appQuery`. Rotating a link stays in the desktop. `agentLabel` values are what the agent declares, shown as provenance.

### One-step deploy and rollback (`dohc_publish_app` `deploy`, `rollback`)

For an update whose access is unchanged, `deploy` does verify + prepare + approve in one call. A first `deploy` also creates the link once the owner confirms the review; it returns the bearer `appUrl` only on that first publish. Later updates and `rollback` never return the bearer URL.

1. **Deploy an update**: `{ action: "deploy", workspaceId, appRoot, operationId: "<fresh UUID>" }`. Returns `deployed` with `appQuery` when access is unchanged and the app has no likely secrets; returns `deployed` with `unchanged: true` when the candidate matches the live bundle; returns `deployReview` with its `reason` (`firstPublish`, `capabilitiesChanged`, `likelySecrets`, `collectionAuthorityChanged`) otherwise. Show the review to the owner; on their yes, call `deploy` again with the same `operationId`, the returned `approvalId`, and the returned `candidateDigest`. Reuse `operationId` on retry so the same link is reused on a first publish.
2. **Roll back**: `{ action: "rollback", workspaceId, appRoot }` restores the newest earlier version the server operator did not disable. Pass `publicationId` from `list` to choose another. Always returns `deployReview` for `rollback` so the owner confirms before the stored bundle goes live again; confirm the same way with `approvalId` and `candidateDigest`.
3. Pass `expectedCurrentPublicationId` from `list` to refuse the call if another device or agent changed the live version first. `linkReads` defaults to the live version's.

A Room agent can only `deploy` what the owner already shares with unchanged access and no likely secrets, and it can never confirm a `deployReview`. `rollback` is unavailable to Room agents since every rollback needs owner review.

## Personal apps (in a workspace you joined or on a canvas shared with you)

"Personal app" means a private local app on work someone else owns: a workspace you joined (`role: "joined"` in `dohc_workspace_status` or `dohc workspace status`), or a canvas someone shared with you by name. A named share qualifies until it ends. Copies opened from a share link don't build Personal apps, and neither do shares of a saved version. It does not apply to a workspace you own (`role: "owner"`), even if that workspace is named "Personal".

In a workspace you joined, you can open workspace apps published by the owner (`dohc_list_member_apps`). In either, you can build private Personal apps on this computer. `personalFolder` returns your Personal app folder on this computer. `prepareLocal`, `listLocal`, and `checkLocal` take one of its subfolders as `appRoot`, `verifyFrontend` takes it with `personal: true`, and `approve`, `cancel`, `launchLocal`, and `withdraw` work as they do in a workspace you own. A Personal app stays on this computer, never syncs, and runs only the Collection actions your own access allows.

In a joined workspace, name a Collection in `app.publish.json` by its `dataset.json` path. On a canvas shared with you, name a list the share includes by its `datasetId`, from `dohc_links_work` and the `dohc_collection_access` `describe`, which also lists the actions you can use:

```json
{ "dataset": { "kind": "dataset", "datasetId": "<datasetId>", "operations": ["listTrips"] } }
```

The share's level caps what the app does: changing records needs the share at Edit.

### Offer a Personal app to the canvas's owner (`offer`)

When the person wants the canvas's owner to have the app, send it with `{ action: "offer", workspaceId, appRoot, operationId: "<fresh UUID>" }`. Ask the person first: the owner, and everyone on the canvas once it's accepted, can read the app's files. The person can also choose **Offer an app** above the canvas.

- It needs a canvas shared with them by name at Edit, and an `app.publish.json` in the app. In a joined workspace, share the app with members instead.
- It sends only the app's files, never list records. It stops if one looks like it holds a secret or sits outside the app's folder.
- If the folder has data or images, list the app's files in `inputs`. Without that list, dohc can't tell them from the person's own files, so it refuses to send the app.
- The owner sees which lists the app asks for, then accepts or declines. Accepting adds the files to the canvas. It runs nothing and grants nothing: the owner still reviews the app before opening it.
- Keep `datasetId` in `app.publish.json`. It resolves to the same list in the owner's workspace.
- `state` is `open` until the owner decides. Reuse `operationId` to retry. If you change the app, a retry sends a new offer.
- If the canvas already has something with that name, rename the app's folder and offer it again.

## Opening an app on another device and publishing to workspace members (`dohc_publish_app`)

Apps reach other devices in three distinct ways:

- **Owner's other desktop**: syncs the workspace's files and approves the app locally (`boundApps` `scope: "local"`).
- **Owner's phone (including solo workspaces with no members)**: dohc Desktop auto-publishes an `audience: "owner"` version to the server when the workspace is caught up. If someone else can edit the app, or could, it goes to the phone only after the owner approves that exact source on their computer. `app list` only lists `link` and `workspace` publications. For apps bound to a Collection, check `dataset permissions` `boundApps` for `scope: "owner"` and `status: "compatible"` (apps without Collection bindings have no `boundApps` entry, and phone launch checks approval separately). The owner gets every bound operation (`owner`, `helper`, and `link`).
- **Workspace with invited members (`audience: "workspace"`)**: requires at least one invited member on the workspace (a solo workspace refuses with a conflict until someone is invited):
  1. **Prepare**: `{ action: "prepare", workspaceId, appRoot, audience: "workspace" }` -> returns `approvalId`, `candidateDigest`. Omit `shareId` and `grantId`.
  2. **Approve**: `{ action: "approve", workspaceId, approvalId, candidateDigest }` -> returns `publicationId`.
  3. **Verify that members can open and use it** before you say the app works. Don't ask a person to test it on their phone:
     - Check `dohc_workspace_status` (`dohc workspace status`) shows `sync.caughtUp`.
     - Call `dohc_publish_app` `{ action: "readiness", workspaceId, publicationId }` (`dohc app readiness`). It reads the server's current state and changes nothing. The app opens only when `state` is `"active"` and every `collections[].state` is `"ready"`. Each `members[]` entry, keyed by `memberId` from `dohc members list`, shows `opens`, a `reason` when it doesn't (`outside-app-folder`, `no-collection-access`, `app-unavailable`), and per Collection the `access` and `operations` that member can run. An action the app needs that's missing for a member means it fails for them. Fix it with workspace defaults (step 5) or a data grant, not by asking the member.
     - Call `dohc_publish_app` `{ action: "verifyFrontend", workspaceId, publicationId, memberId, steps }`. It runs the exact bundle the server serves members, against an empty ephemeral Collection, and lets backend calls run only that member's actions. It creates no link, uses no member credential, and never touches live records. It stops with `publication_not_ready` or `member_cannot_open` when readiness says members can't open the app.
     - Call `dohc_list_member_apps` (`dohc member-apps list`) to confirm the signed-in account can open the official `kind: "workspace"` app and read its `url`.
     - Call `dohc_publish_app` `{ action: "list", workspaceId, appRoot }` (`dohc app list`) to inspect active `audience: "workspace"` publications, their `sourceRevision` (compare with `source.sourceRevision` from `checkLocal`), and their bound `datasetCapabilities[].operations`.
     - Call `dohc_dataset` `{ action: "permissions", workspaceId, datasetPath }` (`dohc dataset permissions`) to confirm `place.kind === "server"`, `boundApps` shows `status: "compatible"`, and `defaults` is current (matching `rules.revisionSha256` proves defaults are active; compatible revisions such as a Collection rename can also preserve defaults pinned to an earlier approved revision).
  4. **Operation access in a workspace-audience app**:
     - **Owner** (on any device signed in as the workspace owner): gets every bound operation in the app (`owner`, `helper`, and `link`).
     - **Member (including an Admin)**: opens the app only while they can see the app folder, its inputs, and every bound Collection. Below Edit, they run only read-only actions. Never gets `owner`-only actions. Gets only bound operations present in the cumulative workspace defaults for their effective level (`view` gets `view`; `comment` gets `view` + `comment`; `edit` gets `view` + `comment` + `edit`) or in their current explicit `kind: "data"` grant. Even `access: "link"` operations must appear in those defaults or a grant. Defaults pinned to an incompatible revision grant nothing. Admins get read access to direct Collection queries (`dohc_collection_access`), not extra operations inside a workspace-audience app.
  5. Set defaults with `dohc_dataset` `{ action: "setDefaults", workspaceId, datasetPath, defaults: { view, comment, edit, revision, revisionSha256 } }`. Defaults never include owner-only actions, and `view` and `comment` defaults are read-only. Take `revision`, `revisionSha256`, and the actions to choose from out of `permissions` `rules`. An Admin of a workspace they joined does the same with `dohc_collection_access`.

## Re-approving apps after a standalone Collection migration

1. Inspect `boundApps` returned by `prepareSchemaChange`, `prepareMigration`, `prepareRelationChoices`, `prepareHistoryRestore`, or `dataset permissions`.
2. Each entry reports `scope` (`"local"`, `"link"`, `"workspace"`, `"owner"`, or `"form"`), `appRoot`, `shareId`/`grantId` (for share links), `status` (`"compatible"`, `"needs-refresh"`, or `"incompatible"`), and plain-English `reasons` when incompatible. If `boundAppsIncomplete` is `true`, check `dataset permissions` after applying the change.
   A `"form"` entry is a form published from a List kept on this computer. It follows the List's changes by itself, so there is nothing to re-approve, and it has no `authorityRevision`. An `"incompatible"` form means the change would stop it and is refused when applied: keep what the form uses, or end its link in Settings → Published apps first.
3. For `"incompatible"` apps, update the app's source or `app.publish.json` to match the changed actions or fields first.
4. For older apps whose `app.publish.json` still pins `revision` and `revisionSha256`, remove those two fields once.
5. Re-approve each affected local app with `prepareLocal` + `approve` (or `stage` + `approveStaged`), and each affected share-link app with `prepare` + `approve` using its `shareId` and `grantId`. Re-publishing a share-link app returns a new `appQuery` (`?app=<newPublicationId>`); withdraw the previous `publicationId` explicitly when ready.
