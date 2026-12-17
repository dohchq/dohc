// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type {
  EngineMomentRecord,
  ListHistoryPayload,
  ListHistoryResult,
  TimelineEntry,
  WorkspaceActivityEvent,
} from "../../ipc/bridgeContract";
import { deferred } from "../../testing/deferred";
import { historyCursor, timelineCursor, timelinePage } from "../../testing/historyPageFixture";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { CanvasHistory } from "./CanvasHistory";
import type { CanvasContext } from "./types";

const listHistory = vi.hoisted(() =>
  vi.fn<(input: ListHistoryPayload) => Promise<ListHistoryResult>>(),
);
const listeners = vi.hoisted(() => ({
  activity: new Set<(event: WorkspaceActivityEvent) => void>(),
  names: new Set<(event: { workspaceId: string }) => void>(),
}));
vi.mock("../bridge", () => ({
  bridge: () => ({
    listHistory,
    platform: "linux",
    onWorkspaceActivity: (listener: (event: WorkspaceActivityEvent) => void) => {
      listeners.activity.add(listener);
      return () => listeners.activity.delete(listener);
    },
    onHistoryNamesChanged: (listener: (event: { workspaceId: string }) => void) => {
      listeners.names.add(listener);
      return () => listeners.names.delete(listener);
    },
  }),
}));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  listHistory.mockReset();
});
const activity = (event: WorkspaceActivityEvent) =>
  act(() => listeners.activity.forEach((listener) => listener(event)));
// Lets the activity coalescer's trailing edge fire, then the read settle.
const settle = () => act(() => vi.advanceTimersByTimeAsync(2_000));

const folder = "canvas-b537f412-cb5f-483c-a3be-01fc7308c54e";
const source = folder + "/fair/flyer.pdf";
function setup() {
  const open = vi.fn();
  function panel(path: string) {
    const ctx: CanvasContext = {
      workspaceId: "workspace",
      title: "Print fair",
      folder: path,
      channel: {} as CanvasContext["channel"],
      files: [
        source,
        folder + "/canvas.dohc.json",
        folder + "/removed.doc",
        folder + "/private.txt",
      ].map((path) => ({ kind: "file", path })),
      folders: [],
      settings: null,
      revision: 0,
      open,
      refresh: vi.fn(),
      report: vi.fn(),
      notice: vi.fn(),
      openSettings: vi.fn(),
    };
    return (
      <WorkspaceSessionProvider workspaceId={ctx.workspaceId}>
        <CanvasHistory ctx={ctx} close={vi.fn()} openHomeHistory={vi.fn()} />
      </WorkspaceSessionProvider>
    );
  }
  const view = render(panel(folder));
  return { ...view, open, switchCanvas: () => view.rerender(panel("canvas-two")) };
}
function file(path: string, overrides: Partial<EngineMomentRecord> = {}): TimelineEntry {
  return {
    kind: "file",
    moment: {
      id: "generated-" + path,
      path,
      origin: "api",
      operation: "write",
      versionId: "main",
      momentOrder: 1,
      recordedAtMs: Date.parse("2026-12-01T09:18:00Z"),
      personAuthorName: "Mia",
      summary: "Saved " + path,
      correlationId: "internal-key",
      ...overrides,
    },
  };
}

