// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { deferred } from "../../testing/deferred";
import { stubDesktopBridge } from "../desktopBridge.fixture";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { useCanvasFiles } from "./useCanvasFiles";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const full = (revision: string) => ({
  kind: "full",
  revision,
  listing: {
    files: [{ kind: "file", path: revision + ".md" }],
    folders: [revision],
    visibility: { status: "ready", rules: [] },
  },
});
const hit = (revision: string) => ({
  kind: "unchanged",
  revision,
  cached: true,
  visibility: { status: "degraded", rules: [] },
});

function setup() {
  const refresh = vi.fn();
  const list = vi.fn();
  stubDesktopBridge({ refreshCanvasFiles: refresh, listWorkspaceFiles: list });
  let query!: ReturnType<typeof useCanvasFiles>;
  function Files({ id, version }: { id: string; version: string }) {
    query = useCanvasFiles(id, version);
    return <p>{query.value?.revision}</p>;
  }
  const visit = (id: string, version: string) => (
    <WorkspaceSessionProvider workspaceId={id}>
      <Files id={id} version={version} />
    </WorkspaceSessionProvider>
  );
  const view = render(visit("home", "main"));
  return {
    refresh,
    list,
    read: () => act(() => query.retry()),
    start: () =>
      act(() => {
        void query.retry();
      }),
    visit: (id: string, version: string) => view.rerender(visit(id, version)),
    value: () => query.value,
    error: () => query.error,
  };
}

it("keeps only the newest accepted pair through overlap, a late full reply and a failed refresh", async () => {
  const h = setup();
  const late = deferred<unknown>();
  const newest = full("new");
  h.refresh
    .mockResolvedValueOnce(full("first"))
    .mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce(newest)
    .mockRejectedValueOnce(Error("failed"))
    .mockResolvedValueOnce(hit("new"));
  expect(h.refresh).not.toHaveBeenCalled();
  await h.read();
  h.start();
  await h.read();
  await act(async () => late.resolve(full("old")));
  await h.read();
  expect(h.error()).toEqual(Error("failed"));
  await h.read();
  expect(h.refresh.mock.calls.map(([input]) => input.previousRevision)).toEqual([
    undefined,
    "first",
    "first",
    "new",
    "new",
  ]);
  const listing = h.value()?.listing;
  expect(listing?.files).toBe(newest.listing.files);
  expect(listing?.folders).toBe(newest.listing.folders);
  expect(listing).toMatchObject({ cached: true, visibility: hit("new").visibility });
  expect(h.list).not.toHaveBeenCalled();
});

it("starts each version and workspace visit without a revision and drops retired reads", async () => {
  const h = setup();
  const late = deferred<unknown>();
  h.refresh
    .mockResolvedValueOnce(full("a"))
    .mockReturnValueOnce(late.promise)
    .mockResolvedValue(full("b"));
  await h.read();
  h.start();
  h.visit("home", "draft");
  expect(h.value()).toBeUndefined();
  await h.read();
  h.visit("other", "draft");
  h.visit("home", "draft");
  await act(async () => late.resolve(hit("wrong")));
  expect(h.value()).toBeUndefined();
  await h.read();
  expect(h.refresh.mock.calls.map(([input]) => input.previousRevision)).toEqual([
    undefined,
    "a",
    undefined,
    undefined,
  ]);
  expect(h.list).not.toHaveBeenCalled();
});

it("requests a complete listing if the reply does not match the captured revision", async () => {
  const h = setup();
  h.refresh.mockResolvedValueOnce(full("a")).mockResolvedValueOnce(hit("b"));
  const listing = full("fallback").listing;
  h.list.mockResolvedValueOnce(listing);
  await h.read();
  await h.read();
  expect(h.list).toHaveBeenCalledWith({ workspaceId: "home", allowCached: true });
  expect(h.value()).toEqual({ listing });
});
