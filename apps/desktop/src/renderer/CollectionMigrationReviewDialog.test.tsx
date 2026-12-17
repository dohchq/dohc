// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, act } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DatasetMigrationPreparation } from "@dohc/cli/dataset";
import type { DatasetDefinition, DatasetRevision } from "@dohc/security-contract/dataset";
import {
  CollectionMigrationReviewDialog,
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
    onDiscard,
    onError,
    onClose,
    props,
    ...render(<CollectionMigrationReviewDialog {...props} />),
  };
}
afterEach(cleanup);
describe("CollectionMigrationReviewDialog", () => {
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
  it("says an undo puts records back as they were and hides its SQL and loss warning", async () => {
    const undo = prep();
    // Undoing a change that added a field removes it again, with nothing lost.
    undo.previousRevision.definition.tables[0]!.fields.push({
      fieldId: id(9),
      name: "Notes",
      sqlColumn: "notes",
      type: "text",
      required: false,
      unique: false,
    });
    undo.candidate = {
      ...undo.candidate,
      restore: { revision: 1 },
      preview: { tables: [], firstPage: { changes: [], nextCursor: null } },
    };
    const { onApprove } = setup({ initialPreparation: undo });
    expect(screen.getByRole("heading", { name: "Undo Collection change" })).toBeTruthy();
    expect(screen.getByTestId("migration-undo-summary").textContent).toContain(
      "Records go back to how they were just before this change.",
    );
    expect(screen.queryByText("Show migration SQL")).toBeNull();
    expect(screen.queryByText("Show new schema")).toBeNull();
    expect(screen.queryByText("Show new operation source")).toBeNull();
    expect(screen.queryByTestId("migration-destructive-warning")).toBeNull();
    expect(screen.queryByText(/Review changed values/)).toBeNull();
    expect(screen.queryByRole("checkbox", { name: /reviewed this change/i })).toBeNull();
    expect(screen.getByRole("button", { name: "Undo change" }).className).not.toContain(
      "bg-danger-fill",
    );
    fireEvent.click(screen.getByRole("button", { name: "Undo change" }));
    await waitFor(() => expect(onApprove).toHaveBeenCalledOnce());
  });
  it("skips the review checkbox for safe access-preserving changes without data loss", async () => {
    const safe = { ...prep(), preservesAccess: true };
    const { onApprove } = setup({ initialPreparation: safe });
    expect(screen.queryByRole("checkbox", { name: /reviewed this change/i })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Approve change" }));
    await waitFor(() => expect(onApprove).toHaveBeenCalledOnce());
  });
  it("still requires the review checkbox when a generated safe change carries warnings or unchecked apps", async () => {
    const warned = {
      ...prep(),
      preservesAccess: true,
      warnings: ["No read operation uses this table."],
    };
    warned.candidate.preview.tables[0] = {
      table: "registrations",
      beforeRows: 0,
      afterRows: 0,
      changedRows: 0,
      deletedRows: 0,
      beforeValues: {},
      afterValues: {},
      clearedValues: {},
    };
    const { onApprove } = setup({ initialPreparation: warned, generatedChange: true });
    expect(
      (screen.getByRole("button", { name: "Approve change" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.click(screen.getByRole("checkbox", { name: /reviewed this change/i }));
    fireEvent.click(screen.getByRole("button", { name: "Approve change" }));
    await waitFor(() => expect(onApprove).toHaveBeenCalledOnce());
  });
  it("aborts stale preparation after the workspace changes", async () => {
    let resolve!: (value: DatasetMigrationPreparation) => void;
    const onPrepare = vi.fn<CollectionMigrationReviewDialogProps["onPrepare"]>(
      (_input, signal) =>
        new Promise<DatasetMigrationPreparation>((res, _reject) => {
          resolve = res;
          signal.addEventListener("abort", () => undefined);
        }),
    );
    const { props, rerender, onError } = setup({ onPrepare });
    fireEvent.change(screen.getByLabelText("Migration file"), {
      target: { value: "migrations/002.sql" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Review change" }));
    rerender(<CollectionMigrationReviewDialog {...props} workspaceId="workspace-b" />);
    resolve(prep());
    await act(async () => undefined);
    expect(onError).not.toHaveBeenCalled();
    expect(screen.queryByText("Registrations · Receipt")).toBeNull();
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
    expect(screen.queryByText(/reverse rule changes/i)).toBeNull();
    expect(
      screen.getAllByText(
        /You can undo this change from History until a record is saved after it\./,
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
  it("reports unmatched primary-key changes honestly without claiming confirmed removal", () => {
    const rekeyed = prep();
    rekeyed.revision.definition.tables[0] = {
      ...rekeyed.previousRevision.definition.tables[0]!,
      primaryKey: "email",
      fields: [
        {
          fieldId: id(3),
          name: "Email",
          sqlColumn: "email",
          type: "text",
          required: true,
          unique: true,
        },
      ],
    };
    rekeyed.candidate.preview.tables[0] = {
      table: "registrations",
      beforeRows: 5,
      afterRows: 5,
      changedRows: 10,
      deletedRows: 5,
      beforeValues: { name: 5 },
      afterValues: { email: 5 },
      clearedValues: {},
    };
    setup({ initialPreparation: rekeyed });
    const warning = screen.getByTestId("migration-destructive-warning");
    expect(warning.textContent).toContain(
      "This change replaces 5 records in Registrations with 5 records (not matched by key).",
    );
    expect(warning.textContent).not.toContain("removes 5 records");
    expect(warning.textContent).toContain("Export recovery");
    expect(screen.getByRole("button", { name: "Approve change" }).className).not.toContain(
      "bg-danger-fill",
    );
  });
  it("keeps non-destructive History copy honest and does not mislabel data-only migrations or button removals", () => {
    const dataOnly = prep();
    dataOnly.revision.definition = structuredClone(dataOnly.previousRevision.definition);
    dataOnly.revision.schemaSha256 = dataOnly.previousRevision.schemaSha256;
    dataOnly.revision.operationsSha256 = dataOnly.previousRevision.operationsSha256;
    setup({ initialPreparation: dataOnly });
    expect(screen.queryByText(/Only names or source locations changed/)).toBeNull();
    expect(
      screen.getByText(/Existing shared apps keep working and access stays unchanged/),
    ).toBeTruthy();
    expect(
      screen.getByText(
        /Collection History can reverse name, button, and action changes\. It can undo record changes only until a record is saved after this change\./,
      ),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Approve change" }).className).not.toContain(
      "bg-danger-fill",
    );
    cleanup();

    const schemaChanged = prep();
    schemaChanged.previousRevision.definition.tables[0]!.fields[0]!.name = "Guest";
    schemaChanged.revision.definition.tables[0]!.fields[0]!.name = "Guest Name";
    schemaChanged.candidate.preview.tables[0] = {
      table: "registrations",
      beforeRows: 2,
      afterRows: 2,
      changedRows: 2,
      deletedRows: 0,
      beforeValues: { name: 2 },
      afterValues: { name: 2, receipt: 0 },
      clearedValues: { name: 0 },
      replacedValues: { name: 0 },
    };
    setup({ initialPreparation: schemaChanged });
    expect(screen.queryByTestId("migration-destructive-warning")).toBeNull();
    expect(
      screen.getByText(
        /Collection History can undo this change only until a record is saved after it\./,
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/Collection History can rename/i)).toBeNull();
    expect(screen.getByRole("button", { name: "Approve change" }).className).not.toContain(
      "bg-danger-fill",
    );
    cleanup();

    const actionAdded = prep();
    actionAdded.revision.definition = structuredClone(actionAdded.previousRevision.definition);
    actionAdded.revision.schemaSha256 = actionAdded.previousRevision.schemaSha256;
    actionAdded.revision.definition.operations.push({
      operationId: id(13),
      name: "list_all",
      label: "List all",
      tableId: actionAdded.revision.definition.tables[0]!.tableId,
      kind: "read",
      access: "helper",
      readOnly: true,
      fieldIds: [actionAdded.revision.definition.tables[0]!.fields[0]!.fieldId],
    });
    actionAdded.candidate.preview.tables[0] = {
      table: "registrations",
      beforeRows: 2,
      afterRows: 2,
      changedRows: 0,
      deletedRows: 0,
      beforeValues: { name: 2 },
      afterValues: { name: 2 },
      clearedValues: { name: 0 },
      replacedValues: { name: 0 },
    };
    actionAdded.candidate.preview.firstPage = { changes: [], nextCursor: null };
    setup({ initialPreparation: actionAdded });
    expect(screen.queryByTestId("migration-destructive-warning")).toBeNull();
    expect(
      screen.getByText(
        /Collection History can undo this change only until a record is saved after it\./,
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/Collection History can reverse/i)).toBeNull();
    cleanup();

    const buttonRemoved = prep();
    buttonRemoved.revision.definition = structuredClone(buttonRemoved.previousRevision.definition);
    buttonRemoved.revision.schemaSha256 = buttonRemoved.previousRevision.schemaSha256;
    buttonRemoved.previousRevision.definition.tables[0]!.fields.push({
      fieldId: id(5),
      name: "Send receipt",
      type: "button",
    });
    buttonRemoved.candidate.preview.tables[0] = {
      table: "registrations",
      beforeRows: 2,
      afterRows: 2,
      changedRows: 0,
      deletedRows: 0,
      beforeValues: { name: 2 },
      afterValues: { name: 2 },
      clearedValues: { name: 0 },
    };
    buttonRemoved.candidate.preview.firstPage = { changes: [], nextCursor: null };
    setup({ initialPreparation: buttonRemoved, generatedChange: true });
    expect(screen.queryByTestId("migration-destructive-warning")).toBeNull();
    expect(screen.queryByText(/Only names or source locations changed/)).toBeNull();
    expect(screen.getByText(/Collection History can reverse name and button changes/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Approve change" }).className).not.toContain(
      "bg-danger-fill",
    );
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
  it("requires a new preview after its candidate expires", async () => {
    const initialPreparation = prep();
    initialPreparation.candidate.expiresAtMs = Date.now() - 1;
    const { onApprove } = setup({ initialPreparation });
    fireEvent.click(screen.getByRole("checkbox", { name: /reviewed this change/i }));
    fireEvent.click(screen.getByRole("button", { name: "Approve change" }));
    expect(await screen.findByText("This review expired. Prepare the change again.")).toBeTruthy();
    expect(onApprove).not.toHaveBeenCalled();
  });
});
