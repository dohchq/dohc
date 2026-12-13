// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DatasetHistoryPage } from "@dohc/cli/dataset";
import type { TransactionalRow } from "./transactionalCollectionModel";
import { deferred } from "../testing/deferred";
import { CollectionHistoryPanel, type CollectionHistoryPanelProps } from "./CollectionHistoryPanel";
import { useState } from "react";
import { useCollectionHistoryUndo } from "./useCollectionHistoryUndo";

const datasetId = "00000000-0000-4000-8000-000000000001";
const entry = (revision: number) => ({
  revision,
  operation: "submit",
  callerReference: "a".repeat(64),
  recordedAtMs: 1000,
  approvedRevisionHash: "b".repeat(64),
  changesetBytes: 80,
  attachmentCount: 1,
});
const reversal = {
  operationId: "00000000-0000-4000-8000-000000000002",
  revision: 1,
  revisionSha256: "b".repeat(64),
  recordId: "record",
  expectedVersion: 3,
  fields: [{ fieldId: "00000000-0000-4000-8000-000000000003", name: "Name", value: "Alice" }],
};
function HistoryOwner(
  props: Omit<CollectionHistoryPanelProps, "onUndo" | "opened" | "focus"> & {
    revision?: number;
    revisionSha256?: string;
    /** Records changed elsewhere this many times. */
    changed?: number;
    onUndo: Parameters<typeof useCollectionHistoryUndo>[0]["invoke"];
    onChanged?(): void;
  },
) {
  const [open, setOpen] = useState(true),
    [opened, setOpened] = useState(1),
    [version, setVersion] = useState(0);
  const undo = useCollectionHistoryUndo({
    workspaceId: props.workspaceId,
    datasetId: props.datasetId,
    revision: props.revision ?? reversal.revision,
    revisionSha256: props.revisionSha256 ?? reversal.revisionSha256,
    invoke: props.onUndo,
    onError: props.onError,
    onChanged: () => {
      setVersion((value) => value + 1);
      props.onChanged?.();
    },
  });
  return (
    <>
      <button
        onClick={() => {
          setOpen(true);
          setOpened((value) => value + 1);
        }}
      >
        Open history
      </button>
      {open && (
        <CollectionHistoryPanel
          {...props}
          opened={opened}
          focus
          refreshVersion={version + (props.changed ?? 0)}
          onClose={() => setOpen(false)}
          onUndo={(input) => {
            void undo.run(input);
          }}
          pendingUndo={undo.pending}
          undoBusy={undo.busy}
        />
      )}
    </>
  );
}
afterEach(cleanup);
describe("CollectionHistoryPanel", () => {
  it.each([false, true])(
    "invalidates an old revision's pending undo without replaying it (in flight: %s)",
    async (inFlight) => {
      const pending = deferred<unknown>(),
        onError = vi.fn(),
        onChanged = vi.fn();
      const onUndo = vi.fn(() =>
        inFlight ? pending.promise : Promise.reject(Error("Lost reply")),
      );
      const onLoad = vi.fn(async () => ({
        datasetId,
        headRevision: 3,
        entries: [{ ...entry(3), undo: reversal }],
        nextBeforeRevision: null,
      }));
      const props = {
        workspaceId: "a",
        datasetId,
        name: "Fundraiser",
        onLoad,
        onUndo,
        onChanged,
        onClose: vi.fn(),
        onError,
      };
      const view = render(<HistoryOwner {...props} />);
      fireEvent.click(await screen.findByText("submit", { selector: "summary span" }));
      fireEvent.click(screen.getByRole("button", { name: "Undo edit" }));
      if (!inFlight) await screen.findByText("Undo not confirmed");
      const retry = onError.mock.calls[0]?.[2];
      view.rerender(<HistoryOwner {...props} revision={2} revisionSha256={"c".repeat(64)} />);
      expect(onError.mock.calls.at(-1)![0]).toContain("Check the records");
      expect(onError.mock.calls.at(-1)![2]).toBeNull();
      expect(screen.queryByText("Undo not confirmed")).toBeNull();
      await act(async () => {
        retry?.();
        pending.resolve({});
      });
      expect(onUndo).toHaveBeenCalledOnce();
      expect(onChanged).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Undo edit" }));
      expect(onUndo).toHaveBeenCalledOnce();
      fireEvent.click(screen.getByRole("button", { name: "Close history" }));
      expect(screen.queryByRole("complementary")).toBeNull();
    },
  );
  it("names a field edit and its author without guessing the meaning of earlier operations", async () => {
    const rules = {
      revisionSha256: reversal.revisionSha256,
      operations: [
        {
          name: "records.edit",
          kind: "edit" as const,
          tableId: "guests",
          operationId: reversal.operationId,
        },
        {
          name: "records.create",
          kind: "create" as const,
          tableId: "guests",
          operationId: "create",
        },
      ],
    };
    render(
      <CollectionHistoryPanel
        workspaceId="a"
        datasetId={datasetId}
        name="Guests"
        opened={1}
        focus={false}
        rules={rules}
        onClose={vi.fn()}
        onError={vi.fn()}
        onLoad={async () => ({
          datasetId,
          headRevision: 3,
          nextBeforeRevision: null,
          entries: [
            {
              ...entry(3),
              operation: "records.edit",
              undo: reversal,
              by: { kind: "agent", name: "Alex", person: "You" },
            },
            { ...entry(2), operation: "records.create" },
            { ...entry(1), operation: "records.create", approvedRevisionHash: "d".repeat(64) },
          ],
        })}
      />,
    );
    const summary = (await screen.findByText("Edited Name")).closest("summary")!;
    expect(summary.textContent).toContain("Alex");
    expect(summary.textContent).toContain("for You");
    expect(screen.getByText("Added a record").closest("summary")).toBeTruthy();
    expect(screen.getByText("records.create", { selector: "summary span" })).toBeTruthy();
    expect(screen.getByText("records.edit").closest("details")?.textContent).toContain(
      "Technical details",
    );
  });

  it("compares the edit only to that version of the same typed record in the visible table", async () => {
    const field = reversal.fields[0]!;
    const undo = { ...reversal, recordId: "7" };
    const operation = {
      name: "records.edit",
      kind: "edit" as const,
      tableId: "guests",
      operationId: undo.operationId,
    };
    const row: TransactionalRow = { id: "7", version: 3, values: { [field.fieldId]: "Zoë" } };
    const records = {
      tableId: "guests",
      fields: [{ ...field, type: "text" as const, required: true, unique: false }],
      rows: new Map([
        [JSON.stringify("7"), row],
        [JSON.stringify(7), { ...row, id: 7, values: { [field.fieldId]: "Wrong guest" } }],
      ]),
    };
    const props = {
      workspaceId: "a",
      datasetId,
      name: "Guests",
      opened: 1,
      focus: false,
      rules: { revisionSha256: undo.revisionSha256, operations: [operation] },
      onClose: vi.fn(),
      onError: vi.fn(),
      onUndo: vi.fn(),
      onLoad: async () => ({
        datasetId,
        headRevision: 1,
        nextBeforeRevision: null,
        entries: [{ ...entry(1), operation: operation.name, undo }],
      }),
    };
    const view = render(<CollectionHistoryPanel {...props} records={records} />);
    fireEvent.click(await screen.findByText("Edited Name"));
    expect(screen.getByText('"Alice"')).toBeTruthy();
    expect(screen.getByText('"Zoë"')).toBeTruthy();
    expect(screen.queryByText(/Wrong guest/)).toBeNull();
    for (const changed of [
      { ...records, tableId: "elsewhere" },
      { ...records, fields: [] },
      { ...records, rows: new Map([[JSON.stringify("7"), { ...row, version: 4 }]]) },
    ]) {
      view.rerender(<CollectionHistoryPanel {...props} records={changed} />);
      expect(screen.queryByText(/Zoë/)).toBeNull();
      expect(screen.getByText('"Alice"')).toBeTruthy();
    }
  });

  it("shows prior values and reverses with the saved record version through the approved operation", async () => {
    const onUndo = vi.fn(async () => {}),
      onChanged = vi.fn();
    const onLoad = vi.fn(async () => ({
      datasetId,
      headRevision: 3,
      entries: [{ ...entry(3), undo: reversal }],
      nextBeforeRevision: null,
    }));
    render(
      <HistoryOwner
        workspaceId="a"
        datasetId={datasetId}
        name="Fundraiser"
        onLoad={onLoad}
        onUndo={onUndo}
        onChanged={onChanged}
        onClose={vi.fn()}
        onError={vi.fn()}
      />,
    );
    const prior = await screen.findByText('"Alice"');
    expect(prior).toBeTruthy();
    fireEvent.click(screen.getByText("submit", { selector: "summary span" }));
    fireEvent.click(screen.getByRole("button", { name: "Undo edit" }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledOnce());
    expect(onUndo).toHaveBeenCalledWith(
      {
        workspaceId: "a",
        datasetId,
        revision: 1,
        revisionSha256: reversal.revisionSha256,
        operationId: reversal.operationId,
        idempotencyKey: expect.any(String),
        input: {
          id: "record",
          expectedVersion: 3,
          values: { [reversal.fields[0]!.fieldId]: "Alice" },
        },
      },
      expect.any(AbortSignal),
    );
    await waitFor(() => expect(onLoad).toHaveBeenCalledTimes(2));
  });
  it("keeps the same undo request after a lost reply and leaves refused prior values visible", async () => {
    const onUndo = vi
      .fn()
      .mockRejectedValueOnce(Error("Offline"))
      .mockRejectedValueOnce(Object.assign(Error("Record changed"), { code: "operation_refused" }));
    const onError = vi.fn();
    const onLoad = vi.fn(async () => ({
      datasetId,
      headRevision: 3,
      entries: [{ ...entry(3), undo: reversal }],
      nextBeforeRevision: null,
    }));
    render(
      <HistoryOwner
        workspaceId="a"
        datasetId={datasetId}
        name="Fundraiser"
        onLoad={onLoad}
        onUndo={onUndo}
        onClose={vi.fn()}
        onError={onError}
      />,
    );
    fireEvent.click(await screen.findByText("submit", { selector: "summary span" }));
    fireEvent.click(screen.getByRole("button", { name: "Undo edit" }));
    await screen.findByRole("button", { name: "Try again" });
    fireEvent.click(screen.getByRole("button", { name: "Close history" }));
    expect(screen.queryByRole("complementary")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open history" }));
    await screen.findByText('"Alice"');
    fireEvent.click(screen.getByText("submit", { selector: "summary span" }));
    expect(screen.getByRole("button", { name: "Undo edit" }).hasAttribute("disabled")).toBe(true);
    fireEvent.keyDown(screen.getByRole("complementary"), { key: "Escape" });
    expect(screen.queryByRole("complementary")).toBeNull();
    await act(async () => {
      onError.mock.calls[0]![2]();
    });
    await waitFor(() => expect(onError).toHaveBeenCalledTimes(2));
    expect(onUndo.mock.calls[1]![0]).toBe(onUndo.mock.calls[0]![0]);
    expect(onError.mock.calls[1]![2]).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open history" }));
    await screen.findByText('"Alice"');
    expect(screen.queryByText("Undo not confirmed")).toBeNull();
  });

  it("discards old workspace replies and offers a scoped retry for current failures", async () => {
    const pending = deferred<DatasetHistoryPage>(),
      onError = vi.fn();
    const onLoad = vi
      .fn<CollectionHistoryPanelProps["onLoad"]>()
      .mockImplementationOnce(() => pending.promise)
      .mockRejectedValueOnce(new Error("Offline"));
    const props = {
      workspaceId: "a",
      datasetId,
      name: "Fundraiser",
      opened: 1,
      focus: false,
      onLoad,
      onClose: vi.fn(),
      onError,
    };
    const view = render(<CollectionHistoryPanel {...props} />);
    view.rerender(<CollectionHistoryPanel {...props} workspaceId="b" />);
    expect(onLoad.mock.calls[0]![1].aborted).toBe(true);
    await act(async () =>
      pending.resolve({
        datasetId,
        headRevision: 99,
        entries: [entry(99)],
        nextBeforeRevision: null,
      }),
    );
    expect(screen.queryByText("#99")).toBeNull();
    const failed = await screen.findByTestId("collection-history-failed");
    expect(failed.textContent).toContain("dohc could not load Collection history.");
    expect(onError).not.toHaveBeenCalled();
    onLoad.mockResolvedValueOnce({
      datasetId,
      headRevision: 0,
      entries: [],
      nextBeforeRevision: null,
    });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onLoad.mock.calls.at(-1)![0].workspaceId).toBe("b");
    await waitFor(() => expect(screen.queryByTestId("collection-history-failed")).toBeNull());
  });
});
