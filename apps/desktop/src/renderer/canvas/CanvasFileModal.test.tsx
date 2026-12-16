// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NewRecordOptions } from "../CollectionPage";
import { advanceCollectionWriteLineage } from "../collections/recordFieldWrites";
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
});
