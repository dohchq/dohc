// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CollectionTarget } from "./collectionCall";
import { CollectionTable } from "./NamedCollections";
import { jsonResponse, settle, setControlValue } from "./testing";

const ITEM = "item-field",
  AMOUNT = "amount-field",
  NOTES = "notes-field",
  PAID = "paid-field";
type Edit = { idempotencyKey: string; value: unknown; expectedVersion: number };
type Row = { id: string; version: number; values: Record<string, unknown> };
let root: Root,
  host: HTMLElement,
  edits: Edit[],
  answers: Array<() => Response | Promise<Response>>,
  rows: Row[],
  rowRead: Promise<void> | null;

const hotel = (version: number, amount = 960): Row => ({
  id: "hotel",
  version,
  values: { [ITEM]: "Hotel", [AMOUNT]: amount, [NOTES]: "Late check-in\nRoom 4", [PAID]: null },
});

const collection = { datasetId: "trip", name: "Trip budget" };
const expenses = { tableId: "records", name: "Expenses", primaryFieldId: ITEM, canCreate: true };

function described(...tables: Record<string, unknown>[]) {
  return jsonResponse({
    ok: true,
    result: {
      ...collection,
      revision: 1,
      revisionSha256: "a".repeat(64),
      tables,
      ...(tables.some((table) => table.canDelete)
        ? { history: "1".repeat(64), supportsDeleteHistory: true }
        : {}),
    },
  });
}

function show(
  target: CollectionTarget,
  onDirty: (dirty: boolean) => void = () => {},
  search?: string,
) {
  act(() =>
    root.render(
      <CollectionTable
        {...(search
          ? { widget: { tableId: "records", view: { kind: "table" as const, search } } }
          : {})}
        target={target}
        collection={collection}
        onDirty={onDirty}
      />,
    ),
  );
}

function budget(reversible: boolean) {
  return described({
    tableId: "records",
    name: "Trip budget",
    primaryFieldId: null,
    canCreate: false,
    canDelete: false,
    fields: [
      { fieldId: ITEM, name: "Item", type: "text", editable: false, reversible: false },
      { fieldId: AMOUNT, name: "Amount", type: "number", editable: true, reversible },
      { fieldId: NOTES, name: "Notes", type: "text", editable: true, reversible },
      { fieldId: PAID, name: "Paid", type: "checkbox", editable: true, reversible },
    ],
  });
}

async function open(
  reversible = false,
  search?: string,
  describe: (reversible: boolean) => Response | Promise<Response> = budget,
) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const { operation, args } = JSON.parse(String(init?.body));
      if (operation === "collection") return describe(reversible);
      if (operation === "collectionRecords") {
        if (args.recordId) await rowRead;
        return jsonResponse({
          ok: true,
          result: { status: "ready", rows, nextCursor: null, files: {} },
        });
      }
      edits.push(args as Edit);
      return answers.shift()!();
    }),
  );
  show({ grantId: "grant" }, undefined, search);
  await settle(
    () => host.querySelector("table") !== null || /No (matching )?records/u.test(host.textContent!),
  );
}

const button = (name: string) =>
  [...host.querySelectorAll("button")].find(
    (each) => each.getAttribute("aria-label") === name || each.textContent === name,
  );
const control = () => host.querySelector<HTMLInputElement>("form input, form textarea")!;
const saved = (version: number, priorValue?: unknown) => () =>
  jsonResponse({ ok: true, result: { saved: { version, priorValue } } });
const refused = (code: string) => () =>
  jsonResponse({ ok: true, result: { refused: { code, message: "Refused." } } });
const offline = () => {
  throw new TypeError("fetch failed");
};

