// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { DatasetRevision } from "@dohc/security-contract/dataset";
import { deferred } from "../testing/deferred";
import {
  CollectionMigrationDataPreview,
  type MigrationDataPreviewProps,
  type MigrationPreviewPage,
} from "./CollectionMigrationDataPreview";

afterEach(cleanup);
const revision = {
  definition: {
    tables: [
      {
        tableId: "t-people",
        sqlName: "people",
        name: "Registrations",
        primaryKey: "id",
        fields: [
          { fieldId: "f-name", sqlColumn: "name", name: "Name" },
          { fieldId: "f-id", sqlColumn: "id", name: "Registration" },
          { fieldId: "f-amount", sqlColumn: "amount", name: "Amount" },
        ],
      },
    ],
  },
} as DatasetRevision;
function fixture(): MigrationDataPreviewProps {
  return {
    workspaceId: "workspace-a",
    preparationId: "review-a",
    previousRevision: revision,
    revision,
    preview: {
      tables: [
        {
          table: "people",
          beforeRows: 2,
          afterRows: 1,
          changedRows: 2,
          deletedRows: 1,
          beforeValues: { id: 2, name: 2, amount: 2 },
          afterValues: { id: 1, name: 1, amount: 0 },
          clearedValues: { id: 0, name: 0, amount: 1 },
        },
      ],
      firstPage: {
        changes: [
          {
            table: "people",
            kind: "update",
            key: { id: "first" },
            before: { name: "Old name", amount: { type: "integer", value: "9007199254740993" } },
            after: { name: "New name", amount: null },
          },
        ],
        nextCursor: "next",
      },
    },
    onLoad: vi.fn<MigrationDataPreviewProps["onLoad"]>(async () => ({
      changes: [
        {
          table: "people",
          kind: "delete",
          key: { id: "last" },
          before: { name: "Removed" },
          after: null,
        },
      ],
      nextCursor: null,
    })),
    onError: vi.fn(),
  };
}
it("preserves type distinctions, escapes control, ignorable, and odd-space characters, and handles prototype keys", () => {
  const props = fixture();
  props.preview.firstPage.changes = [
    {
      table: "people",
      kind: "update",
      key: { id: "row-1" },
      before: {
        count: "1",
        real: { type: "integer", value: "1" },
        big: "9007199254740993",
        flag: "true",
        note: "Empty",
        padded: " Alice ",
        quoted: '"hi"',
        hidden: "a\u202eb",
        delChar: "x\u007fy",
        zwsp: "a\u200bb",
        nbsp: "\u00a0a",
        cgj: "a\u034fb",
        thin: "a\u2009b",
      },
      after: {
        count: { type: "integer", value: "1" },
        real: 1,
        big: { type: "integer", value: "9007199254740993" },
        flag: "yes",
        note: null,
        padded: "Alice",
        quoted: "hi",
        hidden: "ab",
        delChar: "xy",
        zwsp: "ab",
        nbsp: "a",
        cgj: "ab",
        thin: "a b",
        toString: "safe",
      },
    },
  ];
  props.preview.firstPage.nextCursor = null;
  render(<CollectionMigrationDataPreview {...props} />);
  expect(screen.getByText('"1"')).toBeTruthy();
  expect(screen.getAllByText("1").length).toBe(2);
  expect(screen.getByText("1.0")).toBeTruthy();
  expect(screen.getByText('"9007199254740993"')).toBeTruthy();
  expect(screen.getByText("9007199254740993")).toBeTruthy();
  expect(screen.getByText('"true"')).toBeTruthy();
  expect(screen.getByText("yes")).toBeTruthy();
  expect(screen.getByText('"Empty"')).toBeTruthy();
  expect(screen.getByText("Empty")).toBeTruthy();
  expect(screen.getByText('" Alice "')).toBeTruthy();
  expect(screen.getByText("Alice")).toBeTruthy();
  expect(screen.getByText('"\\"hi\\""')).toBeTruthy();
  expect(screen.getByText("hi")).toBeTruthy();
  expect(screen.getByText('"a\\u202eb"')).toBeTruthy();
  expect(screen.getByText('"x\\u007fy"')).toBeTruthy();
  expect(screen.getByText('"a\\u200bb"')).toBeTruthy();
  expect(screen.getByText('"\\u00a0a"')).toBeTruthy();
  expect(screen.getByText('"a\\u034fb"')).toBeTruthy();
  expect(screen.getByText('"a\\u2009b"')).toBeTruthy();
  expect(screen.getByText("Field absent")).toBeTruthy();
  expect(screen.getByText("safe")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "More changes" })).toBeNull();
});
it("does not hide records when a renamed table's old SQL name is reused by a new table", () => {
  const props = fixture();
  props.previousRevision = {
    definition: {
      tables: [
        {
          tableId: "t-people",
          sqlName: "people",
          name: "People",
          primaryKey: "id",
          fields: [{ fieldId: "f-id", sqlColumn: "id", name: "ID" }],
        },
      ],
    },
  } as DatasetRevision;
  props.revision = {
    definition: {
      tables: [
        {
          tableId: "t-people",
          sqlName: "archive",
          name: "Archive",
          primaryKey: "id",
          fields: [{ fieldId: "f-id", sqlColumn: "id", name: "ID" }],
        },
        {
          tableId: "t-new-people",
          sqlName: "people",
          name: "People",
          primaryKey: "id",
          fields: [{ fieldId: "f-nid", sqlColumn: "id", name: "ID" }],
        },
      ],
    },
  } as DatasetRevision;
  props.preview.tables = [
    {
      table: "people",
      beforeRows: 5,
      afterRows: 3,
      changedRows: 8,
      deletedRows: 5,
      beforeValues: { id: 5 },
      afterValues: { id: 3 },
      clearedValues: { id: 0 },
    },
    {
      table: "archive",
      beforeRows: 0,
      afterRows: 5,
      changedRows: 5,
      deletedRows: 0,
      beforeValues: {},
      afterValues: { id: 5 },
      clearedValues: {},
    },
  ];
  props.preview.firstPage = { changes: [], nextCursor: null };
  render(<CollectionMigrationDataPreview {...props} />);
  const summary = screen.getByTestId("migration-preview-summary").textContent;
  expect(summary).toContain(
    "8 records added and 5 records removed (5 records before, 8 records after).",
  );
});
it("reports renamed-field value loss even when a different field reuses the old SQL column name", () => {
  const props = fixture();
  props.previousRevision = {
    definition: {
      tables: [
        {
          tableId: "t-notes",
          sqlName: "notes",
          name: "Notes",
          primaryKey: "id",
          fields: [
            { fieldId: "f-id", sqlColumn: "id", name: "ID" },
            { fieldId: "f-body", sqlColumn: "body", name: "Body" },
          ],
        },
      ],
    },
  } as DatasetRevision;
  props.revision = {
    definition: {
      tables: [
        {
          tableId: "t-notes",
          sqlName: "notes",
          name: "Notes",
          primaryKey: "id",
          fields: [
            { fieldId: "f-id", sqlColumn: "id", name: "ID" },
            { fieldId: "f-body", sqlColumn: "summary", name: "Body" },
            { fieldId: "f-new", sqlColumn: "body", name: "Tag" },
          ],
        },
      ],
    },
  } as DatasetRevision;
  props.preview.tables = [
    {
      table: "notes",
      beforeRows: 3,
      afterRows: 3,
      changedRows: 3,
      deletedRows: 0,
      beforeValues: { id: 3, body: 3 },
      afterValues: { id: 3, body: 3, summary: 1 },
      clearedValues: { id: 0, body: 0 },
      replacedValues: { id: 0, body: 0 },
    },
  ];
  props.preview.firstPage = { changes: [], nextCursor: null };
  render(<CollectionMigrationDataPreview {...props} />);
  const summary = screen.getByTestId("migration-preview-summary").textContent;
  expect(summary).toContain("Clears existing values in Body (at least 2).");
  expect(summary).toContain("Body renames column body to summary (1 unverified value)");
});
it("rejects a cursor loop and reports through the shell without discarding the current page", async () => {
  const props = fixture();
  props.onLoad = vi.fn(async () => ({
    changes: props.preview.firstPage.changes,
    nextCursor: "next",
  }));
  render(<CollectionMigrationDataPreview {...props} />);
  fireEvent.click(screen.getByRole("button", { name: "More changes" }));
  await waitFor(() => expect(props.onError).toHaveBeenCalledOnce());
  expect(screen.getByText("Old name")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});
it("ignores a late page when another Collection review opens", async () => {
  const props = fixture(),
    pending = deferred<MigrationPreviewPage>();
  props.onLoad = vi.fn(() => pending.promise);
  const view = render(<CollectionMigrationDataPreview {...props} />);
  fireEvent.click(screen.getByRole("button", { name: "More changes" }));
  const onLoad = props.onLoad as ReturnType<typeof vi.fn<MigrationDataPreviewProps["onLoad"]>>;
  view.rerender(
    <CollectionMigrationDataPreview
      {...props}
      workspaceId="workspace-b"
      preparationId="review-b"
    />,
  );
  expect(onLoad.mock.calls[0]![1].aborted).toBe(true);
  await act(async () =>
    pending.resolve({
      changes: [
        {
          table: "people",
          kind: "insert",
          key: { id: "old" },
          before: null,
          after: { name: "Stale" },
        },
      ],
      nextCursor: null,
    }),
  );
  expect(screen.queryByText("Stale")).toBeNull();
  expect(props.onError).not.toHaveBeenCalled();
});
