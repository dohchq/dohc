# Built-in app kit

Import React, form controls, charts and queries for lists (Collections) directly in your app. dohc includes fixed versions, so there's nothing to install.

Start with the [smallest working example](#minimal-example). To use a list, [connect your app](../how-to/app-backend.md#connect-a-custom-app) and [read rows a page at a time](#paged-reads). To change the look, see [styles and theming](#styles-and-theming).

## Available imports

| Specifier | Purpose |
| --- | --- |
| `react`, `react/jsx-runtime` | React 19 hooks and JSX runtime |
| `react-dom`, `react-dom/client` | ReactDOM (`createRoot`, `createPortal`) |
| `dohc/app` | MessageChannel backend client, hooks, and host helpers (`AppProvider`, `useApp`, `useDatasetQuery`, `useDatasetPages`, `useDatasetMutation`, `createAppClient`, `mutationKey`, `appBudget`, `copyText`, `print`, `notice`, `useAppUser`, `AppBackendError`) |
| `dohc/ui` | Optional light and dark themed layout, data, and form components (`AppShell`, `PageHeader`, `Grid`, `Stack`, `Card`, `StatCard`, `Tabs`, `DataTable`, `Badge`, `ProgressBar`, `Callout`, `EmptyState`, `Skeleton`, `Button`, `Field`, `Input`, `Select`, `Textarea`, `DateField`, `Checkbox`, `Modal`, plus currency/number/percent/date formatters). `Button`, `Checkbox`, `Input`, `Select`, and `Textarea` accept `ref`. `Tone` supports `"neutral"`, `"info"`, `"success"`, `"warning"`, and `"danger"`. `Badge` supports `dot`, `Button` supports `loading` and `iconOnly`, `Field` supports `required` and wires `aria-invalid` on errors, `Checkbox` supports `description`, and `Modal` supports `description` and `size` (`"sm" \| "md" \| "lg"`). `DateField` takes and returns `YYYY-MM-DD`, with optional `min` and `max`: ArrowUp and ArrowDown step one day, and `onChange` gets `""` while the text is not a real date inside the bounds |
| `dohc/charts` | Responsive SVG charts with light and dark tokens: interactive `LineChart`, `BarChart`, and `DonutChart` (single-tab-stop arrow-key navigation), plus non-interactive `Sparkline`. `LineChart` supports `curve="smooth"` (default `"linear"`) and `markerIndex`, which draws a rule at one label, such as a replay's current step |
| `dohc/icons` | A curated set of [Lucide](https://lucide.dev) icons as React components (for example `Plus`, `Trash2`, `X`, `ZoomIn`, `PanelRight`, `Play`, `Receipt`, `CalendarDays`). Only the icons an app imports end up in its bundle |
| `dohc/money` | Exact money in whole minor units (cents): `formatCents(123400, { currency: "EUR", locale: "de-DE" })` gives `1.234,00 €` without floating-point rounding, and `parseCents("$1,234.50")` gives `123450`, or `null` for text that isn't an exact amount |
| `dohc/csv` | RFC 4180 `parseCsv(text)` for quoted fields, embedded line breaks, and a leading byte order mark, and `toCsv(rows)`, which prefixes text cells that start with `=`, `+`, `-`, `@`, tab, or carriage return with `'` so spreadsheets don't run them as formulas. Pass amounts as numbers so negative values stay numeric |

The prefixes `react`, `react-dom`, `scheduler`, and `dohc` are reserved. Do not map them in `app.publish.json`'s `packageMap`.

## Styles and theming

`dohc/ui` is optional. New apps start with plain React and `src/styles.css`. Use your own CSS for layout, density and styling, especially for public links, full-viewport workbenches and custom tools.
Import `dohc/ui` if you want ready-made light and dark controls for a workspace utility or internal view.

- Importing only `react`, `dohc/app`, `dohc/icons`, `dohc/money`, or `dohc/csv` adds no CSS.
- Importing `dohc/ui` bundles the kit's light and dark styles into `bundle.css`. You can import individual controls such as `Modal`, `Button`, or `DateField` without using `AppShell`.
- Importing only `dohc/charts` bundles the `--kit-*` tokens and chart rules without resetting page styles.

Every app page starts with a sans-serif font and `border-box` sizing in `@layer dohc-frame`.
`dohc/ui` and `dohc/charts` put all rules, from `:root` tokens to `.kit-*` controls, in `@layer dohc-kit`.
Unlayered app CSS and Tailwind utilities override both layers regardless of import order.
Put resets like `button { font: inherit; color: inherit; }` in `@layer base`, below `dohc-kit`. Unlayered resets override kit controls too.

To theme `dohc/ui` or `dohc/charts`, override `--kit-*` tokens in `:root`.
Examples include `--kit-bg`, `--kit-panel`, `--kit-panel-2`, `--kit-line`, `--kit-ink`, `--kit-muted`, `--kit-accent`, `--kit-on-accent`, `--kit-radius` and `--kit-font-sans`.
For both themes, set `color-scheme` on `:root` and add matching overrides inside `@media (prefers-color-scheme: dark)`.

## Tailwind CSS

Start a stylesheet with `@import "tailwindcss";` to compile Tailwind CSS 4.3.3 into `bundle.css`. No install or config file is needed.

```css
@import "tailwindcss";

@theme {
  --color-brand: oklch(0.62 0.19 255);
}
```

- dohc reads class names from the app's `.ts`, `.tsx`, `.js`, `.jsx`, `.html`, and `.json` files. Write class names whole, such as `bg-brand` rather than `` `bg-${tone}` ``.
- Customize with `@theme`, `@utility`, and `@custom-variant` in CSS. `@plugin`, `@config`, and `@source` are refused, because a published app can't run code or read files outside its folder.
- `@import` of another `.css` file in the app works. A stylesheet that uses `url()` must sit in the same folder as the file importing it.
- `dark:` follows the system's `prefers-color-scheme`.
- Tailwind's preflight and utilities sit in layers around `dohc-kit`: preflight comes before the kit, so it doesn't reset kit controls, and utilities come after, so `className="rounded-none"` restyles a `dohc/ui` control.
- An app's files can hold up to 250,000 distinct class-like words, and Tailwind can write up to 4 MiB of CSS for an app. Move generated text or large data out of the app's source files, or use fewer arbitrary values such as `p-[13px]`, if a build stops at either limit.

## Minimal example

This example assumes the app's dataset binding includes an approved `monthlySummary` operation that returns `{ total: number, weekly: { label: string, value: number }[] }`. See the [app backend guide](../how-to/app-backend.md) to configure operations and bindings.

### With app-owned CSS

```tsx
import { createRoot } from "react-dom/client";
import { AppProvider, useDatasetQuery } from "dohc/app";
import "./styles.css";

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

function Summary() {
  const { data, loading, error, reload } = useDatasetQuery<{
    total: number;
    weekly: { label: string; value: number }[];
  }>("monthlySummary");
  return (
    <main className="summary">
      <h1>Spending</h1>
      {error ? (
        <p role="alert">
          {error.message} <button onClick={reload}>Try again</button>
        </p>
      ) : null}
      <p className="total">{data ? usd.format(data.total) : loading ? "..." : "--"}</p>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <AppProvider>
    <Summary />
  </AppProvider>,
);
```

### With optional `dohc/ui` and `dohc/charts`

```tsx
import { createRoot } from "react-dom/client";
import { AppProvider, useDatasetQuery } from "dohc/app";
import { AppShell, Button, Callout, Card, PageHeader, StatCard, formatCurrency } from "dohc/ui";
import { LineChart } from "dohc/charts";

function Dashboard() {
  const { data, loading, error, reload } = useDatasetQuery<{
    total: number;
    weekly: { label: string; value: number }[];
  }>("monthlySummary");
  return (
    <AppShell>
      <PageHeader title="Spending" />
      {error ? (
        <Callout
          tone="danger"
          title="Could not load spending"
          action={
            <Button size="sm" onClick={reload}>
              Try again
            </Button>
          }
        >
          {error.message}
        </Callout>
      ) : null}
      <StatCard
        label="This month"
        value={data ? formatCurrency(data.total) : loading ? "…" : "—"}
      />
      {data ? (
        <Card title="Weekly trend">
          <LineChart variant="area" data={data.weekly} formatValue={(v) => formatCurrency(v)} />
        </Card>
      ) : null}
    </AppShell>
  );
}

createRoot(document.getElementById("root")!).render(
  <AppProvider>
    <Dashboard />
  </AppProvider>,
);
```

If a reload fails, `error` explains why. `data` and `revision` keep the last good result, so a page calling `reload()` on a timer still shows data.
Changing the operation, input or Collection clears `data`.

## Paged reads

Use `useDatasetPages` to fetch all pages in order from an operation that returns `nextCursor`, such as a generated row-list read.
It sends `input` for the first page, then `{ ...input, after: nextCursor }` until `nextCursor` is `null`.
It supports the same options, live updates and `reload` as `useDatasetQuery`.
For the example's `ExpensePage` type, see [Typed rows and operations](#typed-rows-and-operations).

```tsx
const { data } = useDatasetPages<ExpensePage>("listExpenses");
const rows = useMemo(() => data?.flatMap((page) => page.rows) ?? [], [data]);
```

- `data` is set once the last page arrives. `revision` is the first page's revision.
- If the Collection changes while pages load, the read starts again from the first page, at most twice. After the second restart it keeps the pages it gets, even if they come from different revisions.
- On a share link or for a signed-in person, a generated read's third page in a row, and those after it, hold up to 900 rows or 256 KiB. A list of 1,000 rows with four short fields takes four calls. This needs no `limit`, or a `limit` of 100. Pages keep any smaller `limit`, so set one when the app shows a page at a time.
- After a change, a list of more than one page there takes one call to update: the host sends only the changed rows, and the app still gets every page. A list needs a whole read again after more than 900 changed records, and always when its operation is hand-written or has a `rowFilter`, when an id or the value it sorts by is longer than 1,000 characters, when its input is longer than 8,000, or when the Collection's `schema.sql` was edited by hand.
- A generated read asked for more rows than fit in 256 KiB answers fewer, with a `nextCursor` for the rest. The last page can then be empty.
- When a page hits a rate limit, the read waits `retryAfterMs`, or 2 s when the host gives none, and asks for that page again.
- A page without a `nextCursor` field, or a `nextCursor` the read already followed, fails with `error.status === 400`. `groupBy` reads, which return `nextGroupCursor`, and offset-paged reads need `useDatasetQuery`.

## Minimal `app.publish.json`

Set `version` to 5, the current [app level](workspace-file-versions.md#app-level). It tells dohc the minimum level your app needs.
An older version of dohc refuses the app and asks the person to update dohc.

`inputs` and `packageMap` are optional. If you omit `inputs`, dohc includes supported source files in the app folder with these exceptions.

- `app.publish.json`, `dataset.json`, co-located Collection schemas and operations, and strict Collection subfolders
- Top-level `changes/` and `revisions/`, `collection.yaml` and `automations.yaml`
- `package.json`, `dohc.json`, `tsconfig*.json`, `*.test.*`, `*.spec.*`, dotfiles and `node_modules`

Relative script imports without extensions (such as `./Summary` or `./date.utils`) resolve unambiguously across `.tsx`, `.ts`, `.jsx`, `.js` and `index.*`.

A Collection binding can name operations directly and omit `revision` and `revisionSha256`; dohc pins them to the Collection's currently approved revision when preparing the app:

```json
{
  "version": 5,
  "entryPath": "main.tsx",
  "dataset": {
    "kind": "dataset",
    "datasetPath": "expenses/dataset.json",
    "operations": ["listExpenses", "addExpense"]
  }
}
```

## Multi-Collection apps (`datasets`)

To bind 1 to 16 Collections on the same host, replace `dataset` with a `datasets` map.
Give each Collection a lowercase alias matching `^[a-z][a-z0-9_-]{0,63}$`. The names `constructor` and `prototype` are reserved.
Each alias points to one Collection. Two aliases can't share a `datasetId`.

Share links and Member apps also support `datasets` and receive updates when any bound Collection changes.

```json
{
  "version": 5,
  "entryPath": "main.tsx",
  "datasets": {
    "expenses": {
      "kind": "dataset",
      "datasetPath": "expenses/dataset.json",
      "operations": ["listExpenses", "addExpense"]
    },
    "workouts": {
      "kind": "dataset",
      "datasetPath": "workouts/dataset.json",
      "operations": ["listWorkouts", "logWorkout"]
    }
  }
}
```

Pass the alias to `useDatasetQuery`, `useDatasetMutation`, or `client.dataset(alias)`:

```tsx
const expenses = useDatasetQuery("listExpenses", {}, { dataset: "expenses" });
const logWorkout = useDatasetMutation("logWorkout", { dataset: "workouts" });
const workoutsClient = useApp().dataset("workouts");
```

Each Collection keeps its own permissions, idempotency keys, file storage, and per-Collection rate limit. Owner requests to all bound Collections also share one budget. When that budget is empty, calls to any bound Collection are refused. Archiving or deleting any bound Collection stops the app until you restore or re-approve it.

## Slug-based `dataset.json` (`formatVersion: 2`)

Use `formatVersion: 2` to declare tables, fields and operations by SQL name without writing UUIDs by hand.
dohc derives stable RFC 4122 UUIDv5 identifiers from `datasetId` and SQL names (or button display names).
The normalized definition follows the same rules and 256 KB limit as `formatVersion: 1`.

- `schemaPath` and `operationsPath` resolve from the `dataset.json` folder. They default to `schema.sql` and `operations.js`.
- Keep `schemaPath` in that folder or a generated `revisions/` subfolder.
- Operation `access` defaults to `"owner"`.
- For `dohc dataset create`, a `formatVersion: 2` definition needs explicit workspace-relative `schemaPath` and `operationsPath`.

**Before renaming a table, column, button or operation** in an existing Collection, pin its `tableId`, `fieldId` or `operationId`.
Changing a table's `sqlName` changes the derived `fieldId` for every column and button in that table. Pin those `fieldId`s too.
Update name-based `app.publish.json` bindings that refer to renamed operations or fields.

```json
{
  "formatVersion": 2,
  "datasetId": "550e8400-e29b-41d4-a716-446655440000",
  "name": "Expenses",
  "tables": [
    {
      "sqlName": "expenses",
      "primaryKey": "id",
      "fields": [
        { "sqlColumn": "id", "type": "text" },
        { "sqlColumn": "merchant", "name": "Merchant", "type": "text", "required": true },
        { "sqlColumn": "amount", "name": "Amount", "type": "number", "required": true }
      ]
    }
  ],
  "operations": [
    { "name": "listExpenses", "table": "expenses", "kind": "read", "fields": ["id", "merchant", "amount"] },
    { "name": "addExpense", "table": "expenses", "kind": "create", "fields": ["id", "merchant", "amount"] }
  ]
}
```

## Typed rows and operations

`dohc dataset types` writes TypeScript declarations for a Collection's approved revision to `.dohc/types/<name>-<datasetId>.d.ts` at the workspace root and returns the exact `path`. `<name>` comes from the Collection's folder, for example `.dohc/types/expenses-11111111-1111-4111-8111-111111111101.d.ts` for `expenses/dataset.json`.

```bash
dohc dataset types '{"workspaceId":"<workspaceId>","datasetPath":"expenses/dataset.json"}'
```

The file exports:

- `Tables`: each table's row, keyed by SQL column, with values as dohc's generated operations read and write them. A checkbox is `boolean`, a select is a union of its options, a multi-select or a many relation is an array, and a field that isn't required can be `null`.
- `Row<"table">`: one table's row.
- `FieldIds`: each column's `fieldId`, the key generated operations use in `values`.
- `Operations`: each operation's `kind`, `table`, `access`, `readOnly`, and `fields`, the row columns it declares. An `action` also has `input` and `output`, from its contract or `unknown`.
- `OperationName`: the operation names.
- `Input<"name">` and `Output<"name">`: an action's declared input and result. Other operations give `never`.

Import them with `import type`, so the app bundle and its approval never include the file. Generated row-list reads (without `groupBy`) return `{ rows, nextCursor }` with each row's `values` keyed by `FieldIds`:

```tsx
import type {
  FieldIds,
  Operations,
  Row,
} from "../.dohc/types/expenses-11111111-1111-4111-8111-111111111101";

type ExpenseFields = Operations["listExpenses"]["fields"];
type ExpenseValues = {
  [Column in keyof ExpenseFields as FieldIds["expenses"][Column]]: ExpenseFields[Column];
};
type ExpensePage = {
  rows: Array<{ id: Row<"expenses">["id"]; version: number; values: ExpenseValues }>;
  nextCursor: { id: Row<"expenses">["id"]; value: unknown } | null;
};

const { data } = useDatasetQuery<ExpensePage>("listExpenses");
```

Types describe the approved revision, not a draft. Run the command again after you approve a change.

### Typed actions

An `action` can declare a `contract` in `dataset.json`: the input it takes and the result it returns.

```json
{
  "name": "setStatus",
  "table": "tasks",
  "kind": "action",
  "readOnly": false,
  "contract": {
    "input": { "object": { "id": "string", "status": { "enum": ["open", "done"] }, "note": { "nullable": "string" } }, "optional": ["note"] },
    "output": { "object": { "status": { "enum": ["open", "done"] } } }
  }
}
```

A contract can nest up to 8 levels and contain up to 256 types. Use any of these types.

- `"string"`, `"number"`, `"boolean"` or `"unknown"`
- `{ "enum": [...] }` with up to 64 strings, numbers or booleans
- `{ "array": type }` or `{ "nullable": type }`
- `{ "object": { "key": type }, "optional": ["key"] }` with 1 to 64 keys

`Output` types the action's `result` inside the reply's `{ result, revision, replayed }`.

```tsx
import type { Input, Output } from "../.dohc/types/tasks-11111111-1111-4111-8111-111111111101";

const setStatus = useDatasetMutation<Input<"setStatus">, Output<"setStatus">>("setStatus");
```

**Check input in `operations.js` and refuse invalid values.** dohc doesn't check values against a contract.
For actions without a contract, type results with `Row`, `fields` or your own types.

During owner review, an app shows **Needs update** if its action stops accepting previously valid input or can return unexpected output.
A contract-only change preserves app approval.

## Staging an app and its Collections together

To create or update bound Collections and approve an app in one owner review, run `dohc app stage`:

```bash
dohc app stage '{"workspaceId":"<workspaceId>","appRoot":"personal-control-tower"}'
```

Staging leaves workspace files untouched. It checks every new or updated Collection and compiles the app before saving anything.
It stores the review locally under `.dohc/local/staged-apps/`.

- If only operations change, you don't need a migration file. `migrationPath` defaults to `null` and runs an in-memory `SELECT 1;` no-op migration.
- For schema changes, pass `"migrations": { "<alias-or-datasetPath>": "<migration.sql>" }`.

To review the staged app, choose **+ → Apps** and select it. On its widget, choose **… → App access**.
Review new or changed Collections and requested access, then choose **Approve and open** or **Discard**.
After an interruption, approval resumes from per-step receipts without reapplying Collections.

See `examples/personal-control-tower` for a complete example with two Collections (`expenses` and `workouts`).

## Calling outside services with a workspace secret (`external`)

An app can call an outside API with a secret from **dohc → Settings → Secrets** without the secret reaching the app. Declare each request in `app.publish.json`:

```json
{
  "entryPath": "main.tsx",
  "external": {
    "recentEvents": {
      "method": "POST",
      "url": "https://us.posthog.com/api/projects/{{project}}/query/",
      "body": { "query": { "kind": "HogQLQuery", "query": "select event, count() from events group by event" } },
      "params": { "project": { "type": "integer", "min": 1, "max": 99999999 } },
      "secret": { "name": "POSTHOG_KEY", "header": "Authorization", "prefix": "Bearer " }
    }
  }
}
```

Then call it by name:

```tsx
const { status, data } = await useApp().external<{ results: unknown[] }>("recentEvents", { project: 42 });
```

- `method` is `GET`, `POST`, `PUT`, `PATCH`, or `DELETE`. Only `POST`, `PUT`, and `PATCH` send a `body`.
- `body` is JSON by default. With `"bodyFormat": "form"`, `body` is a flat map of form fields, such as `"line_items[0][price]": "{{price}}"`, sent as `application/x-www-form-urlencoded`. Stripe's API takes this form.
- `url` is `https://host/path`. Put query fields in `query`, not in the URL.
- `{{name}}` fills a whole path segment, query value, header value, or body value with a declared input. Inputs are `integer` (`min`, `max`), `enum` (`values`), `boolean`, or `string` (`maxLength`).
- `{{name}}` can also appear inside longer text, such as `"https://shop.example/paid?session={CHECKOUT_SESSION_ID}&order={{order}}"` or `"refund-{{charge}}"`. In that case, follow these rules.
  - Use only letters, digits and `_ . ~ -` in the input.
  - In a web address, place it after a plain `/`, `?` or `#` that ends the host. An encoded `%2F` doesn't end a host.
  - An input can't help spell a scheme. `"{{owner}}:{{branch}}"` is refused. Use a fixed owner, as in `"octocat:{{branch}}"`.
  - An input can't follow `%` because it could complete a code like `%2F`. For a search pattern, use `"concat('%', '{{term}}', '%')"`. The pattern `"'%{{term}}%'"` is refused.
  - Keep control characters such as tabs and newlines out of adjacent text, even when encoded. Single braces such as `{CHECKOUT_SESSION_ID}` stay as written.
- Every input is required unless it has `"optional": true`. When the app leaves an optional input out, its query field, header, form field, body member, or list item is left out. An optional input can't fill a path segment or the whole body, or sit inside a longer text.
- `secret.header` names the header that carries the secret, after an optional `prefix`. The secret must be a header secret whose allowed websites include the URL's host. `Authorization` and `Content-Type` can't be set in `headers`.
- `maxResponseBytes` defaults to 192 KiB, which is also the most it can be. The answer must be uncompressed JSON in UTF-8, nested at most 64 levels deep. Each call times out after 10 seconds.
- `access` is `"owner"`, the default, or `"viewers"`. An `"owner"` call runs only for the owner. A `"viewers"` call runs for anyone who can open the app, including visitors on a share link, and spends the owner's secret.
- `status` is the service's HTTP status, so check it. A refused call throws an `AppBackendError` whose `refusal.code` is one such as `external_input`, `external_secret`, or `secret_echoed`.

The owner approves these calls in the dohc window, when approving the app or sharing it. The CLI, MCP, and `dohc app stage` refuse them. Any change to `external` needs a new approval.

Where a call runs depends on the workspace and who can use the app.

- **Local approval, unsynced workspace.** Calls run on this computer with the secret in Settings > Secrets.
- **Local approval, synced workspace.** Calls run on your dohc server for you alone, using the server's copy of the secret. They stop while sync is paused. An app that creates Collection files can't call outside services there.
- **Shared app.** Calls run on your dohc server with its copy of the secret, for both share links and named recipients. A shared app that creates Collection files can't declare `external`.

Sharing requires a header secret on the server for the call's host. Sharing binds the secret as it is then.
You can replace its value. If you delete and recreate it or change its usage or websites, stop sharing the app and share it again.

**Server limits**

- Each workspace gets 120 calls in a row, then 1 per second.
- Each share link gets 30 calls in a row, then 1 every 2 seconds.
- Each workspace runs up to 8 calls at once, with 2 slots reserved for the owner.

Busy and rate-limit refusals tell everyone which limit they hit. For other refusals, visitors see only that the service is unavailable. The owner sees what to fix.

## A daily work summary (`workSummary`)

An app can show that its owner worked, without seeing the work. Add `"workSummary": true` to `app.publish.json`, then ask:

```tsx
const summary = await useApp().workSummary?.({ after: lastSeenId });
if (summary?.on) for (const arrival of summary.arrivals) show(arrival.kind, arrival.by, arrival.first);
```

- Each arrival is `{ id, kind, by, first }`. `kind` is `"page"` or `"app"`. `by` is `"person"` or `"agent"`. `first` is true the first time that pair arrives since the switch went on.
- Asking with `after` marks every arrival up to that id seen, and returns only later ones. Store the highest id you showed, and pass it next time.
- Work counts from the moment the owner turns on **Work summary**. A finished local day brings at most two arrivals plus one first. At most three wait.
- The answer is `{ on: false }` until the owner turns on **Work summary** under **… → App access**, and after the approval ends. It is always off unless the app is open on Main in a canvas widget.
- `useApp().openAccess?.()` opens the app's review card so the owner can turn it on. Call it from a click. It returns false without one.

Only the owner approves such an app, in the dohc window. The CLI, MCP, and `dohc app stage` approval refuse it, and it can't be shared or used as a Personal app.

## Messages to the owner's agent (`agent`)

An app can ask its owner's agent for help when the owner presses one of its buttons. Add `"agent": true` to `app.publish.json`, then call from the click handler:

```tsx
const answer = await useApp().askAgent?.({ text: "The bridge puzzle is stuck. What should Tock try?" });
```

- `"sent"` means dohc posted `text` under the app's name in the owner's chat with their first enabled agent. It wakes only that agent and opens the chat beside the app. An @name in the text wakes nobody else.
- Without `text`, nothing is sent. If an agent is on, the result is `"ready"`.
- `"setup"` means no agent is on. dohc opens Agents in Settings at the disabled agent or at Add agent.
- `"busy"` means a message is sending or this widget sent one in the last 10 seconds.
- `"unavailable"` means the app had no recent click, Enter or Space press, lacks approval for `agent` or isn't open on Main in a canvas widget. Arrow keys don't count.

If supplied, `text` must be nonempty, with at most 2000 characters and no control characters except line breaks. A refusal names the limit and the length used.

Only the owner approves such an app, in the dohc window. The CLI, MCP, and `dohc app stage` approval refuse it, and it can't be shared or used as a Personal app.

## Opening a file from the app's folder

Call `useApp().openFile?.({ path: "notes/day-1.md" })` after a click or key press in the app to open a file beside it.
Use a path relative to the app's folder. No entry in `app.publish.json` is needed.

The call returns false unless the app is open on Main in a canvas widget.
It also returns false for `..`, absolute paths and any path or link that leads outside the app folder.

## Who signed in on a share link (`useAppUser`)

A share link's visitor can sign in to an app with a 6-digit code sent to their email address. Add `"signIn": true` to `app.publish.json` to allow it. The owner's Review card shows it.

```tsx
const { user, canSignIn, signIn, signOut } = useAppUser();
```

- `user` is `undefined` while loading, `null` when nobody signed in, and `{ appUserId, email }` after a sign-in. A row rule's `caller.id` holds that `appUserId`.
- One sign-in covers the apps on that link that allow it. The person who shared it can see the email address with `dohc app users`, and remove a person with `dohc app removeUser`. A removed person's records stay, but if they sign in again they start with none.
- `canSignIn` is true on a share link, for an app with `"signIn": true`, and in the visitor preview below. On a link to a person by name, it is false and `user` is `null`.
- Call `signIn()` or `signOut()` from a click or key press. They return false without one or where nobody can sign in. They open the link's page, which takes the address and code, then reopens the app.
- An action with a `caller.id` rule refuses a signed-out visitor. The app gets an `AppBackendError` whose `refusal.code` is `sign_in_required`.

**Preview a visitor's access.** In an unsynced workspace, you can preview an app with `"signIn": true` that uses a Collection's actions.
On the widget in the dohc window, open **…** and choose **Signed-out visitor**, **Visitor A** or **Visitor B** under **View as**.

The app gets only a link visitor's access. In preview, `signIn()` switches to Visitor A without a code and `signOut()` switches to the signed-out visitor.
**Anything a visitor saves in preview goes into your Collections.**

## Sandbox limits, clipboard, printing, and fullscreen

Local and published apps run in an opaque-origin `srcdoc` iframe (`window.origin === "null"`) without `allow-same-origin` or `allow-modals`.
This separates app code from session credentials and blocks modal spam.

- **Storage APIs.** `sessionStorage`, `localStorage`, `indexedDB`, and `document.cookie` throw `SecurityError` in an opaque origin. Keep transient UI state in React state or memory, and save durable data in an approved Collection.
- **Clipboard.** Use `copyText(text)` from `dohc/app` in a click or key handler. After a recent click or key press, the trusted host bootstrap writes up to 65,536 UTF-8 bytes, at most once per 1 s. Calling `navigator.clipboard.writeText` inside the frame fails and logs a Chromium Permissions Policy error, which fails `verifyFrontend`.
- **Printing.** Use `print()` from `dohc/app` in a click or key handler. The trusted host bootstrap prints the frame with its `@media print` styles at most once per 5.5 s. The sandbox blocks `window.print()` because it omits `allow-modals`.
  - If a report scrolls inside a fixed-height container (`height: 100vh; overflow: auto`), expand it in `@media print` (`height: auto; overflow: visible`).
  - To avoid clipping rows below the viewport, pass the expanded height to `print({ height })`. For example, use `document.documentElement.scrollHeight + (container.scrollHeight - container.clientHeight)`, up to 50,000 CSS px.
  - For a standalone file, export HTML through `allow-downloads`.
- **Fullscreen.** Fill the frame with CSS (`height: 100vh`). Offer full screen only when `document.fullscreenEnabled` is `true`, from a click or key handler. Share links allow this. In a canvas widget or `verifyFrontend`, `document.fullscreenEnabled` is `false`. Calling `requestFullscreen()` rejects and logs a Permissions Policy console error, which fails `verifyFrontend`.
- **IntersectionObserver.** Without a `root`, an observer ignores `rootMargin`, because the frame's origin differs from the page around it. To load content before it scrolls into view, pass `root: document` or the scrolling element.
- **Failures in Notices.** After your own error toast, call `notice({ message, detail })` from `dohc/app` so the failure stays in dohc's Notices after the toast is gone. On the canvas, dohc shows the app's name and your message as plain text. `message` is one line of up to 200 characters and `detail` one line of up to 500. It resolves `true` when dohc recorded the row, and `false` on a share link, in a browser, while another notice is on its way, or within 5 s of the last recorded notice.
- **Stale queries and rate limits.** `useDatasetQuery` and `useDatasetPages` cancel queued superseded requests when their operation, dataset, or input changes. A read waits up to 10 s for its turn when calls run out, two reads at a time, and leaves the last call for a save. When a request still hits a rate limit (`error.status === 429`), `error.message` names the limit, unit, usage window, and retry timing, and `error.retryAfterMs` gives the retry delay in milliseconds when known. `await appBudget()` returns the host's budget: how many requests can be in flight, and the burst and refill of operation calls and of file reads, which have their own budget. The client sends waiting calls before waiting file reads and keeps one slot free for calls, so a save never waits behind a wall of photos.