async function change(value: string, cell = "Edit Amount: 960") {
  act(() => button(cell)!.click());
  setControlValue(control(), value);
  act(() => host.querySelector("form")!.requestSubmit());
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  edits = [];
  answers = [];
  rows = [hotel(4)];
  rowRead = null;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("sends the same change again with the same key when dohc could not confirm a save", async () => {
  await open();
  answers.push(offline, saved(5));
  await change("1010");
  await settle(() => host.textContent!.includes("dohc could not confirm the save"));
  act(() => button("Try again")!.click());
  await settle(() => button("Edit Amount: 1010") !== undefined);
  expect(
    edits.map(({ idempotencyKey, value, expectedVersion }) => [
      idempotencyKey,
      value,
      expectedVersion,
    ]),
  ).toEqual([
    [edits[0]!.idempotencyKey, 1010, 4],
    [edits[0]!.idempotencyKey, 1010, 4],
  ]);
  expect(host.querySelector('[role="status"]')!.textContent).toBe("Saved");
});

it("reads a number typed with group marks", async () => {
  await open();
  answers.push(saved(5));
  await change("1,234");
  await settle(() => edits.length === 1);
  expect(edits[0]!.value).toBe(1234);
});

it("offers Undo only where the Collection's rules let a change be undone", async () => {
  await open(true);
  answers.push(saved(5, 960), saved(6, 1010));
  await change("1010");
  await settle(() => button("Undo") !== undefined);
  rows = [hotel(9, 1200)];
  act(() => button("Refresh")!.click());
  await settle(() => button("Edit Amount: 1200") !== undefined);
  act(() => button("Undo")!.click());
  await settle(() => edits.length === 2);
  expect(edits.map(({ value, expectedVersion }) => [value, expectedVersion])).toEqual([
    [1010, 4],
    [960, 5],
  ]);
  expect(edits[1]!.idempotencyKey).not.toBe(edits[0]!.idempotencyKey);
});

it("checks a change against the row as it was when editing began, even after Refresh", async () => {
  await open();
  answers.push(refused("stale_record"));
  act(() => button("Edit Amount: 960")!.click());
  rows = [hotel(7)];
  act(() => button("Refresh")!.click());
  await settle(() => host.querySelector("form") !== null);
  setControlValue(control(), "1010");
  expect(button("Refresh")!.disabled).toBe(true);
  act(() => host.querySelector("form")!.requestSubmit());
  await settle(() => host.textContent!.includes("This row changed since it loaded."));
  expect(edits.map(({ value, expectedVersion }) => [value, expectedVersion])).toEqual([[1010, 4]]);
  expect(control().value).toBe("1010");
});

it("supports creating and deleting records, editing multi-select and relation fields, and showing attachment filenames", async () => {
  const TAGS = "tags-field",
    OWNER = "owner-field",
    RECEIPT = "receipt-field";
  const calls: Array<{ operation: string; args: Record<string, unknown> }> = [];
  let currentRows: Row[] = [
    {
      id: "r1",
      version: 2,
      values: {
        [ITEM]: "Flight",
        [TAGS]: ["Work"],
        [OWNER]: "p-1",
        [RECEIPT]: "file_abcdef1234567890",
      },
    },
  ];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const { operation, args } = JSON.parse(String(init?.body));
      calls.push({ operation, args });
      if (operation === "collection") {
        return described({
          ...expenses,
          canDelete: true,
          fields: [
            { fieldId: ITEM, name: "Item", type: "text", editable: true, reversible: false },
            {
              fieldId: TAGS,
              name: "Tags",
              type: "multi-select",
              options: ["Work", "Urgent"],
              editable: true,
              reversible: false,
            },
            {
              fieldId: OWNER,
              name: "Person",
              type: "relation",
              relation: { many: false },
              editable: true,
              reversible: false,
            },
            {
              fieldId: RECEIPT,
              name: "Receipt",
              type: "attachment",
              editable: false,
              reversible: false,
            },
          ],
          createFields: [
            { fieldId: ITEM, name: "Item", type: "text", required: true },
            {
              fieldId: TAGS,
              name: "Tags",
              type: "multi-select",
              options: ["Work", "Urgent"],
            },
          ],
        });
      }
      if (operation === "collectionRecords") {
        return jsonResponse({
          ok: true,
          result: {
            status: "ready",
            history: "1".repeat(64),
            rows: currentRows,
            nextCursor: null,
            files: { file_abcdef1234567890: "invoice.pdf" },
            relations: { [OWNER]: { '"p-1"': "Ana", '"p-2"': "Ben" } },
          },
        });
      }
      if (operation === "collectionRelationOptions") {
        return jsonResponse({
          ok: true,
          result: {
            options: [
              { value: "p-1", label: "Ana" },
              { value: "p-2", label: "Ben" },
            ],
            nextCursor: null,
          },
        });
      }
      if (operation === "collectionCreate") {
        currentRows = [
          ...currentRows,
          { id: "r2", version: 1, values: args.values as Record<string, unknown> },
        ];
        return jsonResponse({ ok: true, result: { saved: { id: "r2", version: 1 } } });
      }
      if (operation === "collectionEdit") {
        currentRows = currentRows.map((row) =>
          row.id === args.recordId
            ? {
                ...row,
                version: row.version + 1,
                values: { ...row.values, [String(args.fieldId)]: args.value },
              }
            : row,
        );
        return jsonResponse({ ok: true, result: { saved: { version: 3 } } });
      }
      if (operation === "collectionDelete") {
        currentRows = currentRows.filter((row) => row.id !== args.recordId);
        return jsonResponse({ ok: true, result: { saved: {} } });
      }
      throw new Error(`Unexpected op ${operation}`);
    }),
  );

  show({ workspaceId: "ws-1" });
  await settle(() => host.querySelector("table") !== null);
  // Attachment shows filename and relation shows resolved label.
  expect(host.textContent).toContain("invoice.pdf");
  expect(host.textContent).toContain("Ana");

  // Edit multi-select field.
  act(() => button("Edit Tags: Work")!.click());
  const urgentBox = [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find(
    (box) => box.nextSibling?.textContent === "Urgent",
  )!;
  act(() => urgentBox.click());
  act(() => host.querySelector("form")!.requestSubmit());
  await settle(() => calls.some((c) => c.operation === "collectionEdit"));
  expect(calls.find((c) => c.operation === "collectionEdit")?.args.value).toEqual([
    "Work",
    "Urgent",
  ]);

  // Edit relation field via picker.
  act(() => button("Edit Person: Ana")!.click());
  await settle(() => host.textContent!.includes("Ben"));
  const benRadio = [...host.querySelectorAll<HTMLInputElement>('input[type="radio"]')].find(
    (radio) => radio.nextSibling?.textContent === "Ben",
  )!;
  act(() => benRadio.click());
  act(() => host.querySelector("form")!.requestSubmit());
  await settle(() => button("Edit Person: Ben") !== undefined);

  // Create new record.
  act(() => button("New record")!.click());
  const createInput = host.querySelector<HTMLTextAreaElement>("form.named-create-form textarea")!;
  setControlValue(createInput, "Dinner");
  act(() => host.querySelector<HTMLFormElement>("form.named-create-form")!.requestSubmit());
  await settle(() => host.textContent!.includes("Dinner"));

  // Delete record with inline confirm (warns deletion cannot be undone).
  act(() => button("Delete")!.click());
  expect(host.textContent).toContain("This cannot be undone.");
  act(() => button("Confirm delete")!.click());
  await settle(() => calls.some((c) => c.operation === "collectionDelete"));
  expect(calls.find((c) => c.operation === "collectionDelete")?.args.recordId).toBe("r1");
  expect(calls.find((c) => c.operation === "collectionDelete")?.args.history).toBe("1".repeat(64));
});

