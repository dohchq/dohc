// @vitest-environment jsdom
import { cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  datasetColumnFields,
  type DatasetDescription,
  type DatasetRevision,
} from "@dohc/security-contract/dataset";
import type { DatasetMigrationPreparation } from "@dohc/cli/dataset";
import { deferred } from "../testing/deferred";
import { useWorkspaceSession, WorkspaceSessionProvider } from "./workspace/workspaceSession";
import { useCanvasFieldRemoval } from "./fieldRemoval";
import { addCalendarDate } from "./collections/calendarDate";
import { calendarDate } from "./collections/calendarDateChoice";
import { changeEmptyField } from "./collections/changeEmptyField";
import { FieldReviewRequiredError, ipcWireError } from "../ipc/errorWords";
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
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function calendar(saving = Promise.resolve()) {
  const { result } = renderHook(
    () => {
      const session = useWorkspaceSession();
      useCanvasFieldRemoval(
        session,
        () => true,
        () => saving,
      );
      return session;
    },
    {
      wrapper: ({ children }) => (
        <WorkspaceSessionProvider workspaceId="w">{children}</WorkspaceSessionProvider>
      ),
    },
  );
  const send = vi.fn();
  vi.stubGlobal("dohcDesktop", { dataset: send });
  const prepared = {
    ...preparation(),
    kind: "migration-prepared",
    preservesAccess: true,
    unusedField: id(4),
  };
  const { tables, operations } = prepared.revision.definition;
  Object.assign(tables[0]!.fields[1]!, { name: "Date", type: "date", sqlColumn: "date" });
  operations[0]!.fieldIds.push(id(4));
  const input = {
    session: result.current,
    workspaceId: "w",
    datasetPath: "People/dataset.json",
    dataset,
    tableId: id(2),
    clean: vi.fn(() => true),
    current: vi.fn(() => true),
    openDialog: vi.fn(),
    notice: vi.fn(),
    report: vi.fn(),
  };
  return { input, prepared, send };
}

it("waits for the calendar layout and submits only once across two placements", async () => {
  const saving = deferred();
  const { input, prepared, send } = calendar(saving.promise);
  send.mockResolvedValueOnce(prepared).mockImplementationOnce(async () => {
    // A rules-changed event can reach the other calendar before approval answers.
    expect(calendarDate(input.session, dataset.datasetId)).toMatchObject({
      fieldId: id(4),
      hash: prepared.revision.revisionSha256,
    });
    input.current.mockReturnValue(false);
    return { kind: "migrated", cursor: prepared.expected, revision: prepared.revision };
  });
  const first = addCalendarDate(input);
  await addCalendarDate({ ...input });
  expect(send).not.toHaveBeenCalled();
  saving.resolve();
  await first;
  expect(send).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenNthCalledWith(
    1,
    expect.objectContaining({ action: "prepareSchemaChange", checkUnused: true }),
  );
  expect(send).toHaveBeenNthCalledWith(
    2,
    expect.objectContaining({ action: "approveMigration", onlyIfUnused: true }),
  );
  expect(input.notice).toHaveBeenCalledWith(
    "Added Date to People",
    expect.any(Function),
    expect.objectContaining({ onDismiss: expect.any(Function) }),
  );
  send.mockResolvedValueOnce({ kind: "description", dataset });
  input.notice.mock.calls[0]![2].onDismiss();
  await waitFor(() => expect(calendarDate(input.session, dataset.datasetId)).toBeUndefined());
});

it.each(["no proof", "new draft", "left calendar"])(
  "discards Date without approval on %s",
  async (reason) => {
    const { input, prepared, send } = calendar();
    send
      .mockImplementationOnce(async () => {
        if (reason === "new draft") input.clean.mockReturnValue(false);
        if (reason === "left calendar") input.current.mockReturnValue(false);
        return reason === "no proof" ? { ...prepared, unusedField: undefined } : prepared;
      })
      .mockResolvedValueOnce({ kind: "migration-discarded" });
    await addCalendarDate(input);
    expect(send.mock.calls.map(([request]) => request.action)).toEqual([
      "prepareSchemaChange",
      "discardMigration",
    ]);
    expect(input.openDialog).toHaveBeenCalledTimes(reason === "left calendar" ? 0 : 1);
    expect(input.report).not.toHaveBeenCalled();
    expect(calendarDate(input.session, dataset.datasetId)).toBeUndefined();
  },
);

