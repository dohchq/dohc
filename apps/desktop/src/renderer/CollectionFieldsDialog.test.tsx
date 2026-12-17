// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  datasetColumnFields,
  type DatasetDescription,
  type DatasetRevision,
} from "@dohc/security-contract/dataset";
import type { DatasetMigrationPreparation } from "@dohc/cli/dataset";
import { CollectionFieldsDialog, type CollectionFieldsDialogProps } from "./CollectionFieldsDialog";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const dataset: DatasetDescription = {
  datasetId: id(1),
  name: "People",
  revision: 1,
  revisionSha256: "a".repeat(64),
  operations: [],
  tables: [
    {
      tableId: id(2),
      name: "People",
      fields: [{ fieldId: id(3), name: "Name", type: "text", required: false, unique: false }],
    },
  ],
};
function preparation(): DatasetMigrationPreparation {
  const revision: DatasetRevision = {
    datasetId: id(1),
    revision: 1,
    revisionSha256: dataset.revisionSha256,
    definitionSha256: "b".repeat(64),
    schemaSha256: "c".repeat(64),
    operationsSha256: "d".repeat(64),
    definition: {
      formatVersion: 1,
      datasetId: id(1),
      name: "People",
      schemaPath: "people/schema.sql",
      operationsPath: "people/operations.js",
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
      tables: [
        {
          ...dataset.tables[0]!,
          sqlName: "people",
          primaryKey: "name",
          fields: [
            {
              ...datasetColumnFields(dataset.tables[0]!)[0]!,
              sqlColumn: "name",
              unique: true,
              required: true,
            },
          ],
        },
      ],
    },
  };
  const next = structuredClone(revision);
  next.revision = 2;
  next.revisionSha256 = "e".repeat(64);
  next.definition.tables[0]!.fields.push({
    fieldId: id(4),
    name: "Note",
    type: "text",
    required: false,
    unique: false,
    sqlColumn: "note",
  });
  const expected = {
    workspaceId: "w",
    datasetId: id(1),
    hostEpoch: "epoch",
    revision: 4,
    digest: "f".repeat(64),
    approvedRevisionHash: dataset.revisionSha256,
  };
  return {
    preparationId: id(9),
    previousRevision: revision,
    revision: next,
    expected,
    sourceDigest: "a".repeat(64),
    approvalDigest: "b".repeat(64),
    schemaSql: "schema",
    operationSource: "source",
    migrationSql: "ALTER TABLE people ADD note TEXT;",
    expiresAtMs: Date.now() + 600_000,
    candidate: {
      candidateId: id(10),
      expected,
      approvedRevisionHash: next.revisionSha256,
      checkpointSha256: "a".repeat(64),
      changeSha256: "d".repeat(64),
      expiresAtMs: Date.now() + 600_000,
      preview: {
        tables: [
          {
            table: "people",
            beforeRows: 0,
            afterRows: 0,
            changedRows: 0,
            deletedRows: 0,
            beforeValues: {},
            afterValues: {},
            clearedValues: {},
          },
        ],
        firstPage: { changes: [], nextCursor: null },
      },
    },
  };
}
function setup(overrides: Partial<CollectionFieldsDialogProps> = {}) {
  const props: CollectionFieldsDialogProps = {
    workspaceId: "w",
    dataset,
    tableId: id(2),
    onPrepare: vi.fn(async () => preparation()),
    onApprove: vi.fn(async () => {}),
    onDiscard: vi.fn(async () => {}),
    onLoadPreview: vi.fn(async () => ({ changes: [], nextCursor: null })),
    onClose: vi.fn(),
    onError: vi.fn(),
    onReviewSource: vi.fn(),
    ...overrides,
  };
  return { props, ...render(<CollectionFieldsDialog {...props} />) };
}
afterEach(cleanup);