it("uploads attachment files on create and downloads attached files from table cells", async () => {
  const RECEIPT = "receipt-field";
  const uploads: Array<{ headers: Headers }> = [];
  const downloads: Array<Record<string, unknown>> = [];
  const creates: Array<Record<string, unknown>> = [];
  const origCreateUrl = URL.createObjectURL;
  const origRevokeUrl = URL.revokeObjectURL;
  URL.createObjectURL = vi.fn(() => "blob:download-1");
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/named/collection-attachment/upload") {
        uploads.push({ headers: new Headers(init?.headers) });
        return jsonResponse({
          ok: true,
          result: {
            file: { fileId: "file_9999999999999999", name: "receipt.pdf" },
            replayed: false,
          },
        });
      }
      if (url === "/api/named/collection-attachment/read") {
        downloads.push(JSON.parse(String(init?.body)));
        return new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: {
            "content-type": "application/octet-stream",
            "content-disposition": 'attachment; filename="invoice.pdf"',
          },
        });
      }
      const { operation, args } = JSON.parse(String(init?.body));
      if (operation === "collection") {
        return described({
          ...expenses,
          canDelete: false,
          fields: [
            { fieldId: ITEM, name: "Item", type: "text", editable: true, reversible: false },
            {
              fieldId: RECEIPT,
              name: "Receipt",
              type: "attachment",
              editable: true,
              reversible: false,
            },
          ],
          createFields: [
            { fieldId: ITEM, name: "Item", type: "text", required: true },
            { fieldId: RECEIPT, name: "Receipt", type: "attachment", required: true },
          ],
        });
      }
      if (operation === "collectionRecords") {
        return jsonResponse({
          ok: true,
          result: {
            status: "ready",
            rows: [
              {
                id: "r1",
                version: 1,
                values: { [ITEM]: "Flight", [RECEIPT]: "file_abcdef1234567890" },
              },
            ],
            nextCursor: null,
            files: { file_abcdef1234567890: "invoice.pdf" },
            relations: {},
          },
        });
      }
      if (operation === "collectionCreate") {
        creates.push(args);
        return jsonResponse({ ok: true, result: { saved: { id: "r2", version: 1 } } });
      }
      throw new Error(`Unexpected op ${operation}`);
    }),
  );

  try {
    show({ workspaceId: "ws-1" });
    await settle(() => host.querySelector("table") !== null);

    // Download existing attachment from table cell.
    act(() => button("Download")!.click());
    await settle(() => downloads.length === 1);
    expect(downloads[0]).toEqual({
      workspaceId: "ws-1",
      datasetId: "trip",
      tableId: "records",
      recordId: "r1",
      fieldId: RECEIPT,
      fileId: "file_abcdef1234567890",
    });

    // Create record with required attachment file upload.
    act(() => button("New record")!.click());
    const fileInput = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    expect(fileInput).not.toBeNull();
    const file = new File(["pdf-bytes"], "receipt.pdf", { type: "application/pdf" });
    Object.defineProperty(fileInput, "files", { value: [file], configurable: true });
    act(() => fileInput.dispatchEvent(new Event("change", { bubbles: true })));
    await settle(() => host.textContent!.includes("receipt.pdf"));
    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.headers.get("x-dohc-collection-target")).toBe('{"workspaceId":"ws-1"}');

    const textInput = host.querySelector<HTMLTextAreaElement>("form.named-create-form textarea")!;
    setControlValue(textInput, "Train");
    act(() => host.querySelector<HTMLFormElement>("form.named-create-form")!.requestSubmit());
    await settle(() => creates.length === 1);
    expect(creates[0]!.values).toEqual({ [ITEM]: "Train", [RECEIPT]: "file_9999999999999999" });
  } finally {
    URL.createObjectURL = origCreateUrl;
    URL.revokeObjectURL = origRevokeUrl;
  }
});

const writable = {
  ...expenses,
  canDelete: false,
  fields: [{ fieldId: ITEM, name: "Item", type: "text", editable: false, reversible: false }],
  createFields: [{ fieldId: ITEM, name: "Item", type: "text" }],
};