it.each([
  ["refused", true],
  ["failed preparation", true],
  ["removed", false],
  ["hidden", false],
  ["dismissed after removal", false],
] as const)("saves only a still-readable calendar date when Undo is %s", async (reason, keep) => {
  const { input, prepared, send } = calendar();
  send.mockResolvedValueOnce(prepared).mockResolvedValueOnce({
    kind: "migrated",
    cursor: prepared.expected,
    revision: prepared.revision,
  });
  const dismiss = reason === "dismissed after removal";
  if (!dismiss)
    send.mockRejectedValueOnce(
      reason === "failed preparation" ? Error("Offline") : new FieldReviewRequiredError("In use"),
    );
  const { tables, operations } = structuredClone(prepared.revision.definition);
  if (reason === "hidden") operations[0]!.fieldIds = [id(3)];
  send.mockResolvedValueOnce({
    kind: "description",
    dataset: reason === "removed" || dismiss ? dataset : { ...dataset, tables, operations },
  });
  await addCalendarDate(input);
  const choice = calendarDate(input.session, dataset.datasetId);
  if (!choice || !("placements" in choice)) throw Error("Expected a deferred date");
  const save = vi.fn();
  choice.placements.set("calendar/orders", { reference: "orders", save });
  if (dismiss) input.notice.mock.calls[0]![2].onDismiss();
  else input.notice.mock.calls[0]![1]();
  await waitFor(() => expect(calendarDate(input.session, dataset.datasetId)).toBeUndefined());
  expect(save).toHaveBeenCalledTimes(keep ? 1 : 0);
  expect(send.mock.calls.map(([request]) => request.action)).toEqual([
    "prepareSchemaChange",
    "approveMigration",
    ...(dismiss ? [] : ["prepareHistoryRestore"]),
    "describe",
  ]);
});

it("does not save a calendar choice or retry when Undo approval has an unknown outcome", async () => {
  const { input, prepared, send } = calendar();
  const cursor = prepared.expected;
  const lost = Error("Lost reply");
  send
    .mockResolvedValueOnce(prepared)
    .mockResolvedValueOnce({ kind: "migrated", cursor, revision: prepared.revision })
    .mockResolvedValueOnce({
      ...prepared,
      candidate: { ...prepared.candidate, restore: { revision: cursor.revision - 1 } },
    })
    .mockRejectedValueOnce(lost);
  await addCalendarDate(input);
  const choice = calendarDate(input.session, dataset.datasetId);
  if (!choice || !("placements" in choice)) throw Error("Expected a deferred date");
  const save = vi.fn();
  choice.placements.set("calendar/orders", { reference: "orders", save });
  input.notice.mock.calls[0]![1]();
  await waitFor(() =>
    expect(input.report).toHaveBeenCalledWith(expect.stringContaining("History"), lost, null),
  );
  expect(save).not.toHaveBeenCalled();
  expect(calendarDate(input.session, dataset.datasetId)).toBeUndefined();
  expect(send.mock.calls.map(([request]) => request.action)).toEqual([
    "prepareSchemaChange",
    "approveMigration",
    "prepareHistoryRestore",
    "approveMigration",
  ]);
});

it("still offers the date editor when an unproven preview cannot be discarded", async () => {
  const { input, prepared, send } = calendar();
  send
    .mockResolvedValueOnce({ ...prepared, unusedField: undefined })
    .mockRejectedValueOnce(Error("Expired"));
  await addCalendarDate(input);
  expect(send.mock.calls.map(([request]) => request.action)).toEqual([
    "prepareSchemaChange",
    "discardMigration",
  ]);
  expect(input.openDialog).toHaveBeenCalledOnce();
});

