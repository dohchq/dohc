// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DatasetHistoryRevision } from "@dohc/cli/dataset";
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

  it("names an earlier record change by the rules it was saved under", async () => {
    const older = "c".repeat(64),
      custom = "d".repeat(64),
      missing = "e".repeat(64);
    const owned = `owner_${reversal.operationId.replaceAll("-", "")}`;
    const operation = (name: string, kind: "create" | "edit", operationId = datasetId) => ({
      name,
      kind,
      tableId: datasetId,
      operationId,
    });
    const saved: Record<string, ReturnType<typeof operation>[]> = {
      [older]: [
        operation("records.create", "create"),
        operation(owned, "edit", reversal.operationId),
      ],
      // Custom rules may use a generated name for something else.
      [custom]: [operation("records.create", "edit")],
    };
    const onLoadRevision = vi.fn(async (hash: string) => {
      if (!saved[hash]) throw Error("This saved revision is unavailable.");
      return {
        revision: { revisionSha256: hash, definition: { operations: saved[hash] } },
      } as unknown as DatasetHistoryRevision;
    });
    const change = (revision: number, name: string, approvedRevisionHash: string) => ({
      ...entry(revision),
      operation: name,
      approvedRevisionHash,
    });
    const onLoad = async () => ({
      datasetId,
      headRevision: 6,
      entries: [
        change(6, "records.create", reversal.revisionSha256),
        change(5, owned, older),
        change(4, "records.create", older),
        change(3, "records.create", custom),
        change(2, owned, missing),
        change(1, "submit", "f".repeat(64)),
      ],
      nextBeforeRevision: null,
    });
    const panel = (refreshVersion: number, revisionSha256 = reversal.revisionSha256) => (
      <CollectionHistoryPanel
        workspaceId="a"
        datasetId={datasetId}
        name="Orders"
        onLoad={onLoad}
        onLoadRevision={onLoadRevision}
        onError={vi.fn()}
        onClose={vi.fn()}
        opened={1}
        focus
        refreshVersion={refreshVersion}
        rules={{ revisionSha256, operations: [operation("records.create", "create")] }}
      />
    );
    const titles = () =>
      [...document.querySelectorAll("details > summary span.font-medium")].map(
        (title) => title.textContent,
      );
    const expected = [
      "Added a record",
      "Edited a record",
      "Added a record",
      "records.create",
      owned,
      "submit",
    ];
    const view = render(panel(0));
    await waitFor(() => expect(titles()).toEqual(expected));
    // Saved rules never change, so a refresh asks again only for those it could not read.
    expect(onLoadRevision.mock.calls.map(([hash]) => hash)).toEqual([older, custom, missing]);
    view.rerender(panel(1));
    await waitFor(() => expect(onLoadRevision).toHaveBeenCalledTimes(4));
    expect(onLoadRevision.mock.calls.at(-1)![0]).toBe(missing);
    await waitFor(() => expect(screen.queryByText("Loading history…")).toBeNull());
    expect(titles()).toEqual(expected);
    // A field change while History is open makes the newest entry an earlier one.
    saved[reversal.revisionSha256] = [operation("records.create", "create")];
    view.rerender(panel(1, "9".repeat(64)));
    await waitFor(() =>
      expect(onLoadRevision.mock.calls.map(([hash]) => hash)).toContain(reversal.revisionSha256),
    );
    await waitFor(() => expect(titles()).toEqual(expected));
  });

  it("shows History while an earlier entry's rules are still being read", async () => {
    const older = "c".repeat(64);
    const rules = deferred<DatasetHistoryRevision>();
    const onLoadRevision = vi.fn(() => rules.promise);
    const onLoad = vi.fn(async () => ({
      datasetId,
      headRevision: 2,
      entries: [
        entry(2),
        { ...entry(1), operation: "records.create", approvedRevisionHash: older },
      ],
      nextBeforeRevision: null,
    }));
    const panel = (refreshVersion: number) => (
      <CollectionHistoryPanel
        workspaceId="a"
        datasetId={datasetId}
        name="Orders"
        onLoad={onLoad}
        onLoadRevision={onLoadRevision}
        onError={vi.fn()}
        onClose={vi.fn()}
        opened={1}
        focus
        refreshVersion={refreshVersion}
        rules={{ revisionSha256: reversal.revisionSha256, operations: [] }}
      />
    );
    const view = render(panel(0));
    expect(await screen.findByText("#1")).toBeTruthy();
    expect(screen.queryByText("Loading history…")).toBeNull();
    expect(screen.queryByText("records.create")).toBeNull();
    // A refresh while the rules are being read does not ask for them twice.
    view.rerender(panel(1));
    await waitFor(() => expect(onLoad).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText("Loading history…")).toBeNull());
    expect(onLoadRevision).toHaveBeenCalledTimes(1);
    await act(async () =>
      rules.resolve({
        revision: {
          revisionSha256: older,
          definition: {
            operations: [
              {
                name: "records.create",
                kind: "create",
                tableId: datasetId,
                operationId: datasetId,
              },
            ],
          },
        },
      } as unknown as DatasetHistoryRevision),
    );
    expect(screen.getByText("Added a record")).toBeTruthy();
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