it("hides an invitation draft when a receipt is missing and the account changes", async () => {
  let sends = 0;
  let account: string | null = "ana";
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/api/account/session"))
        return jsonResponse({ user: account && { id: account, name: account } });
      const { operation } = JSON.parse(String(init?.body));
      if (operation === "collection") return sends ? offline() : described(writable);
      if (operation === "collectionRecords")
        return jsonResponse({ ok: true, result: { status: "ready", rows: [] } });
      if (operation === "collectionCreate" && ++sends > 1)
        return jsonResponse({ ok: true, result: { historyChanged: true } });
      if (operation === "collectionSaved")
        return jsonResponse({ ok: true, result: { saved: false } });
      return offline();
    }),
  );
  await act(async () =>
    root.render(
      <CollectionTable
        target={{ grantId: "gift" }}
        grantAccount="ana"
        collection={collection}
        onDirty={() => {}}
      />,
    ),
  );
  act(() => button("New record")!.click());
  setControlValue(control(), "Secret lunch");
  await act(async () => button("Save record")!.click());
  await act(async () => button("Try again")!.click());
  expect(host.textContent).toContain("Secret lunch");
  await act(async () => {
    window.dispatchEvent(new Event("pagehide"));
  });
  expect(host.textContent).not.toContain("Secret lunch");
  await act(async () => {
    window.dispatchEvent(new Event("pageshow"));
  });
  expect(host.textContent).toContain("Secret lunch");
  account = null;
  const focus = () =>
    act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
  await focus();
  expect(host.textContent).not.toContain("Secret lunch");
  account = "ana";
  await focus();
  expect(host.textContent).toContain("Secret lunch");
  account = "lee";
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  expect(host.textContent).not.toContain("Secret lunch");
  account = "ana";
  await focus();
  expect(host.textContent).not.toContain("Secret lunch");
  expect(sends).toBe(2);
});

it.each(["retry", "cancel"] as const)(
  "keeps an invitation's saved message after %s even when the table no longer loads",
  async (action) => {
    Object.defineProperties(HTMLDialogElement.prototype, {
      showModal: {
        configurable: true,
        value(this: HTMLDialogElement) {
          this.open = true;
        },
      },
      close: {
        configurable: true,
        value(this: HTMLDialogElement) {
          this.open = false;
        },
      },
    });
    try {
      let sends = 0,
        lookups = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
          const { operation, args, grantId } = JSON.parse(String(init?.body));
          if (operation === "collection" && !lookups) return described(writable);
          if (operation === "collectionRecords")
            return jsonResponse({
              ok: true,
              result: { status: "ready", rows: [], nextCursor: null, files: {} },
            });
          if (operation === "collectionCreate" && ++sends > 1)
            return jsonResponse({ ok: true, result: { historyChanged: true } });
          if (operation === "collectionSaved") {
            expect(grantId).toBe("gift");
            expect(Object.keys(args).sort()).toEqual(["datasetId", "idempotencyKey", "tableId"]);
            lookups++;
            return jsonResponse({ ok: true, result: { saved: true } });
          }
          return offline();
        }),
      );
      act(() =>
        root.render(
          <CollectionTable
            target={{ grantId: "gift" }}
            collection={{ datasetId: "trip", name: "Trip budget" }}
            onDirty={() => {}}
          />,
        ),
      );
      await settle(() => !!button("New record"));
      act(() => button("New record")!.click());
      setControlValue(control(), "Lunch");
      act(() => button("Save record")!.click());
      await settle(() => !!button("Try again"));
      if (action === "cancel") {
        act(() => button("Cancel")!.click());
        expect(host.querySelector("dialog")?.textContent).toContain("Stop checking this change?");
        act(() => button("Discard")!.click());
      } else act(() => button("Try again")!.click());
      await settle(() => !!button("OK"));
      expect(lookups).toBe(1);
      expect(sends).toBe(action === "cancel" ? 1 : 2);
      act(() => button("OK")!.click());
      expect(button("OK")).toBeUndefined();
    } finally {
      Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
      Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
    }
  },
);

it("allows a write-only invitation to create and cancel a refused first attempt without a receipt check", async () => {
  const operations: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const { operation } = JSON.parse(String(init?.body));
      operations.push(operation);
      if (operation === "collection") {
        return described(writable);
      }
      if (operation === "collectionRecords")
        return jsonResponse({ ok: true, result: { status: "unavailable" } });
      return refused("constraint")();
    }),
  );
  await act(async () =>
    root.render(
      <CollectionTable
        target={{ grantId: "gift" }}
        collection={{ datasetId: "trip", name: "Trip budget" }}
        onDirty={() => {}}
      />,
    ),
  );
  act(() => button("New record")!.click());
  setControlValue(control(), "Lunch");
  await act(async () => button("Save record")!.click());
  expect(host.textContent).toContain("Refused.");
  await act(async () => button("Cancel")!.click());
  expect(button("New record")).toBeDefined();
  expect(operations).toEqual(["collection", "collectionRecords", "collectionCreate"]);
});

