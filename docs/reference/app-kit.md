# Built-in app kit

Use React, form controls, charts, and Collection queries without installing packages. dohc includes fixed versions of these modules. You can import them directly in your app.

Start with the [smallest working example](#minimal-example) or find an import below. From a terminal, [`dohc-dev my-app --new`](../../apps/desktop/src/dev/README.md#start-a-new-app) writes a working app with its own Collection and editor types.

The `dohc/*` modules are [MIT licensed](https://github.com/dohchq/dohc/blob/main/packages/app-kit/LICENSE), so you can use them in closed-source apps if you include the license notice. The icons in `dohc/icons` keep [Lucide's license](https://lucide.dev/license).

## Available imports

| Specifier | Purpose |
| --- | --- |
| `react`, `react/jsx-runtime` | React 19 hooks and JSX runtime |
| `react-dom`, `react-dom/client` | ReactDOM (`createRoot`, `createPortal`) |
| `dohc/app` | MessageChannel backend client, hooks, and host helpers (`AppProvider`, `useApp`, `useDatasetQuery`, `useDatasetPages`, `useDatasetMutation`, `createAppClient`, `mutationKey`, `appBudget`, `copyText`, `print`, `notice`, `useAppUser`, `AppBackendError`) |
| `dohc/ui` | Optional light and dark themed layout, data, and form components (`AppShell`, `PageHeader`, `Grid`, `Stack`, `Card`, `StatCard`, `Tabs`, `DataTable`, `Badge`, `ProgressBar`, `Callout`, `EmptyState`, `Skeleton`, `Button`, `Field`, `Input`, `Select`, `Textarea`, `DateField`, `Checkbox`, `Modal`, plus currency/number/percent/date formatters). `playEffect` marks a change, a finished action, or a refusal ([Effects](#effects)). `Button`, `Checkbox`, `Input`, `Select`, and `Textarea` accept `ref`. `Tone` supports `"neutral"`, `"info"`, `"success"`, `"warning"`, and `"danger"`. `Badge` supports `dot`, `Button` supports `loading` and `iconOnly`, `Field` supports `required` and wires `aria-invalid` on errors, `Checkbox` supports `description`, and `Modal` supports `description` and `size` (`"sm" \| "md" \| "lg"`). `DateField` takes and returns `YYYY-MM-DD`, with optional `min` and `max`: ArrowUp and ArrowDown step one day, and `onChange` gets `""` while the text is not a real date inside the bounds |
| `dohc/charts` | Responsive SVG charts with light and dark tokens: interactive `LineChart`, `BarChart`, and `DonutChart` (single-tab-stop arrow-key navigation), plus non-interactive `Sparkline`. `LineChart` supports `curve="smooth"` (default `"linear"`) and `markerIndex`, which draws a rule at one label, such as a replay's current step |
| `dohc/icons` | A curated set of [Lucide](https://lucide.dev) icons as React components (for example `Plus`, `Trash2`, `X`, `ZoomIn`, `PanelRight`, `Play`, `Receipt`, `CalendarDays`). Only the icons an app imports end up in its bundle |
| `dohc/money` | Exact money in whole minor units (cents): `formatCents(123400, { currency: "EUR", locale: "de-DE" })` gives `1.234,00 €` without floating-point rounding, and `parseCents("$1,234.50")` gives `123450`, or `null` for text that isn't an exact amount |
| `dohc/csv` | RFC 4180 `parseCsv(text)` for quoted fields, embedded line breaks, and a leading byte order mark, and `toCsv(rows)`, which prefixes text cells that start with `=`, `+`, `-`, `@`, tab, or carriage return with `'` so spreadsheets don't run them as formulas. Pass amounts as numbers so negative values stay numeric |

The prefixes `react`, `react-dom`, `scheduler`, and `dohc` are reserved. Do not map them in `app.publish.json`'s `packageMap`.

## Styles and theming

`dohc/ui` is optional. New apps start with plain React and `src/styles.css` so each app owns its own visual design, layout, and density. Use app-owned CSS by default, especially for public share links, full-viewport workbenches, and custom tools. Import `dohc/ui` when you want ready-made light and dark controls for a quick workspace utility or internal view.

- Importing only `react`, `dohc/app`, `dohc/icons`, `dohc/money`, or `dohc/csv` adds no CSS.
- Importing `dohc/ui` bundles the kit's light and dark styles into `bundle.css`. You can import individual controls such as `Modal`, `Button`, or `DateField` without using `AppShell`.
- Importing only `dohc/charts` bundles the `--kit-*` tokens and chart rules without resetting page styles.
- Every app page starts with a sans-serif font and `border-box` sizing in `@layer dohc-frame`. `dohc/ui` and `dohc/charts` place every rule, from `:root` tokens to `.kit-*` controls, in `@layer dohc-kit`. Unlayered rules in your app's CSS, and Tailwind utilities, override both layers regardless of import order. Put element resets such as `button { font: inherit; color: inherit; }` in `@layer base`, which sits under `dohc-kit`; unlayered, they override kit controls too.
- To theme `dohc/ui` or `dohc/charts` controls to match your app, override `--kit-*` tokens in `:root` (for example `--kit-bg`, `--kit-panel`, `--kit-panel-2`, `--kit-line`, `--kit-ink`, `--kit-muted`, `--kit-accent`, `--kit-on-accent`, `--kit-radius`, and `--kit-font-sans`). Set `color-scheme` on `:root` and add matching overrides inside `@media (prefers-color-scheme: dark)` when your app supports both themes.

## Tailwind CSS

An app stylesheet that starts with `@import "tailwindcss";` gets Tailwind CSS 4.3.3, built into `bundle.css` when the app is compiled. No install or config file is needed.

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

When a reload fails, `data` and `revision` keep the last good answer and `error` says why, so a page that calls `reload()` on a timer keeps showing data through one failed request. `data` clears when the operation, input, or Collection changes.

## Effects

dohc marks a change, a finished action, and a refusal with short effects on its canvas and lists. `dohc/ui` has the same three for your app. They are opt-in: an app that uses none of them looks as it did before.

**The one rule:** play an effect only for something that really happened, on the thing it happened to. Never play one on load, on a timer, or to draw attention. When time alone makes something true, such as an item turning overdue while the page is open, call `playEffect(element, "changed")` yourself: dohc and `outsideChanges` only know about changed data. An effect adds to the words on screen, such as an error message, and never replaces them.

| Effect | Means | Looks like |
| --- | --- | --- |
| `"changed"` | Someone or something else changed this value | One soft tint that fades in 0.9 s |
| `"done"` | The action the person took here finished | A quick settle into place |
| `"refused"` | The action the person took here was refused | A shake of a few pixels |

With reduced motion, each one holds a still tint or outline for 1.5 s instead.

```tsx
import { useDatasetMutation, useDatasetQuery } from "dohc/app";
import { Button, DataTable, Field, Input, playEffect } from "dohc/ui";

const expenses = useDatasetQuery<ExpenseRow[]>("listExpenses");

// Marks the cells that differ when someone else changes the list.
<DataTable rows={expenses.data ?? []} outsideChanges={expenses.outsideChanges} {...table} />;

// Shakes the control each time `refusals` goes up. Raise it when a submit is refused because of this field.
<Field label="Amount" error={error} refusal={refusals}>
  <Input value={amount} onChange={(event) => setAmount(event.target.value)} />
</Field>;

// Anything else: pass the element.
playEffect(saveButton.current, "done");
```

- `outsideChanges`, from `useDatasetQuery` and `useDatasetPages`, is `{ count, waiting, source }`. `count` goes up when a newer answer holds a change this app did not make itself. The first answer never counts, and `count` starts at 0 again when the operation, input, or Collection changes, which gives it another `source`. `waiting` is true while the answer shown may hold one and a write of the app's own is still out.
- `count` covers any change to the Collection, so this query's answer can be the same as before. `DataTable` compares the rows and marks only what differs. Compare your own values the same way before you call `playEffect(element, "changed")`, with the values from before `waiting` became true.
- Send writes with `useDatasetMutation`, or give `client.invoke` a key. Send reads with a query hook or `client.read`. A write without a key counts as someone else's change, and a read with its own key can hide one.
- When one answer brings the app's own write and someone else's together, or someone else's lands while the app's own write is still out, both are marked. So is an own write that timed out or was cancelled but still saved. The app's own write that changes nothing can hide someone else's change saved at the same moment.
- `DataTable` marks a whole row when it is new, or when no column's `sortValue` or `key` shows the difference. It marks the table once when more than 6 cells or rows differ, or when rows only left it. A change to a row the search hides counts too, and its mark waits until the row shows.
- Pass `playEffect` one small element, such as a value, a button, or a row. A `"changed"` tint on an input or image marks the box around it.
- The tint is the element's `::after`, and the element is `position: relative` while it shows. For an element that has its own `::after` or holds absolutely positioned content, pass a wrapper.
- A `"changed"` effect waits until its element can be seen, such as when its tab opens or the page is visible again, and then plays once.
- Override `--kit-changed` to use another tint.

## Paged reads

`useDatasetPages` reads every page of an operation that pages with `nextCursor`, such as a generated row-list read (`ExpensePage` is defined in [Typed rows and operations](#typed-rows-and-operations)). It sends `input` for the first page, then `{ ...input, after: nextCursor }` until `nextCursor` is `null`, and returns the pages in order. It has the same options, live updates, and `reload` as `useDatasetQuery`.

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

`version` is the app level: the oldest dohc features the app needs. Set it to 8, the current level. An older dohc refuses the app and asks the person to update dohc instead of failing to build it. See [app level](workspace-file-versions.md#app-level).

`inputs` and `packageMap` are optional. When `inputs` is omitted, dohc includes the supported source files in the app folder and leaves out `app.publish.json`, `dataset.json`, co-located Collection schemas and operations, strict Collection subfolders, top-level `changes/` and `revisions/`, `collection.yaml`, `automations.yaml`, `package.json`, `dohc.json`, `tsconfig*.json`, `*.test.*`, `*.spec.*`, dotfiles, and `node_modules`. Relative script imports without extensions (for example `./Summary` or `./date.utils`) resolve unambiguously across `.tsx`, `.ts`, `.jsx`, `.js`, and `index.*`.

A Collection binding can name operations directly and omit `revision` and `revisionSha256`; dohc pins them to the Collection's currently approved revision when preparing the app:

```json
{
  "version": 8,
  "entryPath": "main.tsx",
  "dataset": {
    "kind": "dataset",
    "datasetPath": "expenses/dataset.json",
    "operations": ["listExpenses", "addExpense"]
  }
}
```

## Field names (`fieldNames`)

A generated operation takes field IDs. With `"fieldNames": true` on the binding, the app sends field names and gets them back:

```json
{
  "version": 8,
  "entryPath": "main.tsx",
  "dataset": {
    "kind": "dataset",
    "datasetPath": "expenses/dataset.json",
    "operations": ["listExpenses", "addExpense"],
    "fieldNames": true
  }
}
```

```tsx
type Expenses = { rows: { id: string; values: { Merchant: string; Amount: number } }[] };

const largest = useDatasetQuery<Expenses>("listExpenses", {
  sort: { field: "Amount", direction: "desc" },
});
const addExpense = useDatasetMutation("addExpense");
await addExpense.mutate({ values: { Merchant: "Corner shop", Amount: 4.5 } });
```

- `filters`, `sort`, `range`, and `group` take `field` in place of `fieldId`. `groupBy` takes a name, and `values` is keyed by name.
- It covers the operations dohc wrote. An operation you wrote gets its input, and returns its result, unchanged.
- Write yours as `globalThis.operations.name = …`, or together in one `globalThis.operations = { … }`. If the source adds any another way, such as with a loop, a spread, or `Object.assign`, or names a variable `operations`, dohc can't tell whose code runs, and every operation of that Collection uses field IDs.
- An app uses the names from the rules it was approved with, so it keeps working after someone renames a field. Prepare it again to use the new names.
- A wrong name changes nothing. The Collection's owner is told which fields the operation takes. Anyone else is told only which name was wrong, or to sign in first where a row rule needs it.
- In an app with several Collections, each binding sets its own. Personal apps cannot use it.
- `dohc dataset types` describes `values` by field ID.

## Multi-Collection apps (`datasets`)

An app can bind between 1 and 16 Collections on the same host by replacing `dataset` with a `datasets` map keyed by lowercase alias (`^[a-z][a-z0-9_-]{0,63}$`, excluding the reserved names `constructor` and `prototype`). Each alias maps to one Collection reference and cannot share a `datasetId` with another alias. Share links, Member apps, and phone apps take `datasets` too, and hear when any of their Collections changes.

```json
{
  "version": 8,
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

Collection definitions can use `formatVersion: 2` to declare tables, fields, and operations by SQL name instead of hand-writing UUIDs. `schemaPath` and `operationsPath` resolve relative to the `dataset.json` folder (defaulting to `schema.sql` and `operations.js`), and `schemaPath` must stay in that folder or a generated `revisions/` subfolder. Operation `access` defaults to `"owner"`. dohc derives stable RFC 4122 UUIDv5 identifiers from `datasetId` and the SQL names (or button display names) and validates the normalized definition under the same rules and 256 KB limit as `formatVersion: 1`. Before renaming a table, column, button, or operation on an existing Collection, pin its explicit `tableId`, `fieldId`, or `operationId` (renaming a table's `sqlName` also changes derived `fieldId`s for every column and button in that table, so pin those `fieldId`s too), and update any name-based `app.publish.json` bindings that reference renamed operations or fields. When passing a `formatVersion: 2` definition to `dohc dataset create`, include explicit workspace-relative `schemaPath` and `operationsPath`.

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

With [`dohc-dev`](../../apps/desktop/src/dev/README.md#types-in-your-editor), the hooks know your Collections' operations by themselves. `useDatasetQuery("listExpenses")` returns that operation's rows, and a wrong operation name, field or value is a type error. Leave out the hooks' type arguments to get this. A call with its own, such as `useDatasetQuery<Row[]>("listExpenses")`, takes any operation and input and returns what you named. `DatasetInput<"name">` and `DatasetOutput<"name">` from `dohc/app` are the same types by name, with the alias second in an app with several Collections:

```tsx
import { useDatasetPages, type DatasetOutput } from "dohc/app";

type Expense = DatasetOutput<"listExpenses">["rows"][number];
const { data } = useDatasetPages("listExpenses", { sort: { field: "Amount", direction: "desc" } });
```

- They cover the operations dohc wrote, by field name with `fieldNames` and by field ID without it. An operation of your own takes and returns `unknown` until it has a [contract](#typed-actions).
- A `groupBy` read returns groups instead of rows, so name its type yourself: `useDatasetQuery<Groups>("listExpenses", { groupBy: "Category", limit: 8 })`.
- A name or alias your code only has when it runs, such as a `string`, isn't checked, and `data` is `unknown`. A query that leaves out an input its operation needs isn't caught either.
- `useApp()`'s `invoke` and `read` aren't typed this way.

Without dohc-dev, `dohc dataset types` writes TypeScript declarations for a Collection's approved revision to `.dohc/types/<name>-<datasetId>.d.ts` at the workspace root and returns the exact `path`. `<name>` comes from the Collection's folder, for example `.dohc/types/expenses-11111111-1111-4111-8111-111111111101.d.ts` for `expenses/dataset.json`.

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
    "output": { "object": { "status": { "enum": ["open", "done"] } } },
    "checked": true
  }
}
```

A type is `"string"`, `"number"`, `"boolean"`, `"unknown"`, `{ "enum": [...] }` with up to 64 strings, numbers, or booleans, `{ "array": type }`, `{ "nullable": type }`, or `{ "object": { "key": type }, "optional": ["key"] }` with 1 to 64 keys. A contract nests at most 8 levels and holds at most 256 types. `Output` types the action's `result`, inside the reply's `{ result, revision, replayed }`:

```tsx
import type { Input, Output } from "../.dohc/types/tasks-11111111-1111-4111-8111-111111111101";

const setStatus = useDatasetMutation<Input<"setStatus">, Output<"setStatus">>("setStatus");
```

With `"checked": true`, dohc holds every caller to the contract. It refuses input that doesn't fit before the action runs, including a key the contract doesn't name. It refuses a result that doesn't fit before anything is saved, though a result may hold more than the contract names. The owner and their agent read what was wrong and what the action takes. Everyone else hears only that the action can't take that input, or that it did not work. Undo is held to it too, so the contract of an action that `reversedBy` names must still take every `undo` value saved before. Without `checked`, a contract only gives types, so check input in the action's own code and refuse what it can't take.

An app can't run an action with `"needsApproval": true`. It is refused with the code `needs_approval`. See [Ask a person before an action runs](../how-to/app-backend.md#ask-a-person-before-an-action-runs).

When an owner reviews a change, an app built on an action is marked **Needs update** if the action stops accepting input it took before, can return output the app doesn't expect, or starts to need a person's yes. A change to a contract alone keeps the app's approval. Type the results of actions without a contract with `Row`, `fields`, or your own types.

## Staging an app and its Collections together

To create or update bound Collections and approve an app in one owner review, run `dohc app stage`:

```bash
dohc app stage '{"workspaceId":"<workspaceId>","appRoot":"personal-control-tower"}'
```

- Staging is read-only on workspace files and stores the staged review locally under `.dohc/local/staged-apps/`.
- Every new or updated Collection is preflighted and the app is compiled before anything is saved.
- Operations-only updates to an existing Collection need no migration file (`migrationPath` defaults to `null`, running an in-memory `SELECT 1;` no-op migration). Pass `"migrations": { "<alias-or-datasetPath>": "<migration.sql>" }` when a Collection's schema changed.
- Open the app in dohc and choose **App access** to inspect every new/updated Collection and app capability in one card, then click **Approve and open** (or **Discard**). Interrupted approvals resume cleanly from per-step receipts without repeating already-applied Collections.
- See `examples/personal-control-tower` for a complete two-Collection example (`expenses` and `workouts`).

## Calling outside services with a workspace secret (`external`)

An app can call an outside API with a secret from **Settings > Secrets** without the secret reaching the app. Declare each request in `app.publish.json`:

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
- `{{name}}` can also sit inside a longer text, such as `"https://shop.example/paid?session={CHECKOUT_SESSION_ID}&order={{order}}"` or `"refund-{{charge}}"`. There the input may hold only letters, digits, and `_ . ~ -`, and inside a web address it must come after a plain `/`, `?`, or `#` that ends the host. An encoded `%2F` doesn't end a host, and an input can't help spell a scheme, so `"{{owner}}:{{branch}}"` is refused; write a fixed owner, as in `"octocat:{{branch}}"`. An input can't follow `%` either, since it could finish a code such as `%2F`; for a search pattern, write `"concat('%', '{{term}}', '%')"` rather than `"'%{{term}}%'"`. Text next to an input can't hold a control character such as a tab or newline, written out or encoded. Single braces such as `{CHECKOUT_SESSION_ID}` stay as written.
- Every input is required unless it has `"optional": true`. When the app leaves an optional input out, its query field, header, form field, body member, or list item is left out. An optional input can't fill a path segment or the whole body, or sit inside a longer text.
- `secret.header` names the header that carries the secret, after an optional `prefix`. The secret must be a header secret whose allowed websites include the URL's host. `Authorization` and `Content-Type` can't be set in `headers`.
- `maxResponseBytes` defaults to 192 KiB, which is also the most it can be. The answer must be uncompressed JSON in UTF-8, nested at most 64 levels deep. Each call times out after 10 seconds.
- `access` is `"owner"`, the default, or `"viewers"`. An `"owner"` call runs only for the owner. A `"viewers"` call runs for anyone who can open the app, including visitors on a share link, and spends the owner's secret.
- `status` is the service's HTTP status, so check it. A refused call throws an `AppBackendError` whose `refusal.code` is one such as `external_input`, `external_secret`, or `secret_echoed`.

The owner approves these calls in the dohc window, when approving the app or sharing it. The CLI, MCP, and `dohc app stage` refuse them. Any change to `external` needs a new approval.

Where the calls run:

- An app approved on this computer, in a workspace that isn't synced, runs them on this computer with the secret in Settings > Secrets.
- A shared app runs them on your dohc server, with the server's copy of the secret. This covers share links, the people the app is shared with, and the phone, which opens shared apps only. Sharing is refused until the secret is on the server as a header secret for the call's host. Sharing binds the secret as it is then: you can replace its value, but if you delete the secret and add it again, or change its usage or websites, stop sharing the app and share it again.
- In a synced workspace, an app approved on this computer runs them on your dohc server, for you alone, with the server's copy of the secret. They stop while sync is paused. An app that creates Collection files can't call outside services there.
- A shared app that creates Collection files can't declare `external`.

The server allows each workspace 120 calls in a row, then 1 each second, and each share link 30 in a row, then 1 every 2 seconds. A workspace runs at most 8 calls at once, and 2 of those are kept for the owner. A busy or rate-limit refusal names the limit, for visitors too. For any other refusal, visitors see only that the service isn't available, and the owner sees what to fix.

## A daily work summary (`workSummary`)

An app can show that its owner worked, without seeing the work. Add `"workSummary": true` to `app.publish.json`, then ask:

```tsx
const summary = await useApp().workSummary?.({ after: lastSeenId });
if (summary?.on) for (const arrival of summary.arrivals) show(arrival.kind, arrival.by, arrival.first);
```

- Each arrival is `{ id, kind, by, first }`. `kind` is `"page"` or `"app"`. `by` is `"person"` or `"agent"`. `first` is true the first time that pair arrives since the switch went on.
- Asking with `after` marks every arrival up to that id seen, and returns only later ones. Store the highest id you showed, and pass it next time.
- Work counts from the moment the owner turns on **Work summary**. A finished local day brings at most two arrivals plus one first. At most three wait.
- The answer is `{ on: false }` until the owner turns on **Work summary** in the app's review card, and after the approval ends. It is always off unless the app is open on Main in a canvas Widget.
- `useApp().openAccess?.()` opens the app's review card so the owner can turn it on. Call it from a click. It returns false without one.

Only the owner approves such an app, in the dohc window. The CLI, MCP, and `dohc app stage` approval refuse it, and it can't be shared or used as a Personal app. The phone gets it without `workSummary`, so its copy there always answers `{ on: false }`.

## Messages to the owner's agent (`agent`)

An app can ask its owner's agent for help when the owner presses one of its buttons. Add `"agent": true` to `app.publish.json`, then call from the click handler:

```tsx
const answer = await useApp().askAgent?.({ text: "The bridge puzzle is stuck. What should Tock try?" });
```

- With `text`, dohc posts it in the owner's chat with their first agent that is on, shown under the app's name, wakes only that agent, and opens the chat beside the app. The answer is `"sent"`. An @name in the text wakes no one else.
- Without `text`, nothing is sent. The answer is `"ready"` when an agent is on.
- With no agent on, dohc opens Agents in Settings, at the agent that is off or at Add agent, and answers `"setup"`.
- `"busy"` means a message is sending, or one was sent from this Widget in the last 10 seconds. `"unavailable"` means there was no click, Enter, or Space in the app just before, the app has no approval for `agent`, or it isn't open on Main in a canvas Widget. An arrow key isn't a press.
- `text` must not be empty, holds at most 2000 characters, and has no control characters other than line breaks. A refusal names the limit and the length used.

Only the owner approves such an app, in the dohc window. The CLI, MCP, and `dohc app stage` approval refuse it, and it can't be shared or used as a Personal app. The phone gets it without `agent`, so its copy there always answers `"unavailable"`.

## Opening a file from the app's folder

`useApp().openFile?.({ path: "notes/day-1.md" })` opens a file from the app's own folder beside the app, after a click or key press in the app. The path is relative to the app's folder. It returns false for a path outside it, including `..`, an absolute path, or a link that leads out, and when the app isn't open on Main in a canvas Widget. It needs no entry in `app.publish.json`.

## Who signed in on a share link (`useAppUser`)

A share link's visitor can sign in to an app with a 6-digit code sent to their email address. Add `"signIn": true` to `app.publish.json` to allow it. The owner's Review card shows it.

```tsx
const { user, canSignIn, signIn, signOut } = useAppUser();
```

- `user` is `undefined` while loading, `null` when nobody signed in, and `{ appUserId, email }` after a sign-in. A row rule's `caller.id` holds that `appUserId`.
- One sign-in covers the apps on that link that allow it. The person who shared it can see the email address with `dohc app users`, and remove a person with `dohc app removeUser`. A removed person's records stay, but if they sign in again they start with none.
- `canSignIn` is true on a share link, for an app with `"signIn": true`, and in the visitor preview below. On the phone and on a link to a person by name, it is false and `user` is `null`.
- In the dohc window, you can preview an app as its link's visitor when it has `"signIn": true` and uses a Collection's actions, in a workspace that doesn't sync. Choose **View as** in the app's tab, then a signed-out visitor, Visitor A, or Visitor B. The app gets only what a link's visitor gets. `signIn()` there switches to Visitor A with no code, and `signOut()` to the signed-out visitor. What a visitor saves in the preview is saved in your Collections.
- `signIn()` and `signOut()` leave the app for the link's page, which takes the address and code, then opens the app again. Call them from a click or key press. They return false without one, or where nobody can sign in.
- An action with a `caller.id` rule refuses a visitor who hasn't signed in. The app gets an `AppBackendError` whose `refusal.code` is `sign_in_required`.

## Sandbox limits, clipboard, printing, and fullscreen

Published and local apps run inside an opaque-origin `srcdoc` iframe (`window.origin === "null"`) without `allow-same-origin` or `allow-modals`. That isolation keeps app code separate from session credentials and stops modal spam, and it affects app code in these ways:

- **Storage APIs.** `sessionStorage`, `localStorage`, `indexedDB`, and `document.cookie` throw `SecurityError` in an opaque origin. Keep transient UI state in React state or memory, and save durable data in an approved Collection.
- **Clipboard.** Calling `navigator.clipboard.writeText` inside the app frame fails and logs a Chromium Permissions Policy console error, which fails `verifyFrontend`. Use `copyText(text)` from `dohc/app` inside a click or key handler instead. The trusted host bootstrap writes up to 65,536 UTF-8 bytes after a recent user click or key press, at most once per 1 s.
- **Printing.** Calling `window.print()` inside the app frame is blocked because the sandbox omits `allow-modals`. Use `print()` from `dohc/app` inside a click or key handler so the trusted host bootstrap prints the app frame with its `@media print` styles, at most once per 5.5 s. When a report scrolls inside a fixed-height container (`height: 100vh; overflow: auto`), expand that container in `@media print` (`height: auto; overflow: visible`) and pass the expanded height with `print({ height })` (for example `document.documentElement.scrollHeight + (container.scrollHeight - container.clientHeight)`, up to 50,000 CSS px) so rows below the viewport are not clipped. On mobile WebViews where the OS print sheet is unavailable, or when people need a standalone file, export HTML through `allow-downloads`.
- **Fullscreen.** On a share link, the frame allows full screen after a click or key press. In dohc's own tab and in `verifyFrontend`, it doesn't: `document.fullscreenEnabled` is `false`, and `requestFullscreen()` rejects and logs a Permissions Policy console error, which fails `verifyFrontend`. Fill the frame with CSS (`height: 100vh`), and offer full screen only when `document.fullscreenEnabled` is `true`, from a click or key handler.
- **IntersectionObserver.** Without a `root`, an observer ignores `rootMargin`, because the frame's origin differs from the page around it. To load content before it scrolls into view, pass `root: document` or the scrolling element.
- **Failures in Notices.** After your own error toast, call `notice({ message, detail })` from `dohc/app` so the failure stays in dohc's Notices after the toast is gone. In dohc's own app tab, it adds one row for the app, which names the app and shows your text as plain text, and its Try again opens the app. A newer notice replaces the app's row. `message` is one line of up to 200 characters and `detail` one line of up to 500. It resolves `true` when dohc recorded the row, and `false` on a share link, in a browser, while another notice is on its way, or within 5 s of the last recorded notice.
- **Stale queries and rate limits.** `useDatasetQuery` and `useDatasetPages` cancel queued superseded requests when their operation, dataset, or input changes. A read waits up to 10 s for its turn when calls run out, two reads at a time, and leaves the last call for a save. When a request still hits a rate limit (`error.status === 429`), `error.message` names the limit, unit, usage window, and retry timing, and `error.retryAfterMs` gives the retry delay in milliseconds when known. `await appBudget()` returns the host's budget: how many requests can be in flight, and the burst and refill of operation calls and of file reads, which have their own budget. The client sends waiting calls before waiting file reads and keeps one slot free for calls, so a save never waits behind a wall of photos.
