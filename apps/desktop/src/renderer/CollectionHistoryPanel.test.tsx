// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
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
  it("names a generated owner edit only with its matching operation and approved revision", async () => {
    const operation = `owner_${reversal.operationId.replaceAll("-", "")}`;
    const edit = {
      name: operation,
      kind: "edit" as const,
      tableId: datasetId,
      operationId: reversal.operationId,
    };
    const onLoad = async () => ({
      datasetId,
      headRevision: 3,
      entries: [{ ...entry(3), operation, undo: reversal }],
      nextBeforeRevision: null,
    });
    const panel = (operationId: string, revisionSha256: string) => (
      <CollectionHistoryPanel
        workspaceId="a"
        datasetId={datasetId}
        name="Orders"
        onLoad={onLoad}
        onError={vi.fn()}
        onClose={vi.fn()}
        opened={1}
        focus
        rules={{ revisionSha256, operations: [{ ...edit, operationId }] }}
      />
    );
    const view = render(panel(reversal.operationId, reversal.revisionSha256));
    expect(await screen.findByText("Edited Name")).toBeTruthy();
    view.rerender(panel(datasetId, reversal.revisionSha256));
    expect(screen.getByText(operation)).toBeTruthy();
    view.rerender(panel(reversal.operationId, "c".repeat(64)));
    expect(screen.getByText(operation)).toBeTruthy();
  });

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
});