it.each(["failed", "required", "another restore"] as const)(
  "keeps a shared draft for copying while its rules reload and after %s",
  async (mode) => {
    let reads = 0,
      sends = 0;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const { operation } = JSON.parse(String(init?.body));
        if (operation === "collection") {
          if (++reads === 2) {
            await held;
            if (mode === "failed") return offline();
          }
          const table = {
            ...writable,
            tableId: reads > 2 ? "other" : "records",
            canCreate: true,
            createFields: [
              { fieldId: ITEM, name: "Item", type: "text" },
              ...(mode === "required" && reads > 1
                ? [{ fieldId: "new", name: "New", type: "unsupported", required: true }]
                : []),
            ],
          };
          return described(table);
        }
        if (operation === "collectionRecords")
          return jsonResponse({ ok: true, result: { status: "ready", rows: [] } });
        if (operation === "collectionSaved")
          return jsonResponse({ ok: true, result: { saved: false } });
        if (operation === "collectionCreate" && ++sends > 1)
          return jsonResponse({ ok: true, result: { historyChanged: true } });
        return offline();
      }),
    );
    act(() =>
      root.render(
        <CollectionTable
          target={{ grantId: "gift" }}
          collection={{ datasetId: "trip", name: "Trip budget" }}
          onDirty={() => {}}
        />,
      ),
    );
    await settle(() => !!button("New record"));
    act(() => button("New record")!.click());
    setControlValue(control(), "Lunch");
    await act(async () => button("Save record")!.click());
    await act(async () => button("Try again")!.click());
    expect(reads).toBe(2);
    expect(button("Save record")?.disabled).not.toBe(false);
    await act(async () => release());
    if (mode === "another restore") {
      expect(control().value).toBe("Lunch");
      await act(async () => button("Save record")!.click());
      expect(reads).toBe(3);
    }
    expect(button("Save record")).toBeUndefined();
    expect(host.querySelector("pre")?.textContent).toContain("Lunch");
  },
);

it("locks uncertain create drafts so retries reuse the exact attempt and warns on rulesChanged", async () => {
  const creates: Array<Record<string, unknown>> = [];
  let mode: "fail" | "refuse" | "rulesChanged" | "succeed" = "fail";
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const { operation, args } = JSON.parse(String(init?.body));
      if (operation === "collection") {
        return described(
          {
            ...expenses,
            canDelete: false,
            fields: [
              { fieldId: ITEM, name: "Item", type: "text", editable: true, reversible: false },
            ],
            createFields: [{ fieldId: ITEM, name: "Item", type: "text", required: true }],
          },
          {
            tableId: "receipts",
            name: "Receipts",
            primaryFieldId: ITEM,
            canCreate: false,
            canDelete: false,
            fields: [
              { fieldId: ITEM, name: "Item", type: "text", editable: false, reversible: false },
            ],
          },
        );
      }
      if (operation === "collectionRecords") {
        return jsonResponse({
          ok: true,
          result: { status: "ready", rows: [], nextCursor: null, files: {}, relations: {} },
        });
      }
      if (operation === "collectionSaved")
        return jsonResponse({ ok: true, result: { saved: false } });
      if (operation === "collectionCreate") {
        creates.push(args);
        if (mode === "fail") throw new Error("network down");
        if (mode === "refuse") {
          return jsonResponse({
            ok: true,
            result: { refused: { code: "forbidden", message: "Temporarily paused." } },
          });
        }
        if (mode === "rulesChanged")
          return jsonResponse({ ok: true, result: { rulesChanged: true } });
        return jsonResponse({ ok: true, result: { saved: { id: "r2", version: 1 } } });
      }
      throw new Error(`Unexpected op ${operation}`);
    }),
  );

  show({ workspaceId: "ws-1" });
  await settle(() => button("New record") !== undefined);
  act(() => button("New record")!.click());
  const input = host.querySelector<HTMLTextAreaElement>("form.named-create-form textarea")!;
  setControlValue(input, "Lunch");
  act(() => host.querySelector<HTMLFormElement>("form.named-create-form")!.requestSubmit());
  await settle(() => host.textContent!.includes("dohc could not confirm the save."));
  // Draft input is locked while uncertain so the user can only retry the exact same attempt or cancel.
  expect(host.querySelector<HTMLTextAreaElement>("form.named-create-form textarea")!.disabled).toBe(
    true,
  );
  expect(button("Try again")).toBeDefined();
  // A refusal during an uncertain retry preserves the frozen attempt & locked input so regaining access reuses the same key.
  mode = "refuse";
  act(() => host.querySelector<HTMLFormElement>("form.named-create-form")!.requestSubmit());
  await settle(() => host.textContent!.includes("Temporarily paused."));
  expect(host.querySelector<HTMLTextAreaElement>("form.named-create-form textarea")!.disabled).toBe(
    true,
  );
  mode = "rulesChanged";
  act(() => host.querySelector<HTMLFormElement>("form.named-create-form")!.requestSubmit());
  await settle(() => host.textContent!.includes("while retrying an unconfirmed save"));
  expect(host.querySelector<HTMLTextAreaElement>("form.named-create-form textarea")?.value).toBe(
    "Lunch",
  );
  expect(creates).toHaveLength(3);
  expect(creates[0]!.idempotencyKey).toBe(creates[1]!.idempotencyKey);
  expect(creates[1]!.idempotencyKey).toBe(creates[2]!.idempotencyKey);
  expect(creates[0]!.revisionSha256).toBe(creates[2]!.revisionSha256);
  const table = host.querySelector<HTMLSelectElement>('select[aria-label="Table"]')!;
  act(() => {
    table.value = "receipts";
    table.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await settle(() => table.value === "receipts");
  expect(host.textContent).not.toContain("while retrying an unconfirmed save");
});

