// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DohcDesktopBridge, ListWorkspaceFilesResult } from "../../ipc/bridgeContract";
import { useWorkspaceListing } from "./useWorkspaceListing";

let previousBridge: DohcDesktopBridge | undefined;
const listWorkspaceFiles = vi.fn<() => Promise<ListWorkspaceFilesResult>>();

beforeEach(() => {
  previousBridge = window.dohcDesktop;
  window.dohcDesktop = { listWorkspaceFiles } as unknown as DohcDesktopBridge;
});

afterEach(() => {
  cleanup();
  window.dohcDesktop = previousBridge;
  vi.resetAllMocks();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("workspace listing revalidation", () => {
  it("does not let a delayed different listing replace a newer equal answer", async () => {
    const { result } = renderHook(() => useWorkspaceListing("workspace-1"));
    const snapshot: ListWorkspaceFilesResult = {
      visibility: { status: "ready", rules: [] },
      files: [{ path: "a.md", kind: "file" }],
      folders: [],
    };
    listWorkspaceFiles.mockResolvedValueOnce(snapshot);
    await act(async () => {
      await result.current.refreshFiles();
    });
    const stale = deferred<ListWorkspaceFilesResult>();
    listWorkspaceFiles.mockReturnValueOnce(stale.promise);
    const pending = result.current.refreshFiles();
    listWorkspaceFiles.mockResolvedValueOnce({
      visibility: { status: "ready", rules: [] },
      files: [{ ...snapshot.files[0] }],
      folders: [],
    });
    await act(async () => {
      await result.current.refreshFiles();
    });
    await act(async () => {
      stale.resolve({
        visibility: { status: "ready", rules: [] },
        files: [{ path: "stale.md", kind: "file" }],
        cached: true,
      });
      await pending;
    });
    expect(result.current.files).toBe(snapshot.files);
    expect(result.current.filesRevalidated).toBe(true);
    // The newer answer matched the shown listing, so the first commit stands.
    expect(result.current.fileListingCommit).toEqual({ request: 1, listingSource: "fresh" });
  });
});

it("cannot deliver A's verdicts into B, including a reused hook", async () => {
  const { result, rerender } = renderHook(({ workspaceId }) => useWorkspaceListing(workspaceId), {
    initialProps: { workspaceId: "A" },
  });
  listWorkspaceFiles.mockResolvedValueOnce({
    files: [],
    visibility: { status: "ready", rules: [{ path: "B.md", visibility: "hidden" }] },
  });
  await act(async () => {
    await result.current.refreshFiles();
  });
  const old = deferred<ListWorkspaceFilesResult>();
  listWorkspaceFiles.mockReturnValueOnce(old.promise);
  const pending = result.current.refreshFiles();
  rerender({ workspaceId: "B" });
  expect(result.current.visibility.status).toBe("unavailable");
  listWorkspaceFiles.mockResolvedValueOnce({
    files: [{ path: "B.md", kind: "file" }],
    visibility: { status: "ready", rules: [] },
  });
  await act(async () => {
    await result.current.refreshFiles();
  });
  await act(async () => {
    old.resolve({
      files: [],
      visibility: { status: "ready", rules: [{ path: "B.md", visibility: "hidden" }] },
    });
    await pending;
  });
  expect(result.current.files[0]?.path).toBe("B.md");
  expect(result.current.visibility.rules).toEqual([]);
});

it("withholds immediately after a policy event and cannot accept pre-event rules", async () => {
  const { result } = renderHook(() => useWorkspaceListing("A"));
  const answer: ListWorkspaceFilesResult = {
    files: [],
    visibility: { status: "ready", rules: [] },
  };
  listWorkspaceFiles.mockResolvedValueOnce(answer);
  await act(async () => {
    await result.current.refreshFiles();
  });
  const old = deferred<ListWorkspaceFilesResult>();
  listWorkspaceFiles.mockReturnValueOnce(old.promise);
  const pending = result.current.refreshFiles();
  act(() => {
    result.current.invalidateVisibility();
  });
  expect(result.current.visibility.status).toBe("unavailable");
  await act(async () => {
    old.resolve(answer);
    await pending;
  });
  expect(result.current.visibility.status).toBe("unavailable");
  listWorkspaceFiles.mockResolvedValueOnce(answer);
  await act(async () => {
    await result.current.refreshFiles();
  });
  expect(result.current.visibility.status).toBe("ready");
});
