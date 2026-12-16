// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NewRecordOptions } from "../CollectionPage";
import { advanceCollectionWriteLineage } from "../collections/recordFieldWrites";
import { CanvasFileModal } from "./CanvasFileModal";

const mocks = vi.hoisted(() => ({
  mounts: 0,
  onNewRecord: null as
    | null
    | ((
        collectionPath: string,
        created?: (record: { path: string; recordId: string }) => void,
        options?: NewRecordOptions,
      ) => void),
}));

vi.mock("../shell/lazyViews", async () => {
  const { useEffect } = await import("react");
  return {
    LazyCollectionPage: (props: {
      collectionPath: string;
      onNewRecord: (
        collectionPath: string,
        created?: (record: { path: string; recordId: string }) => void,
        options?: NewRecordOptions,
      ) => void;
    }) => {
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
});