it("preserves typing during attachment upload, aborts upload on Cancel without resurrecting forms, and isolates downloads from edits", async () => {
  const RECEIPT = "00000000-0000-4000-8000-000000000098";
  const RECEIPT2 = "00000000-0000-4000-8000-000000000099";
  let resolveUpload: ((res: Response) => void) | null = null;
  let uploadAborted = false;
  let resolveDownload: ((res: Response) => void) | null = null;
  const dirtyChanges: boolean[] = [];
  const origCreateUrl = URL.createObjectURL;
  const origRevokeUrl = URL.revokeObjectURL;
  URL.createObjectURL = vi.fn(() => "blob:dl-test");
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/named/collection-attachment/upload") {
        init?.signal?.addEventListener("abort", () => {
          uploadAborted = true;
        });
        return await new Promise<Response>((resolve) => {
          resolveUpload = resolve;
        });
      }
      if (url === "/api/named/collection-attachment/read") {
        return await new Promise<Response>((resolve) => {
          resolveDownload = resolve;
        });
      }
      const { operation } = JSON.parse(String(init?.body));
      if (operation === "collection") {
        return described({
          ...expenses,
          canDelete: false,
          fields: [
            { fieldId: ITEM, name: "Item", type: "text", editable: true, reversible: false },
            {
              fieldId: RECEIPT,
              name: "Receipt",
              type: "attachment",
              editable: true,
              reversible: false,
            },
          ],
          createFields: [
            { fieldId: ITEM, name: "Item", type: "text", required: true },
            { fieldId: RECEIPT, name: "Receipt", type: "attachment", required: false },
            {
              fieldId: RECEIPT2,
              name: "Second receipt",
              type: "attachment",
              required: false,
            },
          ],
        });
      }
      if (operation === "collectionRecords") {
        return jsonResponse({
          ok: true,
          result: {
            status: "ready",
            rows: [
              {
                id: "r1",
                version: 1,
                values: { [ITEM]: "Flight", [RECEIPT]: "file_abcdef1234567890" },
              },
            ],
            nextCursor: null,
            files: { file_abcdef1234567890: "invoice.pdf" },
            relations: {},
          },
        });
      }
      if (operation === "collectionEdit") {
        return jsonResponse({
          ok: true,
          result: { saved: { version: 2, priorValue: "Flight" } },
        });
      }
      throw new Error(`Unexpected op ${operation}`);
    }),
  );

  try {
    show({ workspaceId: "ws-1" }, (dirty) => dirtyChanges.push(dirty));
    await settle(() => host.querySelector("table") !== null);

    // 1) Start a download, edit and save a cell while downloading, then let download finish.
    //    Download stays independent of writes and re-enables cleanly when finished.
    act(() => button("Download")!.click());
    expect(button("Downloading…")!.disabled).toBe(true);
    act(() => host.querySelector<HTMLButtonElement>('button[aria-label^="Edit Item:"]')!.click());
    const cellTextarea = host.querySelector<HTMLTextAreaElement>(
      "form.named-cell-editor textarea",
    )!;
    setControlValue(cellTextarea, "Updated flight");
    act(() => host.querySelector<HTMLFormElement>("form.named-cell-editor")!.requestSubmit());
    await settle(() => host.textContent!.includes("Updated flight"));
    act(() => resolveDownload!(new Response(new Uint8Array([1, 2, 3]), { status: 200 })));
    await settle(() => button("Download") !== undefined && !button("Download")!.disabled);

    // 2) Open New record, start uploading in first attachment field, type in text field while uploading.
    act(() => button("New record")!.click());
    const fileInputs = [...host.querySelectorAll<HTMLInputElement>('input[type="file"]')];
    expect(fileInputs).toHaveLength(2);
    const file1 = new File(["bytes"], "first.pdf", { type: "application/pdf" });
    Object.defineProperty(fileInputs[0]!, "files", { value: [file1], configurable: true });
    act(() => fileInputs[0]!.dispatchEvent(new Event("change", { bubbles: true })));
    // Second attachment input is disabled while first upload is running.
    expect(fileInputs[1]!.disabled).toBe(true);
    const createText = host.querySelector<HTMLTextAreaElement>("form.named-create-form textarea")!;
    setControlValue(createText, "Train ticket");
    act(() =>
      resolveUpload!(
        jsonResponse({
          ok: true,
          result: { file: { fileId: "file_1111111111111111", name: "first.pdf" }, replayed: false },
        }),
      ),
    );
    await settle(() => host.textContent!.includes("first.pdf"));
    // Typing done during upload was preserved!
    expect(host.querySelector<HTMLTextAreaElement>("form.named-create-form textarea")!.value).toBe(
      "Train ticket",
    );

    // A late response must neither reopen a cancelled form nor fill a replacement draft.
    const cancelUpload = () => {
      uploadAborted = false;
      resolveUpload = null;
      const input = host.querySelectorAll<HTMLInputElement>('input[type="file"]')[1]!;
      const file = new File(["more"], "second.pdf", { type: "application/pdf" });
      Object.defineProperty(input, "files", { value: [file], configurable: true });
      act(() => input.dispatchEvent(new Event("change", { bubbles: true })));
      act(() => button("Cancel")!.click());
      expect(uploadAborted).toBe(true);
      expect(host.querySelector("form.named-create-form")).toBeNull();
      expect(dirtyChanges.at(-1)).toBe(false);
    };
    const finishUpload = () =>
      act(async () => {
        resolveUpload!(
          jsonResponse({
            ok: true,
            result: {
              file: { fileId: "file_2222222222222222", name: "second.pdf" },
              replayed: false,
            },
          }),
        );
      });
    cancelUpload();
    await finishUpload();
    expect(host.querySelector("form.named-create-form")).toBeNull();
    expect(dirtyChanges.at(-1)).toBe(false);

    act(() => button("New record")!.click());
    cancelUpload();
    act(() => button("New record")!.click());
    const fresh = host.querySelector<HTMLTextAreaElement>("form.named-create-form textarea")!;
    setControlValue(fresh, "Next trip");
    await finishUpload();
    expect(host.querySelector("form.named-create-form textarea")).toBe(fresh);
    expect(fresh.value).toBe("Next trip");
    expect(host.textContent).not.toContain("second.pdf");
  } finally {
    URL.createObjectURL = origCreateUrl;
    URL.revokeObjectURL = origRevokeUrl;
  }
});

