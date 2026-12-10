// @vitest-environment jsdom
import { useEffect, useMemo } from "react";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useWorkspaceListing } from "./useWorkspaceListing";
import { useGoToIndex } from "./useGoToIndex";
import { GoToIndex } from "../workbench/quick-open-rank";
import type { ListWorkspaceFilesResult } from "../../ipc/bridgeContract";

const listWorkspaceFiles = vi.fn();
vi.mock("../bridge", () => ({ bridge: () => ({ listWorkspaceFiles }) }));
afterEach(() => {
  cleanup();
  listWorkspaceFiles.mockReset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const context = { pinned: [], recent: [] };
function deferred() {
  let resolve!: (value: ListWorkspaceFilesResult) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<ListWorkspaceFilesResult>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
const answer = (path: string): ListWorkspaceFilesResult => ({
  visibility: { status: "ready", rules: [] },
  files: [{ path, kind: "file" }],
  folders: [],
});
function Shell(props: { workspaceId: string; refresh: number }) {
  const { files, folders, visibility, refreshFiles } = useWorkspaceListing(props.workspaceId);
  useEffect(() => {
    void refreshFiles().catch(() => undefined);
  }, [refreshFiles, props.refresh]);
  const listing = useMemo(
    () => ({ files, folders, visibility, receivedRoots: [] }),
    [files, folders, visibility],
  );
  const index = useGoToIndex(props.workspaceId, { listing }, context);
  return (
    <>
      <output data-testid="explorer">{files.map((file) => file.path).join(",")}</output>
      <output data-testid="names">
        {index
          .query("")
          .map((row) => row.path)
          .join(",")}
      </output>
      <output data-testid="preparing">{index.preparing ? "preparing" : "ready"}</output>
    </>
  );
}
function Root(props: { workspaceId: string; refresh?: number }) {
  return (
    <Shell key={props.workspaceId} workspaceId={props.workspaceId} refresh={props.refresh ?? 0} />
  );
}
function expectListing(path: string) {
  expect(screen.getByTestId("explorer").textContent).toBe(path);
  expect(screen.getByTestId("names").textContent).toBe(path);
}
it("cannot accept A's delayed listing after the shell remounts for B", async () => {
  const a = deferred(),
    b = deferred();
  listWorkspaceFiles.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
  const view = render(<Root workspaceId="A" />);
  view.rerender(<Root workspaceId="B" />);
  expectListing("");
  await act(async () => {
    b.resolve(answer("B.md"));
  });
  await waitFor(() => expectListing("B.md"));
  await act(async () => {
    a.resolve(answer("A.md"));
  });
  expectListing("B.md");
});

it("withholds a hidden host path from Go to while Explorer retains it", async () => {
  const update = vi.spyOn(GoToIndex.prototype, "update");
  listWorkspaceFiles.mockResolvedValueOnce({
    ...answer("private.md"),
    files: [
      { path: "private.md", kind: "file" },
      { path: "public.md", kind: "file" },
    ],
    visibility: { status: "ready", rules: [{ path: "private.md", visibility: "hidden" }] },
  });
  render(<Root workspaceId="A" />);
  await waitFor(() =>
    expect(screen.getByTestId("explorer").textContent).toBe("private.md,public.md"),
  );
  await waitFor(() => expect(update).toHaveBeenCalled());
  await waitFor(() => expect(screen.getByTestId("names").textContent).toBe("public.md"));
  expect(screen.getByTestId("names").textContent).not.toContain("private.md");
});
