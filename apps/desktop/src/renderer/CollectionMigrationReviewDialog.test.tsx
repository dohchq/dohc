// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, act } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DatasetMigrationPreparation } from "@dohc/cli/dataset";
import type { DatasetDefinition, DatasetRevision } from "@dohc/security-contract/dataset";
import {
  CollectionMigrationReviewDialog,
  isSafeDirectSchemaChange,
  type CollectionMigrationReviewDialogProps,
} from "./CollectionMigrationReviewDialog";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
function prep(): DatasetMigrationPreparation {
  const base: DatasetDefinition = {
    formatVersion: 1,
    datasetId: id(1),
    name: "Fundraiser",
    schemaPath: "schema.sql",
    operationsPath: "operations.js",
    tables: [
      {
        tableId: id(2),
        name: "Registrations",
        sqlName: "registrations",
        primaryKey: "name",
        fields: [
          {
            fieldId: id(3),
            name: "Name",
            sqlColumn: "name",
            type: "text",
            required: true,
            unique: true,
          },
        ],
      },
    ],
    operations: [
      {
        operationId: id(12),
        name: "read",
        label: "Read",
        tableId: id(2),
        kind: "read",
        access: "owner",
        readOnly: true,
        fieldIds: [id(3)],
      },
    ],
  };
  const next = structuredClone(base);
  next.tables[0]!.fields.push({
    fieldId: id(4),
    name: "Receipt",
    sqlColumn: "receipt",
    type: "attachment",
    required: false,
    unique: false,
  });
  const revision = (definition: DatasetDefinition, number: number): DatasetRevision => ({
    datasetId: definition.datasetId,
    definition,
    revision: number,
    revisionSha256: `${number}`.repeat(64),
    definitionSha256: "b".repeat(64),
    schemaSha256: "c".repeat(64),
    operationsSha256: "d".repeat(64),
  });
  const expected = {
    workspaceId: "workspace-a",
    datasetId: id(1),
    hostEpoch: "epoch",
    approvedRevisionHash: "a".repeat(64),
    revision: 1,
    digest: "e".repeat(64),
  };
  return {
    preparationId: id(10),
    previousRevision: revision(base, 1),
    revision: revision(next, 2),
    expected,
    sourceDigest: "f".repeat(64),
    approvalDigest: "1".repeat(64),
    schemaSql: "CREATE TABLE registrations...",
    operationSource: "export function create() {}",
    migrationSql: "ALTER TABLE registrations ADD receipt TEXT;",
    expiresAtMs: Date.now() + 30_000,
    candidate: {
      candidateId: id(11),
      expected,
      approvedRevisionHash: "2".repeat(64),
      checkpointSha256: "c".repeat(64),
      changeSha256: "d".repeat(64),
      expiresAtMs: Date.now() + 30_000,
      preview: {
        tables: [
          {
            table: "registrations",
            beforeRows: 2,
            afterRows: 2,
            changedRows: 2,
            deletedRows: 0,
            beforeValues: {},
            afterValues: {},
            clearedValues: {},
          },
        ],
        firstPage: {
          changes: [
            {
              table: "registrations",
              kind: "update",
              key: { id: "one" },
              before: { name: "Old name" },
              after: { name: "New name" },
            },
          ],
          nextCursor: "next",
        },
      },
    },
  };
}
function setup(overrides: Partial<CollectionMigrationReviewDialogProps> = {}) {
  const onPrepare = vi.fn<CollectionMigrationReviewDialogProps["onPrepare"]>(async () => prep()),
    onApprove = vi.fn<CollectionMigrationReviewDialogProps["onApprove"]>(async () => undefined),
    onDiscard = vi.fn<CollectionMigrationReviewDialogProps["onDiscard"]>(async () => undefined),
    onError = vi.fn(),
    onClose = vi.fn();
  const props = {
    workspaceId: "workspace-a",
    datasetId: id(1),
    onClose,
    onPrepare,
    onApprove,
    onDiscard,
    onLoadPreview: vi.fn(async () => ({ changes: [], nextCursor: null })),
    onError,
    ...overrides,
  };
  return {
    onPrepare,
    onApprove,
    onError,
    props,
    ...render(<CollectionMigrationReviewDialog {...props} />),
  };
}
afterEach(cleanup);
describe("CollectionMigrationReviewDialog", () => {
  it("shows changes to a vector's dimensions and generated IDs in Field changes", () => {
    const review = prep();
    const prior = review.previousRevision.definition.tables[0]!;
    const next = review.revision.definition.tables[0]!;
    const vector = {
      fieldId: id(5),
      name: "Vector",
      type: "vector" as const,
      sqlColumn: "vector",
      required: false,
      unique: false,
    };
    prior.fields.push({ ...vector, dimensions: 3 });
    const key = prior.fields[0]!;
    if (key.type !== "text") throw Error("Expected a text key");
    next.fields = [
      { ...key, generated: "record-id" },
      { ...vector, dimensions: 4 },
    ];
    setup({ initialPreparation: review });
    const fields = screen.getByRole("region", { name: "Field changes" });
    expect(fields.textContent).toContain("Dimensions: 3");
    expect(fields.textContent).toContain("Dimensions: 4");
    expect(fields.textContent).toContain("Generated: record-id");
  });
  it("reviews a source migration in a workspace folder with spaces and non-ASCII names", async () => {
    const datasetPath = "Shop list/dataset.json",
      migrationPath = "Shop list/追加 1.sql";
    const { onPrepare } = setup({ datasetPath });
    fireEvent.change(screen.getByLabelText("Migration file"), { target: { value: migrationPath } });
    fireEvent.click(screen.getByRole("button", { name: "Review change" }));
    await screen.findByText("Registrations · Receipt");
    expect(onPrepare).toHaveBeenCalledWith(
      expect.objectContaining({ datasetPath, migrationPath }),
      expect.any(AbortSignal),
    );
  });
  it.each(["expired", "failed"])(
    "returns to History without a source-file retry when a reversal is %s",
    async (state) => {
      const initialPreparation = prep();
      initialPreparation.preservesAccess = true;
      if (state === "expired") {
        initialPreparation.candidate.restore = { revision: 1 };
        initialPreparation.expiresAtMs = Date.now() - 1;
      }
      const { props, onError, onPrepare } = setup({
        initialPreparation,
        onApprove: vi.fn().mockRejectedValue(new Error("rules changed")),
      });
      fireEvent.click(
        screen.getByRole("button", {
          name: state === "expired" ? "Undo change" : "Approve change",
        }),
      );
      await waitFor(() => expect(onError).toHaveBeenCalledOnce());
      expect(onError).toHaveBeenCalledWith(
        expect.stringContaining("History"),
        expect.any(Error),
        null,
      );
      expect(props.onClose).toHaveBeenCalledOnce();
      expect(screen.queryByLabelText("Migration file")).toBeNull();
      expect(onPrepare).not.toHaveBeenCalled();
      expect(props.onApprove).toHaveBeenCalledTimes(state === "expired" ? 0 : 1);
    },
  );
  it("reviews restored values by record and never applies them directly", async () => {
    const review = prep();
    review.preservesAccess = true;
    review.candidate.restoredField = id(4);
    review.revision.definition.tables[0]!.fields[1]!.type = "text";
    review.candidate.preview.firstPage.changes[0]!.after = { name: "Old name", receipt: "Friday" };
    const { onApprove, props } = setup({
      initialPreparation: review,
      canvas: true,
      generatedChange: true,
    });
    expect(isSafeDirectSchemaChange({ ...props, preparation: review })).toBe(false);
    expect(screen.getByRole("dialog", { name: "Restore Receipt" }).textContent).toContain(
      "Deleted records stay deleted",
    );
    expect(screen.getByText("Friday")).toBeTruthy();
    expect(screen.queryByText("Show migration SQL")).toBeNull();
    expect(screen.queryByTestId("migration-undo-summary")).toBeNull();
    expect(onApprove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Restore Receipt" }));
    await waitFor(() => expect(onApprove).toHaveBeenCalledOnce());
  });
  it("requires fresh preparation after an uncertain approval instead of replaying migration SQL", async () => {
    const onApprove = vi
      .fn<CollectionMigrationReviewDialogProps["onApprove"]>()
      .mockRejectedValue(new Error("Collection changed"));
    const { onPrepare, onError } = setup({ onApprove });
    fireEvent.change(screen.getByLabelText("Migration file"), {
      target: { value: "migrations/002.sql" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Review change" }));
    await screen.findByText("Registrations · Receipt");
    expect(
      (screen.getByRole("button", { name: "Approve change" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.click(screen.getByRole("checkbox", { name: /reviewed this change/i }));
    fireEvent.click(screen.getByRole("button", { name: "Approve change" }));
    await waitFor(() => expect(onError).toHaveBeenCalledOnce());
    expect(screen.queryByRole("button", { name: "Approve change" })).toBeNull();
    await act(async () => onError.mock.calls[0]![2]());
    expect(onApprove).toHaveBeenCalledOnce();
    expect(onPrepare).toHaveBeenCalledTimes(2);
    expect(
      ((await screen.findByRole("button", { name: "Approve change" })) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it("warns clearly, uses DangerButton, and names Export recovery on confirmed data loss even when another column is added", () => {
    const destructive = prep();
    destructive.previousRevision.definition.tables[0]!.fields.push({
      fieldId: id(9),
      name: "Notes",
      sqlColumn: "notes",
      type: "text",
      required: false,
      unique: false,
    });
    destructive.candidate.preview.tables[0] = {
      table: "registrations",
      beforeRows: 3,
      afterRows: 2,
      changedRows: 3,
      deletedRows: 1,
      beforeValues: { name: 3, notes: 2 },
      afterValues: { name: 2, receipt: 2 },
      clearedValues: { name: 0, notes: 2 },
    };
    setup({ initialPreparation: destructive });
    const warning = screen.getByTestId("migration-destructive-warning");
    expect(warning.textContent).toContain(
      "This change removes 1 record, clears 2 existing values, and removes 1 field.",
    );
    expect(warning.textContent).toContain("Export recovery");
    expect(screen.getByRole("button", { name: "Approve change" }).className).toContain(
      "bg-danger-fill",
    );
    expect(screen.queryByText(/Collection History can reverse/i)).toBeNull();
    expect(
      screen.getAllByText(
        /You can undo this change from History before anyone saves a record or changes the list again\./,
      ).length,
    ).toBe(1);
  });
  it("points an Admin to nothing only the Owner has, and stops a former Admin from approving", () => {
    const destructive = prep();
    destructive.candidate.preview.tables[0] = {
      table: "registrations",
      beforeRows: 3,
      afterRows: 2,
      changedRows: 3,
      deletedRows: 1,
      beforeValues: { name: 3 },
      afterValues: { name: 2, receipt: 2 },
      clearedValues: { name: 0 },
    };
    const { rerender, props } = setup({ initialPreparation: destructive, reviewer: "admin" });
    expect(screen.getByTestId("migration-destructive-warning").textContent).not.toMatch(
      /Collection History|Export recovery/,
    );
    expect(screen.queryByText(/Collection History/)).toBeNull();
    expect(screen.getByRole("button", { name: "Approve change" })).toBeTruthy();
    rerender(<CollectionMigrationReviewDialog {...props} reviewer="former-admin" />);
    expect(screen.queryByRole("button", { name: "Approve change" })).toBeNull();
    expect(screen.getByRole("alert").textContent).toBe(
      "You're no longer an Admin of this workspace, so you can't change its Collections' rules.",
    );
    expect(props.onApprove).not.toHaveBeenCalled();
  });
  it("refuses approval when the preview belongs to another checkpoint", () => {
    const initialPreparation = prep();
    initialPreparation.candidate.expected = {
      ...initialPreparation.expected,
      digest: "0".repeat(64),
    };
    const { onApprove } = setup({ initialPreparation });
    fireEvent.click(screen.getByRole("checkbox", { name: /reviewed this change/i }));
    expect(screen.getByRole("button", { name: "Approve change" }).hasAttribute("disabled")).toBe(
      true,
    );
    expect(screen.getByText(/no matching data preview/)).toBeTruthy();
    expect(onApprove).not.toHaveBeenCalled();
  });
});