it("keeps Undo available if a refresh leaves the saved record off the page", async () => {
  await open(true);
  answers.push(saved(5, 960), saved(6, 1010));
  await change("1010");
  await settle(() => button("Undo") !== undefined);
  rows = [];
  act(() => button("Refresh")!.click());
  await settle(() => host.textContent!.includes("No records yet"));
  act(() => button("Undo")!.click());
  expect(host.textContent).toContain("Load the record");
  expect(edits).toHaveLength(1);
  rows = [hotel(5, 1010)];
  act(() => button("Refresh")!.click());
  await settle(() => button("Edit Amount: 1010") !== undefined);
  act(() => button("Undo")!.click());
  await settle(() => edits.length === 2);
  expect(edits[1]).toMatchObject({ value: 960, expectedVersion: 5 });
});

it("distinguishes an empty search result from an empty table", async () => {
  rows = [];
  await open(false, "train");
  expect(host.textContent).toContain("No matching records.");
});

it("keeps a received edit for copying when the rules change under it", async () => {
  await open(false, undefined, async (reversible) => {
    const { result: rules } = await budget(reversible).json();
    if (edits.length) {
      rules.revision = 2;
      rules.tables[0]!.tableId = "other";
    }
    return jsonResponse({ ok: true, result: rules });
  });
  answers.push(() => {
    rows = [hotel(4, 200)];
    return jsonResponse({ ok: true, result: { rulesChanged: true } });
  });
  await change("123");
  await settle(() => !!button("Edit Amount: 200"));
  expect(host.textContent).toContain("123");
  expect(button("Copy unsent change")).toBeDefined();
  expect(button("Save")).toBeUndefined();
  expect(edits).toHaveLength(1);
});

it("keeps an invitation saved notice when a default record is followed by a denied refresh", async () => {
  let found = false,
    sent = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const { operation } = JSON.parse(String(init?.body));
      if (operation === "collection")
        return found ? jsonResponse({ ok: false }, 404) : described(writable);
      if (operation === "collectionRecords")
        return jsonResponse({ ok: true, result: { status: "ready", rows: [] } });
      if (operation === "collectionSaved") {
        found = true;
        return jsonResponse({ ok: true, result: { saved: true } });
      }
      if (operation === "collectionCreate" && sent++)
        return jsonResponse({ ok: true, result: { rulesChanged: true } });
      return offline();
    }),
  );
  show({ grantId: "gift" });
  await settle(() => !!button("New record"));
  act(() => button("New record")!.click());
  await act(async () => button("Save record")!.click());
  await act(async () => button("Try again")!.click());
  expect(found).toBe(true);
  expect(host.textContent).toContain("This record had already saved.");
  expect(button("OK")).toBeDefined();
});

