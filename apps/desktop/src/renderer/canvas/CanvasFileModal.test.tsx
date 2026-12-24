// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NewRecordOptions } from "../CollectionPage";
import { saveDraftsBeforeVersionChange } from "../pendingEditorDrafts";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { CanvasFileModal } from "./CanvasFileModal";

const mocks = vi.hoisted(() => ({
  mounts: 0,
  lastProps: null as null | {
    collectionPath: string;
    readOnly?: boolean;
    receivedShare?: boolean;
  },
  onNewRecord: null as
    | null
    | ((
        collectionPath: string,
        created?: (record: { path: string; recordId: string }) => void,
        options?: NewRecordOptions,
      ) => void),
}));

vi.mock("../FileInspector", () => ({
  FileInspector: (props: { path: string }) => (
    <div data-testid="mock-file-inspector" data-path={props.path} />
  ),
}));
vi.mock("../shell/lazyViews", async () => {
  const { useEffect } = await import("react");
  return {
    LazyCollectionPage: (props: {
      collectionPath: string;
      readOnly?: boolean;
      receivedShare?: boolean;
      automationFocus: { automationId: string } | null;
      onNewRecord: (
        collectionPath: string,
        created?: (record: { path: string; recordId: string }) => void,
        options?: NewRecordOptions,
      ) => void;
    }) => {
      mocks.lastProps = {
        collectionPath: props.collectionPath,
        readOnly: props.readOnly,
        receivedShare: props.receivedShare,
      };
      mocks.onNewRecord = props.onNewRecord;
      useEffect(() => {
        mocks.mounts += 1;
      }, []);
      return (
        <div data-testid="mock-collection-page" data-focus={props.automationFocus?.automationId}>
          {props.collectionPath}
        </div>
      );
    },
    LazyTransactionalCollection: (props: {
      datasetPath: string;
      expectedDatasetId?: string;
      tableId: string;
      placementView?: { value: { kind: string }; change: (view: never) => void };
      onTitle?: (title: string) => void;
      onOpenFile: (path: string) => void;
      automationFocus?: { automationId: string } | null;
    }) => {
      useEffect(() => {
        props.onTitle?.(props.tableId === "table-1" ? "Stock" : "Sales");
      }, [props.tableId, props.onTitle]);
      return (
        <div
          data-testid="mock-list"
          data-path={props.datasetPath}
          data-dataset={props.expectedDatasetId}
          data-table={props.tableId}
          data-view={props.placementView?.value.kind}
          data-focus={props.automationFocus?.automationId}
        >
          <button type="button" onClick={() => props.onOpenFile(props.datasetPath)}>
            Open source
          </button>
          <button
            type="button"
            onClick={() => props.placementView?.change({ kind: "board" } as never)}
          >
            Board view
          </button>
          <button type="button" onClick={() => props.onOpenFile("Stock/notes.md")}>
            Open notes
          </button>
        </div>
      );
    },
  };
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.mounts = 0;
  mocks.lastProps = null;
  mocks.onNewRecord = null;
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// The canvas shell holds every file window in its home's session.
const session =
  (workspaceId: string) =>
  ({ children }: { children: React.ReactNode }) => (
    <WorkspaceSessionProvider workspaceId={workspaceId}>{children}</WorkspaceSessionProvider>
  );

// A file the window shows reads its comments; these files have none.
const NO_COMMENTS = {
  listFileComments: async () => ({ fileObjectId: null, canComment: false, comments: [] }),
  onWorkspaceActivity: () => () => undefined,
};

describe("CanvasFileModal", () => {
  it("reports partial creation failures to onFailure and resumes with the same recordId on retry", async () => {
    const createCollectionRecord = vi
      .fn()
      .mockResolvedValueOnce({
        kind: "partial",
        created: ["tasks/Untitled.md"],
        missing: ["index"],
        retry: { mode: "resume", recordId: "rec_partial_7" },
      })
      .mockResolvedValueOnce({
        path: "tasks/Untitled.md",
        recordId: "rec_partial_7",
        delivery: "local",
      });
    vi.stubGlobal("dohcDesktop", { ...NO_COMMENTS, platform: "win32", createCollectionRecord });
    const report = vi.fn();
    render(
      <CanvasFileModal
        workspaceId="ws-col-partial"
        path="tasks/collection.yaml"
        files={[]}
        revision={0}
        versionEpoch={0}
        mountContentEpoch={0}
        report={report}
        notice={vi.fn()}
        onOpenPath={vi.fn()}
        onClose={vi.fn()}
      />,
      { wrapper: session("ws-col-partial") },
    );
    await screen.findByTestId("mock-collection-page");

    let capturedRetry: (() => void) | null = null;
    const onFailure = vi.fn(
      (failure: { partial?: boolean; recordId?: string; retry: (() => void) | null }) => {
        capturedRetry = failure.retry;
        return true;
      },
    );
    const created = vi.fn();
    await act(async () => {
      await mocks.onNewRecord?.("tasks", created, { open: false, onFailure });
    });

    expect(onFailure).toHaveBeenCalledWith(
      expect.objectContaining({ partial: true, retry: expect.any(Function) }),
    );
    expect(capturedRetry).not.toBeNull();
    expect(report).not.toHaveBeenCalled();

    await act(async () => {
      capturedRetry?.();
    });
    await waitFor(() =>
      expect(createCollectionRecord).toHaveBeenLastCalledWith({
        workspaceId: "ws-col-partial",
        collectionPath: "tasks",
        name: "Untitled",
        recordId: "rec_partial_7",
      }),
    );
    expect(created).toHaveBeenCalledWith(expect.objectContaining({ recordId: "rec_partial_7" }));
  });

  it("opens mounted share Collections read-only with Open to edit banner", async () => {
    vi.stubGlobal("dohcDesktop", { ...NO_COMMENTS, platform: "win32" });
    const onOpenToEdit = vi.fn();
    render(
      <CanvasFileModal
        workspaceId="ws-mounted-col"
        path="shared-with-me/team/tasks/collection.yaml"
        files={[{ path: "shared-with-me/team/tasks/collection.yaml", kind: "file" }]}
        revision={0}
        versionEpoch={0}
        mountContentEpoch={0}
        report={vi.fn()}
        notice={vi.fn()}
        onOpenPath={vi.fn()}
        onOpenToEdit={onOpenToEdit}
        onClose={vi.fn()}
      />,
      { wrapper: session("ws-mounted-col") },
    );
    await screen.findByTestId("mock-collection-page");
    expect(mocks.lastProps).toEqual({
      collectionPath: "shared-with-me/team/tasks",
      readOnly: true,
      receivedShare: true,
    });
    const banner = screen.getByTestId("edit-copy-notice");
    expect(banner.textContent).toContain("This copy is read-only.");
    fireEvent.click(screen.getByRole("button", { name: "Open to edit" }));
    expect(onOpenToEdit).toHaveBeenCalledTimes(1);
  });

  it.each([
    { folder: "answers", files: 1_000, tries: 2 },
    { folder: "can't be read", files: 2, tries: 4 },
  ])("numbers new records past files not listed yet when their folder $folder", async (each) => {
    const taken = Array.from({ length: each.files }, (_, i) =>
      i ? `Untitled ${i + 1}` : "Untitled",
    );
    const there = new Set(taken);
    const createCollectionRecord = vi.fn(async ({ name }: { name: string }) => {
      const path = `tasks/${name}.md`;
      if (there.has(name))
        throw new Error(
          `Error invoking remote method 'desktop:create-collection-record': Error [EEXIST]: ${path} already exists. Choose another record name.`,
        );
      there.add(name);
      return { path, recordId: name, delivery: "local" as const };
    });
    const listWorkspaceFiles = vi.fn(async (_input: unknown) => {
      if (each.folder !== "answers") throw new Error("unreadable");
      const paths = taken.map((name) => `tasks/${name.toLowerCase()}.md`);
      return {
        files: paths.slice(1).map((path) => ({ path, kind: "file" })),
        folders: paths.slice(0, 1),
      };
    });
    const report = vi.fn();
    vi.stubGlobal("dohcDesktop", {
      ...NO_COMMENTS,
      platform: "win32",
      createCollectionRecord,
      listWorkspaceFiles,
    });
    render(
      <CanvasFileModal
        workspaceId="ws-col-unread"
        path="tasks/collection.yaml"
        files={[]}
        revision={0}
        versionEpoch={0}
        mountContentEpoch={0}
        report={report}
        notice={vi.fn()}
        onOpenPath={vi.fn()}
        onClose={vi.fn()}
      />,
      { wrapper: session("ws-col-unread") },
    );
    await screen.findByTestId("mock-collection-page");
    await act(async () => {
      await Promise.all([
        mocks.onNewRecord?.("tasks", undefined, { open: false }),
        mocks.onNewRecord?.("tasks", undefined, { open: false }),
      ]);
    });
    expect([...there].slice(each.files)).toEqual(
      [1, 2].map((next) => `Untitled ${each.files + next}`),
    );
    expect(createCollectionRecord).toHaveBeenCalledTimes(each.tries);
    expect(listWorkspaceFiles).toHaveBeenCalledWith({
      workspaceId: "ws-col-unread",
      folderPath: "tasks",
    });
    expect(report).not.toHaveBeenCalled();
  });

  it("still creates a record when its list closes while the folder is read", async () => {
    let answer!: (listed: unknown) => void;
    const createCollectionRecord = vi.fn(async ({ name }: { name: string }) => ({
      path: `tasks/${name}.md`,
      recordId: name,
      delivery: "local" as const,
    }));
    vi.stubGlobal("dohcDesktop", {
      ...NO_COMMENTS,
      platform: "win32",
      createCollectionRecord,
      listWorkspaceFiles: vi.fn(() => new Promise((resolve) => (answer = resolve))),
    });
    const onOpenPath = vi.fn();
    const onFailure = vi.fn(() => true);
    const view = render(
      <CanvasFileModal
        workspaceId="ws-col-closed"
        path="tasks/collection.yaml"
        files={[]}
        revision={0}
        versionEpoch={0}
        mountContentEpoch={0}
        report={vi.fn()}
        notice={vi.fn()}
        onOpenPath={onOpenPath}
        onClose={vi.fn()}
      />,
      { wrapper: session("ws-col-closed") },
    );
    await screen.findByTestId("mock-collection-page");
    const adding = mocks.onNewRecord?.("tasks", undefined, { title: "Buy milk", onFailure });
    view.unmount();
    answer({ files: [], folders: [] });
    await adding;
    expect(createCollectionRecord).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ collectionPath: "tasks", name: "Buy milk" }),
    );
    expect(onFailure).not.toHaveBeenCalled();
    expect(onOpenPath).not.toHaveBeenCalled();
  });

  it("lets the version change once a new record is created, before the files are read again", async () => {
    const listed = Promise.withResolvers<unknown>();
    const made = Promise.withResolvers<unknown>();
    const createCollectionRecord = vi.fn(() => made.promise);
    vi.stubGlobal("dohcDesktop", {
      ...NO_COMMENTS,
      platform: "win32",
      createCollectionRecord,
      listWorkspaceFiles: vi.fn(() => listed.promise),
    });
    const onRefreshFiles = vi.fn(() => new Promise<void>(() => {}));
    render(
      <CanvasFileModal
        workspaceId="ws-col-version"
        path="tasks/collection.yaml"
        files={[]}
        revision={0}
        versionEpoch={0}
        mountContentEpoch={0}
        report={vi.fn()}
        notice={vi.fn()}
        onOpenPath={vi.fn()}
        onRefreshFiles={onRefreshFiles}
        onClose={vi.fn()}
      />,
      { wrapper: session("ws-col-version") },
    );
    await screen.findByTestId("mock-collection-page");
    const changing = vi.fn();
    mocks.onNewRecord?.("tasks", undefined, { title: "Buy milk" });
    void saveDraftsBeforeVersionChange("ws-col-version").then(changing);

    listed.resolve({ files: [], folders: [] });
    await waitFor(() => expect(createCollectionRecord).toHaveBeenCalledOnce());
    expect(changing).not.toHaveBeenCalled();
    made.resolve({ path: "tasks/Buy milk.md", recordId: "rec_1", delivery: "local" });
    await waitFor(() => expect(changing).toHaveBeenCalledWith(null));
    expect(onRefreshFiles).toHaveBeenCalledOnce();
  });

  it("avoids folder collisions and prunes pending record paths once listed", async () => {
    const createCollectionRecord = vi
      .fn()
      .mockResolvedValueOnce({
        path: "tasks/Alpha 2.md",
        recordId: "rec_2",
        delivery: "local" as const,
      })
      .mockResolvedValueOnce({
        path: "tasks/Alpha 2.md",
        recordId: "rec_3",
        delivery: "local" as const,
      });
    vi.stubGlobal("dohcDesktop", { ...NO_COMMENTS, platform: "win32", createCollectionRecord });
    const view = render(
      <CanvasFileModal
        workspaceId="ws-col-folders"
        path="tasks/collection.yaml"
        files={[{ path: "tasks/collection.yaml", kind: "file" }]}
        folders={["tasks/Alpha.md"]}
        revision={0}
        versionEpoch={0}
        mountContentEpoch={0}
        report={vi.fn()}
        notice={vi.fn()}
        onOpenPath={vi.fn()}
        onClose={vi.fn()}
      />,
      { wrapper: session("ws-col-folders") },
    );
    await screen.findByTestId("mock-collection-page");

    await act(async () => {
      await mocks.onNewRecord?.("tasks", undefined, { title: "Alpha", open: false });
    });
    expect(createCollectionRecord).toHaveBeenCalledWith({
      workspaceId: "ws-col-folders",
      collectionPath: "tasks",
      name: "Alpha 2",
      recordId: undefined,
    });

    // Listing the created file prunes pendingRecordPaths; later removing it frees the name again.
    view.rerender(
      <CanvasFileModal
        workspaceId="ws-col-folders"
        path="tasks/collection.yaml"
        files={[
          { path: "tasks/collection.yaml", kind: "file" },
          { path: "tasks/Alpha 2.md", kind: "file" },
        ]}
        folders={["tasks/Alpha.md"]}
        revision={1}
        versionEpoch={0}
        mountContentEpoch={0}
        report={vi.fn()}
        notice={vi.fn()}
        onOpenPath={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    view.rerender(
      <CanvasFileModal
        workspaceId="ws-col-folders"
        path="tasks/collection.yaml"
        files={[{ path: "tasks/collection.yaml", kind: "file" }]}
        folders={["tasks/Alpha.md"]}
        revision={2}
        versionEpoch={0}
        mountContentEpoch={0}
        report={vi.fn()}
        notice={vi.fn()}
        onOpenPath={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await act(async () => {
      await mocks.onNewRecord?.("tasks", undefined, { title: "Alpha", open: false });
    });
    expect(createCollectionRecord).toHaveBeenLastCalledWith({
      workspaceId: "ws-col-folders",
      collectionPath: "tasks",
      name: "Alpha 2",
      recordId: undefined,
    });
  });

  it("keeps a Collection it can't reach as a List with Try again, not editable JSON", async () => {
    const dataset = vi
      .fn()
      .mockRejectedValueOnce(
        // A folder name that only contains the refusal's words is not the refusal.
        new Error(
          "Error invoking remote method 'desktop:dataset': Error: Couldn't reach the server for Collection reference broken: Stock/dataset.json.",
        ),
      )
      .mockResolvedValue({
        kind: "description",
        dataset: { datasetId: "dataset-1", tables: [{ tableId: "table-1", name: "Stock" }] },
      });
    vi.stubGlobal("dohcDesktop", { ...NO_COMMENTS, platform: "win32", dataset });
    render(
      <WorkspaceSessionProvider workspaceId="ws-offline-list">
        <CanvasFileModal
          workspaceId="ws-offline-list"
          path="Stock/dataset.json"
          files={[{ path: "Stock/dataset.json", kind: "file" }]}
          revision={0}
          versionEpoch={0}
          mountContentEpoch={0}
          report={vi.fn()}
          notice={vi.fn()}
          onOpenPath={vi.fn()}
          onClose={vi.fn()}
        />
      </WorkspaceSessionProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(screen.queryByTestId("mock-file-inspector")).toBeNull();
    expect((await screen.findByTestId("mock-list")).dataset.table).toBe("table-1");
    expect(screen.queryByTestId("mock-file-inspector")).toBeNull();
  });

  it("shows a Notice's automation in the ⚡ panel of its Collection or of the List that lists it", async () => {
    const dataset = vi.fn().mockResolvedValue({
      kind: "description",
      dataset: {
        datasetId: "dataset-1",
        tables: [
          { tableId: "table-1", name: "Stock" },
          { tableId: "table-2", name: "Sales" },
        ],
      },
    });
    vi.stubGlobal("dohcDesktop", { ...NO_COMMENTS, platform: "win32", dataset });
    const focus = { automationId: "restock", run: "run-1", controls: false, seq: 1 };
    const modal = (path: string, tableId: string | null) => (
      <WorkspaceSessionProvider workspaceId="ws-focus">
        <CanvasFileModal
          workspaceId="ws-focus"
          path={path}
          files={[{ path, kind: "file" }]}
          revision={0}
          versionEpoch={0}
          mountContentEpoch={0}
          report={vi.fn()}
          notice={vi.fn()}
          onOpenPath={vi.fn()}
          automationFocus={{ ...focus, path, tableId }}
          onAutomationFocused={vi.fn()}
          onClose={vi.fn()}
        />
      </WorkspaceSessionProvider>
    );
    const view = render(modal("Stock/dataset.json", "table-2"));
    const list = await screen.findByTestId("mock-list");
    expect(list.dataset.table).toBe("table-2");
    expect(list.dataset.focus).toBe("restock");

    // A Notice for the other List, while this one shows a board, opens it from its plain table.
    fireEvent.click(screen.getByRole("tab", { name: "Stock" }));
    fireEvent.click(await screen.findByRole("button", { name: "Board view" }));
    expect(screen.getByTestId("mock-list").dataset.view).toBe("board");
    focus.seq = 2;
    view.rerender(modal("Stock/dataset.json", "table-2"));
    await waitFor(() => expect(screen.getByTestId("mock-list").dataset.table).toBe("table-2"));
    expect(screen.getByTestId("mock-list").dataset.view).toBe("table");

    view.unmount();
    const page = render(modal("tasks/collection.yaml", null));
    expect((await screen.findByTestId("mock-collection-page")).dataset.focus).toBe("restock");
    // A Notice that arrives while the source shows brings the Collection view back.
    fireEvent.click(screen.getByRole("button", { name: "Show source" }));
    expect(screen.queryByTestId("mock-collection-page")).toBeNull();
    expect(screen.getByRole("button", { name: "Back to list" })).toBeTruthy();
    focus.seq = 3;
    page.rerender(modal("tasks/collection.yaml", null));
    expect((await screen.findByTestId("mock-collection-page")).dataset.focus).toBe("restock");
  });

  it("keeps a received copy's dataset.json in the file view", async () => {
    vi.stubGlobal("dohcDesktop", { ...NO_COMMENTS, platform: "win32" });
    render(
      <CanvasFileModal
        workspaceId="ws-mounted-list"
        path="shared-with-me/team/Stock/dataset.json"
        files={[]}
        revision={0}
        versionEpoch={0}
        mountContentEpoch={0}
        report={vi.fn()}
        notice={vi.fn()}
        onOpenPath={vi.fn()}
        onClose={vi.fn()}
      />,
      { wrapper: session("ws-mounted-list") },
    );
    expect(await screen.findByTestId("mock-file-inspector")).toBeTruthy();
    expect(screen.queryByTestId("mock-list")).toBeNull();
  });
});