it("shows this folder's actual changes, opens only listed current files and pages with the original scope", async () => {
  const cursor = timelineCursor({ ...historyCursor(3), pathPrefix: folder });
  listHistory
    .mockResolvedValueOnce(
      timelinePage(
        [
          file(folder + "/canvas.dohc.json"),
          file(folder + "-other/offsite.txt"),
          file(source, { personAuthorName: undefined, agentAuthorName: "Nova" }),
          file(folder + "/removed.doc", { operation: "delete" }),
          file(folder + "/private.txt", { protected: true }),
          file(folder + "/old.txt", { operation: "rename" }),
        ],
        { nextCursor: cursor },
      ),
    )
    .mockResolvedValueOnce(
      timelinePage([
        file(folder + "/earlier.md", {
          publicAuthor: { kind: "public", principalId: "public_confidential", grantId: "secret" },
        }),
      ]),
    );
  const { container, open } = setup();
  await screen.findByText("Layout saved");
  expect(screen.getByText("Print fair")).toBeTruthy();
  expect(screen.getByText("Nova")).toBeTruthy();
  expect(screen.getByText("removed.doc deleted")).toBeTruthy();
  expect(screen.getByText("old.txt renamed")).toBeTruthy();
  expect(container.querySelector("time")?.dateTime).toBe("2026-12-01T09:18:00.000Z");
  const current = screen.getByRole("button", { name: /flyer\.pdf saved.*Open current file/ });
  expect(container.querySelectorAll("button.cv-change")).toHaveLength(1);
  fireEvent.click(current);
  expect(open).toHaveBeenCalledWith({ kind: "file", path: source });
  fireEvent.click(screen.getByText("Load older"));
  await screen.findByText("earlier.md saved");
  expect(screen.queryByText(/Library/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "What’s included?" }));
  expect(screen.getByText(/Library/)).toBeTruthy();
  expect(screen.queryByRole("region", { name: "Canvas changes" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Back to changes" }));
  expect(screen.getByText("Layout saved")).toBeTruthy();
  expect(screen.getByText("Link visitor")).toBeTruthy();
  expect(container.innerHTML).not.toMatch(
    /generated-|confidential|internal-key|offsite|canvas\.dohc|private\.txt|canvas-b537/,
  );
  expect(screen.queryByText("Load older")).toBeNull();
  expect(listHistory.mock.calls.map(([payload]) => payload)).toEqual([
    { workspaceId: "workspace", pathPrefix: folder, limit: 50 },
    { workspaceId: "workspace", pathPrefix: folder, limit: 50, cursor },
  ]);
});

it("retracts older results on a policy refusal and distinguishes retry, settling and empty history", async () => {
  listHistory
    .mockResolvedValueOnce(timelinePage([file(source)], { nextCursor: timelineCursor() }))
    .mockResolvedValueOnce({
      status: "policy-unreadable",
      unreadable: [".dohc"],
      policyErrors: ["internal-key"],
    })
    .mockRejectedValueOnce(new Error("internal-key"))
    .mockResolvedValueOnce({ status: "updating" })
    .mockResolvedValueOnce(timelinePage([]));
  const { container } = setup();
  fireEvent.click(await screen.findByText("Load older"));
  await screen.findByText(/access rules/);
  expect(screen.queryByText(/flyer\.pdf/)).toBeNull();
  fireEvent.click(screen.getByText("Try again"));
  await screen.findByText(/Couldn’t load/);
  expect(container.innerHTML).not.toContain("internal-key");
  expect(screen.queryByText("No saved changes yet.")).toBeNull();
  fireEvent.click(screen.getByText("Try again"));
  await screen.findByText("No saved changes yet.");
  expect(listHistory.mock.lastCall?.[0].cursor).toBeUndefined();
});

it("drops a late page when switching canvases in the same workspace", async () => {
  const old = deferred<ListHistoryResult>();
  listHistory
    .mockResolvedValueOnce(timelinePage([file(source)], { nextCursor: timelineCursor() }))
    .mockReturnValueOnce(old.promise)
    .mockResolvedValueOnce(timelinePage([file("canvas-two/new.md")]));
  const { switchCanvas } = setup();
  fireEvent.click(await screen.findByText("Load older"));
  switchCanvas();
  await screen.findByText("new.md saved");
  await act(async () => old.resolve(timelinePage([file(folder + "/stale.md")])));
  expect(screen.queryByText(/flyer\.pdf/)).toBeNull();
  expect(screen.queryByText(/stale\.md/)).toBeNull();
  expect(screen.getByText("new.md saved")).toBeTruthy();
});

it("reads again when this canvas's files change while History is open", async () => {
  listHistory
    .mockResolvedValueOnce(timelinePage([file(source)]))
    .mockResolvedValueOnce(timelinePage([file(folder + "/notes.md"), file(source)]))
    .mockResolvedValueOnce(timelinePage([file(folder + "/notes.md"), file(source)]));
  setup();
  await screen.findByText("flyer.pdf saved");
  vi.useFakeTimers();
  // Another workspace, another canvas's folder, and a chat-only ping leave the panel alone.
  await activity({ workspaceId: "other", paths: [folder + "/notes.md"] });
  await activity({ workspaceId: "workspace", paths: [folder + "-other/notes.md"] });
  await activity({ workspaceId: "workspace", paths: [], chatChanged: true });
  await act(() => listeners.names.forEach((listener) => listener({ workspaceId: "other" })));
  await settle();
  expect(listHistory).toHaveBeenCalledTimes(1);
  // A save in this canvas's folder, from an agent or an editor outside dohc.
  await activity({ workspaceId: "workspace", paths: [folder + "/notes.md"] });
  await activity({ workspaceId: "workspace", paths: [folder + "/notes.md"] });
  await settle();
  expect(screen.getByText("notes.md saved")).toBeTruthy();
  expect(listHistory).toHaveBeenCalledTimes(2);
  // Names History learns later show without a Refresh.
  await act(() => listeners.names.forEach((listener) => listener({ workspaceId: "workspace" })));
  await settle();
  expect(listHistory).toHaveBeenCalledTimes(3);
});

it("returns to the newest page when the workspace changes broadly, as a version switch does", async () => {
  const cursor = timelineCursor({ ...historyCursor(3), pathPrefix: folder });
  listHistory
    .mockResolvedValueOnce(timelinePage([file(source)], { nextCursor: cursor }))
    .mockResolvedValueOnce(timelinePage([file(folder + "/earlier.md")]))
    .mockResolvedValueOnce(timelinePage([file(folder + "/draft.md")], { versionId: "draft" }));
  setup();
  fireEvent.click(await screen.findByText("Load older"));
  await screen.findByText("earlier.md saved");
  vi.useFakeTimers();
  // A version switch announces no paths: every row may now belong to the version left behind.
  await activity({ workspaceId: "workspace" });
  await settle();
  expect(screen.getByText("draft.md saved")).toBeTruthy();
  expect(screen.queryByText(/flyer\.pdf|earlier\.md/)).toBeNull();
  expect(listHistory.mock.lastCall?.[0]).toEqual({
    workspaceId: "workspace",
    pathPrefix: folder,
    limit: 50,
  });
});

it("drops the newest page's rows when a broad change's read fails", async () => {
  listHistory
    .mockResolvedValueOnce(timelinePage([file(source)]))
    .mockRejectedValueOnce(new Error("internal-key"));
  setup();
  await screen.findByText("flyer.pdf saved");
  vi.useFakeTimers();
  await activity({ workspaceId: "workspace" });
  await settle();
  expect(screen.getByText(/Couldn’t load/)).toBeTruthy();
  expect(screen.queryByText(/flyer\.pdf/)).toBeNull();
});