const refreshResults = [
  "readable",
  "write-only",
  "failed records",
  "failed description",
  "denied",
  "restored",
  "invalid",
  "revoked",
  "changed history",
  "lost read",
];
it.each(refreshResults)(
  "keeps the next upload only while the receipt refresh allows it (%s)",
  async (access) => {
    let refresh = () => {},
      records = () => {},
      finish = () => {};
    const reading = new Promise<void>((resolve) => (refresh = resolve));
    const page = new Promise<void>((resolve) => (records = resolve));
    const uploading = new Promise<void>((resolve) => (finish = resolve));
    let sent = 0,
      found = false;
    let signal: AbortSignal | null | undefined;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/collection-attachment/upload")) {
        signal = init?.signal;
        await uploading;
        return jsonResponse({
          ok: true,
          result: {
            file: { fileId: "file_9999999999999999", name: "receipt.pdf" },
            replayed: false,
          },
        });
      }
      const { operation } = JSON.parse(String(init?.body));
      if (operation === "collection") {
        if (found) await reading;
        if (found && access === "failed description") return offline();
        if (found && access === "invalid") return jsonResponse({ ok: true, result: {} });
        return described({
          ...writable,
          canCreate: !(found && access === "revoked"),
          canDelete: found && access === "changed history",
          createFields: [
            ...writable.createFields,
            { fieldId: "receipt", name: "Receipt", type: "attachment" },
          ],
        });
      }
      if (operation === "collectionRecords") {
        if (found) await page;
        if (found && access === "failed records") return jsonResponse({ ok: false }, 503);
        if (found && access === "denied") return jsonResponse({ ok: false }, 404);
        if (found && access === "restored")
          return jsonResponse({
            ok: true,
            result: { status: "ready", rows: [], history: "b".repeat(64) },
          });
        if (access !== "readable" && (access !== "lost read" || found))
          return jsonResponse({ ok: true, result: { status: "unavailable", reason: "no-read" } });
        return jsonResponse({ ok: true, result: { status: "ready", rows: [] } });
      }
      if (operation === "collectionSaved") {
        found = true;
        return jsonResponse({ ok: true, result: { saved: true } });
      }
      if (operation === "collectionCreate" && sent++)
        return jsonResponse({ ok: true, result: { rulesChanged: true } });
      return offline();
    });
    show({ grantId: "gift" });
    await settle(() => !!button("New record"));
    act(() => button("New record")!.click());
    await act(async () => button("Save record")!.click());
    await act(async () => button("Try again")!.click());
    act(() => button("OK")!.click());
    act(() => button("New record")!.click());
    setControlValue(control(), "Dinner");
    const input = host.querySelector<HTMLInputElement>("input[type=file]")!;
    Object.defineProperty(input, "files", {
      value: [new File(["data"], "receipt.pdf", { type: "application/pdf" })],
    });
    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(signal?.aborted).toBe(false);
    await act(async () => refresh());
    const invalidated = ["invalid", "revoked", "changed history"].includes(access);
    expect(signal?.aborted).toBe(invalidated);
    if (!invalidated) expect(input.isConnected).toBe(true);
    await act(async () => records());
    const cancelled = invalidated || ["denied", "restored", "lost read"].includes(access);
    expect(signal?.aborted).toBe(cancelled);
    await act(async () => finish());
    if (access === "changed history") {
      expect(control().value).toBe("Dinner");
      expect(host.textContent).not.toContain("receipt.pdf");
      return;
    }
    if (cancelled) {
      expect(input.isConnected).toBe(false);
      expect(host.textContent).toContain("Dinner");
      expect(button("Save record")).toBeUndefined();
      return;
    }
    expect(control().value).toBe("Dinner");
    expect(host.textContent).toContain("receipt.pdf");
  },
);

it.each(["ana", "lee"])(
  "keeps an invitation picker connected while verifying %s and uploads for its owner only",
  async (account) => {
    const uploads: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes("/api/account/session"))
          return jsonResponse({ user: { id: account, name: account } });
        if (String(input).endsWith("/collection-attachment/upload")) {
          uploads.push(account);
          return jsonResponse({
            ok: true,
            result: {
              file: { fileId: "file_9999999999999999", name: "receipt.pdf" },
              replayed: false,
            },
          });
        }
        const { operation } = JSON.parse(String(init?.body));
        if (operation === "collection")
          return described({
            ...writable,
            createFields: [
              ...writable.createFields,
              { fieldId: "receipt", name: "Receipt", type: "attachment" },
            ],
          });
        if (operation === "collectionRecords")
          return jsonResponse({ ok: true, result: { status: "ready", rows: [] } });
        return offline();
      }),
    );
    await act(async () =>
      root.render(
        <CollectionTable
          target={{ grantId: "gift" }}
          grantAccount="ana"
          collection={collection}
          onDirty={() => {}}
        />,
      ),
    );
    act(() => button("New record")!.click());
    setControlValue(control(), "Lunch");
    const input = host.querySelector<HTMLInputElement>("input[type=file]")!;
    await act(async () => {
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(input.isConnected).toBe(true);
    expect(host.querySelector("textarea")).toBeNull();
    Object.defineProperty(input, "files", {
      value: [new File(["data"], "receipt.pdf", { type: "application/pdf" })],
      configurable: true,
    });
    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(uploads).toEqual([]);
    await act(async () => {
      window.dispatchEvent(new Event("pageshow"));
    });
    expect(uploads).toEqual(account === "ana" ? ["ana"] : []);
    if (account === "ana") {
      expect(control().value).toBe("Lunch");
      expect(host.textContent).toContain("receipt.pdf");
    } else expect(host.querySelector("textarea")).toBeNull();
  },
);
