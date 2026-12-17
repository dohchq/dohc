// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NewRecordOptions } from "../CollectionPage";
import { advanceCollectionWriteLineage } from "../collections/recordFieldWrites";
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
      return <div data-testid="mock-collection-page">{props.collectionPath}</div>;
    },
    LazyTransactionalCollection: (props: {
      datasetPath: string;
      expectedDatasetId?: string;
      tableId: string;
      placementView?: { value: { kind: string } };
      onTitle?: (title: string) => void;
      onOpenFile: (path: string) => void;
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
        >
          <button type="button" onClick={() => props.onOpenFile(props.datasetPath)}>
            Open source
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

describe("CanvasFileModal", () => {
  it("routes collection record creation through bridge().createCollectionRecord and returns its minted recordId", async () => {
    const createCollectionRecord = vi.fn(async () => ({
      path: "tasks/Buy apples.md",
      recordId: "rec_minted_123",
      delivery: "local" as const,
    }));
    const createWorkspaceFile = vi.fn();
    vi.stubGlobal("dohcDesktop", {
      platform: "win32",
      createCollectionRecord,
      createWorkspaceFile,
    });
    const onOpenPath = vi.fn();
    const onRefreshFiles = vi.fn();
    render(
      <CanvasFileModal
        workspaceId="ws-col"
        path="tasks/collection.yaml"
        files={[{ path: "tasks/collection.yaml", kind: "file" }]}
        revision={0}
        versionEpoch={0}
        mountContentEpoch={0}
        report={vi.fn()}
        notice={vi.fn()}
        onOpenPath={onOpenPath}
        onRefreshFiles={onRefreshFiles}
        onClose={vi.fn()}
      />,
    );
    await screen.findByTestId("mock-collection-page");

    const created = vi.fn();
    await act(async () => {
      await mocks.onNewRecord?.("tasks", created, { title: "Buy apples", open: false });
    });

    expect(createWorkspaceFile).not.toHaveBeenCalled();
    expect(createCollectionRecord).toHaveBeenCalledWith({
      workspaceId: "ws-col",
      collectionPath: "tasks",
      name: "Buy apples",
      recordId: undefined,
    });
    expect(created).toHaveBeenCalledWith({
      path: "tasks/Buy apples.md",
      recordId: "rec_minted_123",
      delivery: "local",
    });
    expect(onRefreshFiles).toHaveBeenCalledTimes(1);
    expect(onOpenPath).not.toHaveBeenCalled();
  });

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
    vi.stubGlobal("dohcDesktop", {
      platform: "win32",
      createCollectionRecord,
    });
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

  it("remounts LazyCollectionPage when collection write lineage or versionEpoch advances", async () => {
    vi.stubGlobal("dohcDesktop", { platform: "win32" });
    const view = render(
      <CanvasFileModal
        workspaceId="ws-col-lineage"
        path="tasks/collection.yaml"
        files={[]}
        revision={0}
        versionEpoch={0}
        mountContentEpoch={0}
        report={vi.fn()}
        notice={vi.fn()}
        onOpenPath={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await screen.findByTestId("mock-collection-page");
    expect(mocks.mounts).toBe(1);

    act(() => advanceCollectionWriteLineage("ws-col-lineage"));
    await waitFor(() => expect(mocks.mounts).toBe(2));

    view.rerender(
      <CanvasFileModal
        workspaceId="ws-col-lineage"
        path="tasks/collection.yaml"
        files={[]}
        revision={0}
        versionEpoch={1}
        mountContentEpoch={0}
        report={vi.fn()}
        notice={vi.fn()}
        onOpenPath={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await waitFor(() => expect(mocks.mounts).toBe(3));
  });

  it("opens mounted share Collections read-only with Open to edit banner", async () => {
    vi.stubGlobal("dohcDesktop", { platform: "win32" });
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
    vi.stubGlobal("dohcDesktop", {
      platform: "win32",
      createCollectionRecord,
    });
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

  it("opens root-level collection.yaml in FileInspector rather than LazyCollectionPage", async () => {
    vi.stubGlobal("dohcDesktop", { platform: "win32" });
    render(
      <CanvasFileModal
        workspaceId="ws-root-yaml"
        path="collection.yaml"
        files={[{ path: "collection.yaml", kind: "file" }]}
        revision={0}
        versionEpoch={0}
        mountContentEpoch={0}
        report={vi.fn()}
        notice={vi.fn()}
        onOpenPath={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(await screen.findByTestId("mock-file-inspector")).toBeTruthy();
    expect(screen.queryByTestId("mock-collection-page")).toBeNull();
  });

  it("opens a Data Collection's dataset.json as its List, not as editable JSON", async () => {
    const dataset = vi.fn(async () => ({
      kind: "description" as const,
      dataset: {
        datasetId: "dataset-1",
        tables: [
          { tableId: "table-1", name: "Stock" },
          { tableId: "table-2", name: "Sales" },
        ],
      },
    }));
    vi.stubGlobal("dohcDesktop", { platform: "win32", dataset });
    const onOpenPath = vi.fn();
    render(
      <WorkspaceSessionProvider workspaceId="ws-list">
        <CanvasFileModal
          workspaceId="ws-list"
          path="Stock/dataset.json"
          files={[{ path: "Stock/dataset.json", kind: "file" }]}
          revision={0}
          versionEpoch={0}
          mountContentEpoch={0}
          report={vi.fn()}
          notice={vi.fn()}
          onOpenPath={onOpenPath}
          onPlaceOnCanvas={vi.fn()}
          onClose={vi.fn()}
        />
      </WorkspaceSessionProvider>,
    );
    const list = await screen.findByTestId("mock-list");
    expect(screen.queryByTestId("mock-file-inspector")).toBeNull();
    expect(dataset).toHaveBeenCalledWith({
      workspaceId: "ws-list",
      datasetPath: "Stock/dataset.json",
      action: "describe",
      includeArchived: true,
    });
    expect(list.dataset).toMatchObject({
      path: "Stock/dataset.json",
      dataset: "dataset-1",
      table: "table-1",
      view: "table",
    });
    expect(screen.getByRole("heading", { name: "Stock" })).toBeTruthy();
    // Place a List from the Library, which keeps its view on the widget.
    expect(screen.queryByRole("button", { name: "Add to canvas" })).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Sales" }));
    await waitFor(() => expect(screen.getByTestId("mock-list").dataset.table).toBe("table-2"));
    expect(screen.getByRole("heading", { name: "Sales" })).toBeTruthy();
    // Other files open as usual; Manage list's Open source shows the descriptor here.
    fireEvent.click(screen.getByRole("button", { name: "Open notes" }));
    expect(onOpenPath).toHaveBeenCalledWith("Stock/notes.md");
    fireEvent.click(screen.getByRole("button", { name: "Open source" }));
    expect(screen.getByTestId("mock-file-inspector").dataset.path).toBe("Stock/dataset.json");
    expect(screen.getByRole("heading", { name: "dataset.json" })).toBeTruthy();
    // The List waits out of reach of focus under the source.
    expect(screen.getByTestId("mock-list").closest("[hidden]")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Back to list" }));
    expect(screen.getByTestId("mock-list").closest("[hidden]")).toBeNull();
    // Back to list returns to the List the person was on.
    expect(screen.getByTestId("mock-list").dataset.table).toBe("table-2");
    expect(screen.getByRole("tab", { name: "Sales" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByTestId("mock-file-inspector")).toBeNull();
    expect(onOpenPath).toHaveBeenCalledTimes(1);
    expect(dataset).toHaveBeenCalledTimes(1);
  });

  it("opens a dataset.json no Collection reads as a file", async () => {
    vi.stubGlobal("dohcDesktop", {
      platform: "win32",
      dataset: vi.fn(async () => {
        throw new Error(
          "Error invoking remote method 'desktop:dataset': Error: Collection reference broken: exports/dataset.json. Choose its current dataset.json path.",
        );
      }),
    });
    render(
      <WorkspaceSessionProvider workspaceId="ws-not-list">
        <CanvasFileModal
          workspaceId="ws-not-list"
          path="exports/dataset.json"
          files={[{ path: "exports/dataset.json", kind: "file" }]}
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
    expect((await screen.findByTestId("mock-file-inspector")).dataset.path).toBe(
      "exports/dataset.json",
    );
    expect(screen.queryByText("Back to list")).toBeNull();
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
    vi.stubGlobal("dohcDesktop", { platform: "win32", dataset });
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

  it("keeps a received copy's dataset.json in the file view", async () => {
    vi.stubGlobal("dohcDesktop", { platform: "win32" });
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
    );
    expect(await screen.findByTestId("mock-file-inspector")).toBeTruthy();
    expect(screen.queryByTestId("mock-list")).toBeNull();
  });
});
