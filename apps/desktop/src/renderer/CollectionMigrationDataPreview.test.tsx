// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { DatasetRevision } from "@dohc/security-contract/dataset";
import {
  CollectionMigrationDataPreview,
  type MigrationDataPreviewProps,
} from "./CollectionMigrationDataPreview";

afterEach(cleanup);
function renderSummary(
  previousRevision: DatasetRevision,
  revision: DatasetRevision,
  tables: MigrationDataPreviewProps["preview"]["tables"],
) {
  render(
    <CollectionMigrationDataPreview
      workspaceId="workspace-a"
      preparationId="review-a"
      previousRevision={previousRevision}
      revision={revision}
      preview={{ tables, firstPage: { changes: [], nextCursor: null } }}
      onLoad={vi.fn()}
      onError={vi.fn()}
    />,
  );
  return screen.getByTestId("migration-preview-summary").textContent;
}
it("does not hide records when a renamed table's old SQL name is reused by a new table", () => {
  const previousRevision = {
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
  const revision = {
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
  const summary = renderSummary(previousRevision, revision, [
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
  ]);
  expect(summary).toContain(
    "8 records added and 5 records removed (5 records before, 8 records after).",
  );
});
it("reports renamed-field value loss even when a different field reuses the old SQL column name", () => {
  const previousRevision = {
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
  const revision = {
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
  const summary = renderSummary(previousRevision, revision, [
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
  ]);
  expect(summary).toContain("Clears existing values in Body (at least 2).");
  expect(summary).toContain("Body renames column body to summary (1 unverified value)");
});