it.each(["refused", "lost reply"])("never resubmits a Date approval after %s", async (reason) => {
  const { input, prepared, send } = calendar();
  const error = reason === "refused" ? new FieldReviewRequiredError("Review") : Error("Lost reply");
  send.mockResolvedValueOnce(prepared).mockRejectedValueOnce(error);
  await addCalendarDate(input);
  expect(send.mock.calls.map(([request]) => request.action)).toEqual([
    "prepareSchemaChange",
    "approveMigration",
  ]);
  expect(input.openDialog).toHaveBeenCalledTimes(reason === "refused" ? 1 : 0);
  if (reason === "lost reply")
    expect(input.report).toHaveBeenCalledWith(expect.stringContaining("History"), error, null);
  expect(calendarDate(input.session, dataset.datasetId)).toBeUndefined();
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
  expect(screen.getByText(/Removing Notes also removes any values saved in it/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Remove field" }));
  await waitFor(() =>
    expect(removed.props.onPrepare).toHaveBeenCalledWith(
      { kind: "removeField", tableId: id(2), fieldId: id(6) },
      expect.any(AbortSignal),
    ),
  );
  expect(removed.props.onApprove).not.toHaveBeenCalled();
});

it("offers Try again for a removal that failed before approval", async () => {
  const onRetry = vi.fn();
  const { props } = setup({
    dataset: { ...dataset, tables: [{ ...dataset.tables[0]!, primaryKeyFieldId: id(7) }] },
    onRetry,
    onPrepare: vi.fn(async () => {
      throw new Error("Read failed");
    }),
  });
  fireEvent.change(screen.getByLabelText("Change"), { target: { value: "removeField" } });
  fireEvent.click(screen.getByRole("button", { name: "Remove field" }));
  await waitFor(() =>
    expect(props.onError).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Error),
      expect.any(Function),
    ),
  );
  vi.mocked(props.onError).mock.calls[0]![2]?.();
  expect(onRetry).toHaveBeenCalledWith({ kind: "removeField", tableId: id(2), fieldId: id(3) });
  expect(props.onApprove).not.toHaveBeenCalled();
});

it("keeps Undo available for each list while edits are saving and sends it once", async () => {
  let saving = false;
  const notice = vi.fn();
  const report = vi.fn();
  const send = vi.fn();
  for (const [index, name] of ["Orders", "Customers"].entries()) {
    const prepared = preparation();
    const datasetId = id(10 + index);
    prepared.previousRevision.definition.tables[0]!.name = name;
    const cursor = { ...prepared.expected, datasetId };
    send.mockResolvedValueOnce({ kind: "migrated", cursor, revision: prepared.revision });
    await changeEmptyField(
      { dataset: send },
      {
        workspaceId: "w",
        datasetPath: name + "/dataset.json",
        name: "Delivery",
        prepared,
        clean: () => !saving,
        notice,
        report,
      },
    );
  }
  const [orders, customers] = notice.mock.calls;
  expect(orders![0]).toBe("Removed Delivery from Orders");
  expect(customers![0]).toBe("Removed Delivery from Customers");
  expect(orders![2].identity).not.toBe(customers![2].identity);
  saving = true;
  orders![1]();
  expect(send).toHaveBeenCalledTimes(2);
  expect(notice).toHaveBeenLastCalledWith(
    expect.stringContaining("saving"),
    expect.any(Function),
    orders![2],
  );
  saving = false;
  send.mockRejectedValue(new FieldReviewRequiredError("Expired"));
  const again = notice.mock.calls.at(-1)![1];
  again();
  again();
  customers![1]();
  expect(send).toHaveBeenCalledTimes(4);
  for (const [index, name] of ["Orders", "Customers"].entries()) {
    expect(send).toHaveBeenNthCalledWith(
      3 + index,
      expect.objectContaining({
        action: "prepareHistoryRestore",
        datasetPath: name + "/dataset.json",
        expectedDatasetId: id(10 + index),
      }),
    );
  }
  await waitFor(() => expect(notice).toHaveBeenCalledTimes(5));
  expect(report).not.toHaveBeenCalled();
});

