// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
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
  eventDigest: "d".repeat(64),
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
    onUndo: Parameters<typeof useCollectionHistoryUndo>[0]["invoke"];
    onChanged?(): void;
  },
) {
  const [open, setOpen] = useState(true),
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
  return open ? (
    <CollectionHistoryPanel
      {...props}
      opened={1}
      focus
      refreshVersion={version}
      onClose={() => setOpen(false)}
      onUndo={(input) => {
        void undo.run(input);
      }}
      pendingUndo={undo.pending}
      undoBusy={undo.busy}
    />
  ) : null;
}
afterEach(cleanup);
describe("CollectionHistoryPanel", () => {
  it("compares only the verified snapshot and blocks an edit whose key was reused", async () => {
    const tableId = "booths";
    const name = {
      fieldId: "name",
      name: "Name",
      type: "text",
      required: false,
      unique: false,
    } as const;
    const stand = { ...name, fieldId: "stand", name: "Stand" };
    const undo = {
      ...reversal,
      recordId: "7",
      expectedVersion: 2,
      fields: [{ fieldId: stand.fieldId, name: stand.name, value: "D17" }],
    };
    const rules = {
      revisionSha256: undo.revisionSha256,
      operations: [{ operationId: undo.operationId, name: "records.edit", kind: "edit", tableId }],
    } as const;
    const props = {
      workspaceId: "a",
      datasetId,
      name: "Booths",
      rules,
      onLoad: async () => ({
        datasetId,
        headRevision: 10,
        snapshotDigest: "e".repeat(64),
        entries: [{ ...entry(8), operation: "records.edit", undo }],
        nextBeforeRevision: null,
      }),
      onUndo: vi.fn(),
      onClose: vi.fn(),
      onError: vi.fn(),
    };
    function rows(
      id: string | number,
      version: number,
      values = { name: "Press East", stand: "D21" },
    ) {
      return new Map([[JSON.stringify(id), { id, version, values }]]);
    }
    const records = {
      tableId,
      fields: [name, stand],
      rows: rows("7", 4),
      snapshotDigest: "e".repeat(64),
    };
    const view = render(<HistoryOwner {...props} records={records} />);
    fireEvent.click(await screen.findByText("Edited Stand"));
    const button = () => screen.getByRole("button", { name: "Undo edit" });
    expect(button().hasAttribute("disabled")).toBe(true);
    expect(screen.getByText(/newer version.*blocks Undo/)).toBeTruthy();
    expect(screen.getByRole("table", { name: 'Record ID "7"' })).toBeTruthy();
    expect(screen.getByRole("cell", { name: '"D17"' })).toBeTruthy();
    expect(screen.queryByText(/Press East|D21|After/)).toBeNull();
    fireEvent.click(button());
    expect(props.onUndo).not.toHaveBeenCalled();

    for (const other of [
      { ...records, snapshotDigest: "f".repeat(64) },
      { ...records, snapshotDigest: undefined },
      { ...records, tableId: "other" },
      { ...records, rows: new Map() },
      { ...records, rows: rows(7, 4) },
      { ...records, rows: rows("7", 1) },
    ]) {
      view.rerender(<HistoryOwner {...props} records={other} />);
      expect(button().hasAttribute("disabled")).toBe(false);
      expect(screen.queryByText(/newer version.*blocks Undo/)).toBeNull();
    }
    view.rerender(
      <HistoryOwner
        {...props}
        records={records}
        rules={{ ...rules, revisionSha256: "c".repeat(64) }}
      />,
    );
    expect(button().hasAttribute("disabled")).toBe(false);

    const saved = rows("7", undo.expectedVersion, { name: "Press", stand: "D2" });
    for (const snapshotDigest of [undefined, "f".repeat(64)]) {
      view.rerender(
        <HistoryOwner {...props} records={{ ...records, rows: saved, snapshotDigest }} />,
      );
      expect(screen.queryByText(/Press|D2|After/)).toBeNull();
      expect(screen.getByRole("table", { name: 'Record ID "7"' })).toBeTruthy();
    }
    view.rerender(<HistoryOwner {...props} records={{ ...records, rows: saved }} />);
    expect(button().hasAttribute("disabled")).toBe(false);
    expect(screen.getByRole("table", { name: "Press" })).toBeTruthy();
    expect(screen.getByRole("cell", { name: '"D2"' })).toBeTruthy();

    view.rerender(
      <HistoryOwner
        {...props}
        key="reopened"
        records={{ ...records, rows: saved }}
        onLoad={async () => ({
          ...(await props.onLoad()),
          entries: [
            { ...entry(8), operation: "records.edit", undo: { ...undo, eventDigest: undefined } },
          ],
        })}
      />,
    );
    fireEvent.click(await screen.findByText("Edited Stand"));
    expect(screen.queryByText(/Press|D2|After/)).toBeNull();
    expect(screen.getByRole("table", { name: 'Record ID "7"' })).toBeTruthy();
    expect(screen.getByRole("cell", { name: '"D17"' })).toBeTruthy();
    expect(screen.getByText(/Undo is unavailable/)).toBeTruthy();
    expect(button().hasAttribute("disabled")).toBe(true);
    fireEvent.click(button());
    expect(props.onUndo).not.toHaveBeenCalled();
  });

  it("invalidates an old revision's pending undo without replaying it", async () => {
    const onError = vi.fn(),
      onChanged = vi.fn();
    const onUndo = vi.fn(() => Promise.reject(Error("Lost reply")));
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
    await screen.findByText("Undo not confirmed");
    const retry = onError.mock.calls[0]![2];
    view.rerender(<HistoryOwner {...props} revision={2} revisionSha256={"c".repeat(64)} />);
    expect(onError.mock.calls.at(-1)![0]).toContain("Check the records");
    expect(onError.mock.calls.at(-1)![2]).toBeNull();
    expect(screen.queryByText("Undo not confirmed")).toBeNull();
    await act(async () => retry());
    expect(onUndo).toHaveBeenCalledOnce();
    expect(onChanged).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Undo edit" }));
    expect(onUndo).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Close history" }));
    expect(screen.queryByRole("complementary")).toBeNull();
  });

  it("keeps the event and retry key when an approved Undo loses its reply", async () => {
    const onUndo = vi
        .fn<Parameters<typeof useCollectionHistoryUndo>[0]["invoke"]>()
        .mockRejectedValueOnce(Error("Lost reply"))
        .mockResolvedValue(undefined),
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
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledOnce());
    expect(onUndo).toHaveBeenCalledTimes(2);
    expect(onUndo.mock.calls[1]![0]).toEqual(onUndo.mock.calls[0]![0]);
    expect(onUndo).toHaveBeenCalledWith(
      {
        workspaceId: "a",
        datasetId,
        revision: 1,
        revisionSha256: reversal.revisionSha256,
        operationId: reversal.operationId,
        historyUndo: { revision: 3, digest: reversal.eventDigest },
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
});