it("renames the list shown on the canvas and offers an editable Status preset", () => {
  setup({ canvas: true });
  expect(screen.getByRole("option", { name: "Rename list" })).toHaveProperty(
    "value",
    "renameTable",
  );
  expect(screen.getByText("Changes apply to every view of People.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "+ Status" }));
  expect(screen.getByLabelText("Options")).toHaveProperty("value", "To do, Doing, Done");
  expect(screen.getByLabelText("Type")).toHaveProperty("value", "select");
});

it("warns before approving a field hidden by a canvas list's custom read action", async () => {
  const prepared = preparation();
  // A separate read can see Note. The read used by this table still can't.
  const { operations } = prepared.revision.definition;
  operations.push({
    ...operations[0]!,
    operationId: id(13),
    name: "summary",
    fieldIds: [id(3), id(4)],
  });
  const { props } = setup({ canvas: true, onPrepare: vi.fn(async () => prepared) });
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Note" } });
  fireEvent.click(screen.getByRole("button", { name: "Add field" }));
  await screen.findByText(/Note won’t appear in this list/);
  expect(props.onApprove).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Discard review" }));
  await waitFor(() => expect(props.onDiscard).toHaveBeenCalledOnce());
  expect(props.onApprove).not.toHaveBeenCalled();
});

it("adds a field without source paths and approves only the captured revision", async () => {
  const { props } = setup();
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Note" } });
  fireEvent.click(screen.getByRole("button", { name: "Add field" }));
  await screen.findByText("People · Note");
  expect(props.onPrepare).toHaveBeenCalledWith(
    {
      kind: "addField",
      tableId: id(2),
      field: { name: "Note", type: "text", required: false, unique: false },
    },
    expect.any(AbortSignal),
  );
  expect(screen.queryByLabelText("Collection definition")).toBeNull();
  expect(screen.getByText(/Approval applies this exact result/)).toBeTruthy();
  fireEvent.click(screen.getByRole("checkbox", { name: /I reviewed this change/ }));
  fireEvent.click(screen.getByRole("button", { name: "Approve change" }));
  await waitFor(() =>
    expect(props.onApprove).toHaveBeenCalledWith(
      {
        workspaceId: "w",
        preparationId: id(9),
        revisionSha256: "e".repeat(64),
        approvalDigest: "b".repeat(64),
      },
      expect.any(AbortSignal),
    ),
  );
});

it("applies safe access-preserving owner additions directly without a second modal or checkbox, and never double-closes a reopened dialog after a delayed refresh", async () => {
  const safePrep = { ...preparation(), preservesAccess: true };
  const onNotice = vi.fn();
  const onClose = vi.fn();
  let finishRefresh!: () => void;
  const refreshDone = new Promise<void>((resolve) => {
    finishRefresh = resolve;
  });
  let unmountFirst!: () => void;
  const onApprove = vi.fn<CollectionFieldsDialogProps["onApprove"]>(async () => {
    // Parent closes the first dialog immediately upon approval before awaiting refresh().
    unmountFirst();
    await refreshDone;
  });
  const first = setup({
    onPrepare: vi.fn(async () => safePrep),
    onApprove,
    onNotice,
    onClose,
  });
  unmountFirst = first.unmount;
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Note" } });
  fireEvent.click(screen.getByRole("button", { name: "Add field" }));
  await waitFor(() =>
    expect(onApprove).toHaveBeenCalledWith(
      {
        workspaceId: "w",
        preparationId: id(9),
        revisionSha256: "e".repeat(64),
        approvalDigest: "b".repeat(64),
      },
      expect.any(AbortSignal),
    ),
  );
  // While refresh is still pending, even if another dialog mounts, resolving the first approval must not invoke onClose again.
  const second = setup({
    dataset: { ...dataset, revision: 2, revisionSha256: "e".repeat(64) },
    onClose,
  });
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Second draft" } });
  finishRefresh();
  await waitFor(() =>
    expect(onNotice).toHaveBeenCalledWith("Added Note. Undo from History until a record is saved."),
  );
  expect(onClose).not.toHaveBeenCalled();
  expect(screen.getByLabelText("Name")).toHaveProperty("value", "Second draft");
  second.unmount();
});

it("resets field selection to a column when switching from Remove field (button selected) to Rename field", async () => {
  const withButton = {
    ...dataset,
    tables: [
      {
        ...dataset.tables[0]!,
        primaryKeyFieldId: id(3),
        fields: [
          ...dataset.tables[0]!.fields,
          { fieldId: id(8), name: "Archive", type: "button" as const },
        ],
      },
    ],
  };
  const { props } = setup({ dataset: withButton });
  fireEvent.change(screen.getByLabelText("Change"), { target: { value: "removeField" } });
  expect(screen.getByLabelText("Field")).toHaveProperty("value", id(8));
  fireEvent.change(screen.getByLabelText("Change"), { target: { value: "renameField" } });
  expect(screen.getByLabelText("Field")).toHaveProperty("value", id(3));
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Full name" } });
  fireEvent.click(screen.getByRole("button", { name: "Rename" }));
  await waitFor(() =>
    expect(props.onPrepare).toHaveBeenCalledWith(
      { kind: "renameField", tableId: id(2), fieldId: id(3), name: "Full name" },
      expect.any(AbortSignal),
    ),
  );
});

it("still opens review for destructive field removal and non-owner safe changes", async () => {
  const safePrep = { ...preparation(), preservesAccess: true };
  const { props, unmount } = setup({
    reviewer: "admin",
    onPrepare: vi.fn(async () => safePrep),
  });
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Note" } });
  fireEvent.click(screen.getByRole("button", { name: "Add field" }));
  await screen.findByText("People · Note");
  expect(props.onApprove).not.toHaveBeenCalled();
  unmount();

  const removalDataset = {
    ...dataset,
    tables: [
      {
        ...dataset.tables[0]!,
        primaryKeyFieldId: id(3),
        fields: [
          ...dataset.tables[0]!.fields,
          {
            fieldId: id(6),
            name: "Notes",
            sqlColumn: "notes",
            type: "text" as const,
            required: false,
            unique: false,
          },
        ],
      },
    ],
  };
  const removed = setup({
    dataset: removalDataset,
    onPrepare: vi.fn(async () => safePrep),
  });
  fireEvent.change(screen.getByLabelText("Change"), { target: { value: "removeField" } });
  expect(screen.getByText(/permanently deletes its values/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Remove field" }));
  await waitFor(() =>
    expect(removed.props.onPrepare).toHaveBeenCalledWith(
      { kind: "removeField", tableId: id(2), fieldId: id(6) },
      expect.any(AbortSignal),
    ),
  );
  expect(removed.props.onApprove).not.toHaveBeenCalled();
});

it("edits select options losslessly, preserving commas inside options", async () => {
  const selectDataset = {
    ...dataset,
    tables: [
      {
        ...dataset.tables[0]!,
        fields: [
          ...dataset.tables[0]!.fields,
          {
            fieldId: id(7),
            name: "Color",
            sqlColumn: "color",
            type: "select" as const,
            required: false,
            unique: false,
            options: ["Red, dark", "Green"],
          },
        ],
      },
    ],
  };
  const { props } = setup({ dataset: selectDataset });
  fireEvent.change(screen.getByLabelText("Change"), { target: { value: "changeField" } });
  fireEvent.change(screen.getByLabelText("Field"), { target: { value: id(7) } });
  expect(screen.getByLabelText("Option 1")).toHaveProperty("value", "Red, dark");
  expect(screen.getByLabelText("Option 2")).toHaveProperty("value", "Green");
  fireEvent.click(screen.getByRole("button", { name: "+ Add option" }));
  fireEvent.change(screen.getByLabelText("Option 3"), { target: { value: "Blue, light" } });
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() =>
    expect(props.onPrepare).toHaveBeenCalledWith(
      {
        kind: "changeField",
        tableId: id(2),
        fieldId: id(7),
        type: "select",
        required: false,
        options: ["Red, dark", "Green", "Blue, light"],
      },
      expect.any(AbortSignal),
    ),
  );
});

it("validates required defaults before capture and keeps retry on Notices", async () => {
  const onPrepare = vi
    .fn()
    .mockRejectedValueOnce(new Error("Custom actions"))
    .mockResolvedValue(preparation());
  const { props } = setup({ onPrepare });
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Note" } });
  fireEvent.click(screen.getByRole("button", { name: "Rules" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Required" }));
  fireEvent.click(screen.getByRole("button", { name: "Add field" }));
  expect(screen.getByRole("alert").textContent).toContain("needs a default");
  expect(onPrepare).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("checkbox", { name: "Required" }));
  fireEvent.click(screen.getByRole("button", { name: "Add field" }));
  await waitFor(() => expect(props.onError).toHaveBeenCalledOnce());
  expect(screen.queryByRole("alert")).toBeNull();
  const retry = vi.mocked(props.onError).mock.calls[0]![2]!;
  await act(async () => retry());
  await screen.findByText("People · Note");
});

it("shows a refusal from the Collection's records in the dialog, not behind a notice", async () => {
  const refusal =
    'Cannot change Note to a number: 1 record holds text that is not a number, such as "abc". Change those values in Note, then review again.';
  const onPrepare = vi
    .fn()
    .mockRejectedValue(
      new Error(`Error invoking remote method 'dohc:dataset': FieldChangeRefusalError: ${refusal}`),
    );
  const { props } = setup({ onPrepare });
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Note" } });
  fireEvent.click(screen.getByRole("button", { name: "Add field" }));
  expect((await screen.findByRole("alert")).textContent).toBe(refusal);
  expect(props.onError).not.toHaveBeenCalled();
});

it("discards stale review responses after workspace switching", async () => {
  let resolve!: (value: DatasetMigrationPreparation) => void;
  const onPrepare = vi.fn<CollectionFieldsDialogProps["onPrepare"]>(
    () =>
      new Promise((res) => {
        resolve = res;
      }),
  );
  const { props, rerender } = setup({ onPrepare });
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Note" } });
  fireEvent.click(screen.getByRole("button", { name: "Add field" }));
  rerender(<CollectionFieldsDialog {...props} workspaceId="other" />);
  await act(async () => resolve(preparation()));
  expect(onPrepare.mock.calls[0]![1].aborted).toBe(true);
  expect(screen.queryByText("People · Note")).toBeNull();
  expect(props.onError).not.toHaveBeenCalled();
});

it("reviews a type and required change using the stable field identity", async () => {
  const { props } = setup();
  fireEvent.change(screen.getByLabelText("Change"), { target: { value: "changeField" } });
  expect(screen.queryByLabelText("Name")).toBeNull();
  expect(screen.getByLabelText("Type")).toHaveProperty("value", "text");
  fireEvent.change(screen.getByLabelText("Type"), { target: { value: "number" } });
  fireEvent.click(screen.getByRole("checkbox", { name: "Required" }));
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() =>
    expect(props.onPrepare).toHaveBeenCalledWith(
      { kind: "changeField", tableId: id(2), fieldId: id(3), type: "number", required: true },
      expect.any(AbortSignal),
    ),
  );
});

it("changes the field it shows when a vector comes first", async () => {
  const table = dataset.tables[0]!;
  const embedding = { fieldId: id(5), name: "Embedding", type: "vector" as const, dimensions: 3 };
  const { props } = setup({
    dataset: {
      ...dataset,
      tables: [
        { ...table, fields: [{ ...embedding, required: false, unique: false }, ...table.fields] },
      ],
    },
  });
  fireEvent.change(screen.getByLabelText("Change"), { target: { value: "changeField" } });
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() =>
    expect(props.onPrepare).toHaveBeenCalledWith(
      { kind: "changeField", tableId: id(2), fieldId: id(3), type: "text", required: false },
      expect.any(AbortSignal),
    ),
  );
});
