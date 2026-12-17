// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { DatasetRevision } from "@dohc/security-contract/dataset";
import {
  CollectionMigrationDataPreview,
  type MigrationDataPreviewProps,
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
