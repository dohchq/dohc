// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DatasetHistoryPage } from "@dohc/cli/dataset";
import { deferred } from "../testing/deferred";
import { CollectionHistoryPanel, type CollectionHistoryPanelProps } from "./CollectionHistoryPanel";
import { useState } from "react";
import { useCollectionHistoryUndo } from "./useCollectionHistoryUndo";
import { SidePanelHidden } from "./collections/sidePanelHidden";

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
  it("keeps the page it shows and the change opened in it out of sight while its page hides the side panel", async () => {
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
      onUndo: vi.fn(),
      onClose: vi.fn(),
      onError: vi.fn(),
    };
    const shown = (hidden: boolean) => (
      <SidePanelHidden.Provider value={hidden}>
        <HistoryOwner {...props} />
      </SidePanelHidden.Provider>
    );
    const view = render(shown(false));
    fireEvent.click(await screen.findByText("submit"));
    const undo = screen.getByRole("button", { name: "Undo edit" });
    const panel = screen.getByTestId("collection-history-panel");
    view.rerender(shown(true));
    expect(panel.hidden).toBe(true);
    expect(screen.queryByRole("button", { name: "Undo edit" })).toBeNull();
    view.rerender(shown(false));
    expect(screen.getByTestId("collection-history-panel")).toBe(panel);
    expect(panel.hidden).toBe(false);
    expect(screen.getByRole("button", { name: "Undo edit" })).toBe(undo);
    expect(onLoad).toHaveBeenCalledOnce();
  });
  it("names who made each change, and reloads when names arrive", async () => {
    let namesChanged: ((event: { workspaceId: string }) => void) | undefined;
    window.dohcDesktop = {
      onHistoryNamesChanged: (listener: (event: { workspaceId: string }) => void) => {
        namesChanged = listener;
        return () => {};
      },
    } as unknown as NonNullable<typeof window.dohcDesktop>;
    let member = "Someone you shared with";
    const onLoad = vi.fn(async (): Promise<DatasetHistoryPage> => ({
      datasetId,
      headRevision: 3,
      entries: [
        { ...entry(3), by: { kind: "agent", name: "Claude", person: "You", app: "roadmap-pm" } },
        { ...entry(2), by: { kind: "person", name: member } },
        entry(1),
      ],
      nextBeforeRevision: null,
    }));
    try {
      render(
        <CollectionHistoryPanel
          opened={1}
          focus={false}
          workspaceId="w"
          datasetId={datasetId}
          name="Roadmap"
          onLoad={onLoad}
          onClose={() => {}}
          onError={() => {}}
        />,
      );
      const agent = await screen.findByText("Claude");
      expect(agent.className).toContain("text-agent");
      expect(agent.parentElement?.textContent).toBe("Claudefor Youthrough app roadmap-pm");
      expect(screen.getByText("Someone you shared with")).toBeTruthy();
      member = "dana@example.com";
      act(() => namesChanged?.({ workspaceId: "other" }));
      expect(onLoad).toHaveBeenCalledTimes(1);
      act(() => namesChanged?.({ workspaceId: "w" }));
      expect(await screen.findByText("dana@example.com")).toBeTruthy();
      const oldest = screen.getAllByTitle("Revision").find((node) => node.textContent === "1")!;
      expect(oldest.parentElement?.textContent).not.toMatch(/You|Link holder|Agent/);
    } finally {
      delete window.dohcDesktop;
    }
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
      fireEvent.click(await screen.findByText("submit"));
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
  it("reads again when records change elsewhere, and keeps an Undo not yet confirmed", async () => {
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
      onClose: vi.fn(),
      onError: vi.fn(),
    };
    const view = render(<HistoryOwner {...props} />);
    fireEvent.click(await screen.findByText("submit"));
    fireEvent.click(screen.getByRole("button", { name: "Undo edit" }));
    await screen.findByText("Undo not confirmed");
    view.rerender(<HistoryOwner {...props} changed={1} />);
    await waitFor(() => expect(onLoad).toHaveBeenCalledTimes(2));
    expect(screen.getByText("Undo not confirmed")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onUndo).toHaveBeenCalledTimes(2);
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
    fireEvent.click(screen.getByText("submit"));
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
    fireEvent.click(await screen.findByText("submit"));
    fireEvent.click(screen.getByRole("button", { name: "Undo edit" }));
    await screen.findByRole("button", { name: "Try again" });
    fireEvent.click(screen.getByRole("button", { name: "Close history" }));
    expect(screen.queryByRole("complementary")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open history" }));
    await screen.findByText('"Alice"');
    fireEvent.click(screen.getByText("submit"));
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
  it("continues a pending undo after dismissal and suppresses retry after its owner unmounts", async () => {
    const pending = deferred<unknown>(),
      onError = vi.fn(),
      onChanged = vi.fn();
    const onUndo = vi
      .fn()
      .mockImplementationOnce(() => pending.promise)
      .mockRejectedValueOnce(Error("Offline"));
    const onLoad = vi.fn(async () => ({
      datasetId,
      headRevision: 3,
      entries: [{ ...entry(3), undo: reversal }],
      nextBeforeRevision: null,
    }));
    const view = render(
      <HistoryOwner
        workspaceId="a"
        datasetId={datasetId}
        name="Fundraiser"
        onLoad={onLoad}
        onUndo={onUndo}
        onChanged={onChanged}
        onClose={vi.fn()}
        onError={onError}
      />,
    );
    fireEvent.click(await screen.findByText("submit"));
    fireEvent.click(screen.getByRole("button", { name: "Undo edit" }));
    fireEvent.click(screen.getByRole("button", { name: "Close history" }));
    expect(onUndo.mock.calls[0]![1].aborted).toBe(false);
    await act(async () => pending.resolve({}));
    expect(onChanged).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Open history" }));
    fireEvent.click(await screen.findByText("submit"));
    fireEvent.click(screen.getByRole("button", { name: "Undo edit" }));
    await waitFor(() => expect(onError).toHaveBeenCalledOnce());
    view.unmount();
    await act(async () => {
      onError.mock.calls[0]![2]();
    });
    expect(onUndo).toHaveBeenCalledTimes(2);
  });
  it("shows saved-operation details and pages by revision", async () => {
    const onLoad = vi
      .fn<CollectionHistoryPanelProps["onLoad"]>()
      .mockResolvedValueOnce({
        datasetId,
        headRevision: 3,
        entries: [entry(3), entry(2)],
        nextBeforeRevision: 2,
      })
      .mockResolvedValueOnce({
        datasetId,
        headRevision: 3,
        entries: [entry(1)],
        nextBeforeRevision: null,
      });
    render(
      <CollectionHistoryPanel
        opened={1}
        focus={false}
        workspaceId="a"
        datasetId={datasetId}
        name="Fundraiser"
        onLoad={onLoad}
        onClose={vi.fn()}
        onError={vi.fn()}
      />,
    );
    await screen.findByText("3");
    expect(screen.getAllByText("Approved rules")).toHaveLength(2);
    expect(screen.queryByText("a".repeat(64))).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Older actions" }));
    await waitFor(() => expect(onLoad).toHaveBeenCalledTimes(2));
    expect(onLoad.mock.calls[1]![0]).toMatchObject({ datasetId, beforeRevision: 2, limit: 50 });
    await waitFor(() => expect(screen.queryByText("3")).toBeNull());
    expect(screen.getAllByText("1").length).toBeGreaterThan(0);
  });
  it("marks each change an automation made with its name, or its id once the name is gone", async () => {
    const onLoad = vi.fn(async () => ({
      datasetId,
      headRevision: 3,
      nextBeforeRevision: null,
      entries: [
        {
          ...entry(3),
          automation: {
            automationId: "collection:Budget#close-paid",
            depth: 1,
            name: "Close paid invoices",
          },
        },
        { ...entry(2), automation: { automationId: "collection:Budget#stamp", depth: 2 } },
        entry(1),
      ],
    }));
    render(
      <CollectionHistoryPanel
        opened={1}
        focus={false}
        workspaceId="a"
        datasetId={datasetId}
        name="Budget"
        onLoad={onLoad}
        onClose={vi.fn()}
        onError={vi.fn()}
      />,
    );
    expect((await screen.findByText("Close paid invoices")).parentElement).toHaveProperty(
      "title",
      "Automation",
    );
    expect(screen.getByText("stamp").parentElement).toHaveProperty("title", "Automation");
    expect(screen.getAllByTitle("Automation")).toHaveLength(2);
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
    expect(screen.queryByText("99")).toBeNull();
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

  it("keeps the shown actions when older actions cannot load, and retries that page", async () => {
    const onLoad = vi
      .fn<CollectionHistoryPanelProps["onLoad"]>()
      .mockResolvedValueOnce({
        datasetId,
        headRevision: 9,
        entries: [entry(9)],
        nextBeforeRevision: 9,
      })
      .mockRejectedValueOnce(new Error("Offline"));
    render(
      <CollectionHistoryPanel
        opened={1}
        focus={false}
        workspaceId="a"
        datasetId={datasetId}
        name="Fundraiser"
        onLoad={onLoad}
        onClose={vi.fn()}
        onError={vi.fn()}
      />,
    );
    expect(screen.getByRole("heading").textContent).toBe("History of Fundraiser");
    await screen.findByText("9");
    fireEvent.click(screen.getByRole("button", { name: "Older actions" }));
    await screen.findByTestId("collection-history-failed");
    expect(screen.getByText("9")).toBeTruthy();
    onLoad.mockResolvedValueOnce({
      datasetId,
      headRevision: 9,
      entries: [entry(8)],
      nextBeforeRevision: null,
    });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onLoad.mock.calls.at(-1)![0].beforeRevision).toBe(9);
    await screen.findByText("8");
  });

  it("keeps an older page when the Collection changes, and shows the newest on the next open", async () => {
    const onLoad = vi.fn<CollectionHistoryPanelProps["onLoad"]>(async (input) => ({
      datasetId,
      headRevision: 3,
      entries: input.beforeRevision === undefined ? [entry(3), entry(2)] : [entry(1)],
      nextBeforeRevision: input.beforeRevision === undefined ? 2 : null,
    }));
    const props = {
      workspaceId: "a",
      datasetId,
      name: "Fundraiser",
      focus: false,
      onLoad,
      onClose: vi.fn(),
      onError: vi.fn(),
    };
    const view = render(<CollectionHistoryPanel {...props} opened={1} refreshVersion={0} />);
    await screen.findByText("3");
    fireEvent.click(screen.getByRole("button", { name: "Older actions" }));
    await waitFor(() => expect(screen.queryByText("3")).toBeNull());
    view.rerender(<CollectionHistoryPanel {...props} opened={1} refreshVersion={1} />);
    await waitFor(() => expect(onLoad).toHaveBeenCalledTimes(3));
    expect(onLoad.mock.calls[2]![0].beforeRevision).toBe(2);
    view.rerender(<CollectionHistoryPanel {...props} opened={2} refreshVersion={1} />);
    await waitFor(() => expect(onLoad).toHaveBeenCalledTimes(4));
    expect(onLoad.mock.calls[3]![0].beforeRevision).toBeUndefined();
    expect(await screen.findByText("3")).toBeTruthy();
  });

  it("still shows the older actions asked for when the Collection changes while they load", async () => {
    let calls = 0;
    const onLoad = vi.fn<CollectionHistoryPanelProps["onLoad"]>((input) =>
      // The first ask for older actions is still loading when the change comes.
      ++calls === 2
        ? new Promise(() => {})
        : Promise.resolve({
            datasetId,
            headRevision: 3,
            entries: input.beforeRevision === undefined ? [entry(3), entry(2)] : [entry(1)],
            nextBeforeRevision: input.beforeRevision === undefined ? 2 : null,
          }),
    );
    const props = {
      workspaceId: "a",
      datasetId,
      name: "Fundraiser",
      focus: false,
      onLoad,
      onClose: vi.fn(),
      onError: vi.fn(),
    };
    const view = render(<CollectionHistoryPanel {...props} opened={1} refreshVersion={0} />);
    await screen.findByText("3");
    fireEvent.click(screen.getByRole("button", { name: "Older actions" }));
    view.rerender(<CollectionHistoryPanel {...props} opened={1} refreshVersion={1} />);
    expect(onLoad).toHaveBeenCalledTimes(3);
    expect(onLoad.mock.calls[2]![0].beforeRevision).toBe(2);
    await waitFor(() =>
      expect(screen.getAllByTitle("Revision").map((tag) => tag.textContent)).toEqual(["1"]),
    );
  });

  it.each([true, false])(
    "takes focus only when its open asks (focus: %s), and Escape closes it and goes back to the table",
    async (focus) => {
      const onClose = vi.fn(),
        pageKey = vi.fn();
      render(
        // The page around the panel, with its menu and table.
        <section onKeyDown={pageKey}>
          <button type="button" aria-label="Manage Collection" />
          <div>
            <div role="grid" tabIndex={0} aria-label="Records" />
            <CollectionHistoryPanel
              opened={1}
              focus={focus}
              workspaceId="a"
              datasetId={datasetId}
              name="Fundraiser"
              onLoad={async () => ({
                datasetId,
                headRevision: 0,
                entries: [],
                nextBeforeRevision: null,
              })}
              onClose={onClose}
              onError={vi.fn()}
            />
          </div>
        </section>,
      );
      const panel = screen.getByRole("complementary", { name: "History of Fundraiser" });
      expect(document.activeElement === panel).toBe(focus);
      panel.focus();
      fireEvent.keyDown(panel, { key: "Escape" });
      expect(onClose).toHaveBeenCalledOnce();
      expect(pageKey).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(screen.getByRole("grid"));
    },
  );

  it.each([
    ["has no table, as on a board", <ul key="cards" aria-label="Cards" />],
    ["has an empty table", <div key="grid" role="grid" aria-label="Records" />],
  ])("goes back to the page's menu on Escape where the view %s", async (_, view) => {
    render(
      <section>
        <button type="button" aria-label="Manage Collection" />
        <div>
          {view}
          <CollectionHistoryPanel
            opened={1}
            focus
            workspaceId="a"
            datasetId={datasetId}
            name="Fundraiser"
            onLoad={async () => ({
              datasetId,
              headRevision: 0,
              entries: [],
              nextBeforeRevision: null,
            })}
            onClose={vi.fn()}
            onError={vi.fn()}
          />
        </div>
      </section>,
    );
    fireEvent.keyDown(screen.getByRole("complementary"), { key: "Escape" });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Manage Collection" }));
  });

  it("keeps focus in the panel when the pressed control turns off or goes away while it works", async () => {
    const refresh = deferred<DatasetHistoryPage>(),
      retry = deferred<DatasetHistoryPage>(),
      onClose = vi.fn();
    const onLoad = vi
      .fn<CollectionHistoryPanelProps["onLoad"]>()
      .mockResolvedValueOnce({
        datasetId,
        headRevision: 5,
        entries: [entry(5)],
        nextBeforeRevision: null,
      })
      .mockImplementationOnce(() => refresh.promise)
      .mockImplementationOnce(() => retry.promise);
    render(
      <CollectionHistoryPanel
        opened={1}
        focus
        workspaceId="a"
        datasetId={datasetId}
        name="Fundraiser"
        onLoad={onLoad}
        onClose={onClose}
        onError={vi.fn()}
      />,
    );
    const panel = screen.getByRole("complementary");
    await screen.findByText("5");
    const button = screen.getByRole("button", { name: "Refresh" });
    button.focus();
    fireEvent.click(button);
    expect(button.hasAttribute("disabled")).toBe(true);
    expect(document.activeElement).toBe(panel);
    await act(async () => refresh.reject(new Error("Offline")));
    const again = screen.getByRole("button", { name: "Try again" });
    again.focus();
    fireEvent.click(again);
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(document.activeElement).toBe(panel);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });
});