it.each(["refused", "unknown"] as const)(
  "a %s guarded removal never automatically submits another approval",
  async (outcome) => {
    const first = { ...preparation(), unusedField: id(3) };
    const onPrepare = vi.fn(async () => first);
    const error =
      outcome === "refused"
        ? new FieldReviewRequiredError("Review the removal")
        : new Error("Lost reply");
    const send = vi.fn(async () => {
      throw Error("Error invoking remote method 'desktop:dataset': " + String(ipcWireError(error)));
    });
    const report = vi.fn();
    const notice = vi.fn();
    const { props } = setup({
      dataset: { ...dataset, tables: [{ ...dataset.tables[0]!, primaryKeyFieldId: id(7) }] },
      canvas: true,
      reviewer: "owner",
      onPrepare,
      onRemoveUnused: (prepared, name) =>
        changeEmptyField(
          { dataset: send },
          {
            prepared,
            name,
            workspaceId: "w",
            datasetPath: "people/dataset.json",
            notice,
            report,
            clean: () => true,
          },
        ),
    });
    fireEvent.change(screen.getByLabelText("Change"), { target: { value: "removeField" } });
    fireEvent.click(screen.getByRole("button", { name: "Remove field" }));
    if (outcome === "refused") {
      await screen.findByRole("dialog", { name: "Review list change" });
      expect(onPrepare).toHaveBeenCalledTimes(2);
      expect(onPrepare).toHaveBeenLastCalledWith(
        expect.objectContaining({ kind: "removeField" }),
        expect.any(AbortSignal),
      );
      expect(report).not.toHaveBeenCalled();
    } else {
      await waitFor(() =>
        expect(report).toHaveBeenCalledWith(
          expect.stringContaining("History"),
          expect.any(Error),
          null,
        ),
      );
      expect(onPrepare).toHaveBeenCalledTimes(1);
    }
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ action: "approveMigration", onlyIfUnused: true }),
    );
    expect(props.onApprove).not.toHaveBeenCalled();
    expect(notice).not.toHaveBeenCalled();
  },
);

it("applies a safe change at once beside a working form, and reviews a form that would stop or an app it couldn't check", async () => {
  const form = {
    scope: "form" as const,
    publicationId: `intake:${id(50)}`,
    appRoot: "Forms/People",
    pinnedRevision: 1,
    pinnedRevisionSha256: dataset.revisionSha256,
    operationIds: [id(12)],
  };
  const addNote = () => {
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Note" } });
    fireEvent.click(screen.getByRole("button", { name: "Add field" }));
  };
  const working = setup({
    onPrepare: vi.fn(async () => ({
      ...preparation(),
      preservesAccess: true,
      boundApps: [{ ...form, status: "compatible" as const }],
    })),
  });
  addNote();
  await waitFor(() => expect(working.props.onApprove).toHaveBeenCalledOnce());
  working.unmount();

  const unchecked = setup({
    onPrepare: vi.fn(async () => ({
      ...preparation(),
      preservesAccess: true,
      boundAppsIncomplete: true as const,
    })),
  });
  addNote();
  await screen.findByText(/Some connected apps could not be checked right now/);
  expect(unchecked.props.onApprove).not.toHaveBeenCalled();
  unchecked.unmount();

  const stopping = setup({
    onPrepare: vi.fn(async () => ({
      ...preparation(),
      preservesAccess: true,
      boundApps: [
        {
          ...form,
          status: "incompatible" as const,
          reasons: ["Cannot change Note's type while Forms/People collects it."],
        },
      ],
    })),
  });
  addNote();
  const apps = await screen.findByRole("region", { name: "Connected apps" });
  expect(apps.textContent).toContain("Connected apps (1)");
  expect(apps.textContent).toContain("Form");
  expect(apps.textContent).toContain("Cannot change Note's type while Forms/People collects it.");
  expect(stopping.props.onApprove).not.toHaveBeenCalled();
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

it("refuses a default web address the Collection's save would refuse", async () => {
  const { props } = setup();
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Site" } });
  fireEvent.change(screen.getByLabelText("Type"), { target: { value: "url" } });
  fireEvent.click(screen.getByRole("button", { name: "Rules" }));
  fireEvent.click(screen.getByLabelText("Default value"));
  fireEvent.change(screen.getByLabelText("Default"), { target: { value: "https:dohc.dev" } });
  fireEvent.click(screen.getByRole("button", { name: "Add field" }));
  await screen.findByText("Enter an http:// or https:// URL.");
  expect(props.onPrepare).not.toHaveBeenCalled();

  fireEvent.change(screen.getByLabelText("Default"), { target: { value: "https://dohc.dev" } });
  fireEvent.click(screen.getByRole("button", { name: "Add field" }));
  await waitFor(() => expect(props.onPrepare).toHaveBeenCalledOnce());
});
