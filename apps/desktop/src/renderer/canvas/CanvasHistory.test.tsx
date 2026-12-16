// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type {
  EngineMomentRecord,
  ListHistoryPayload,
  ListHistoryResult,
  TimelineEntry,
} from "../../ipc/bridgeContract";
import { deferred } from "../../testing/deferred";
import { historyCursor, timelineCursor, timelinePage } from "../../testing/historyPageFixture";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { CanvasHistory } from "./CanvasHistory";
import type { CanvasContext } from "./types";

const listHistory = vi.hoisted(() =>
  vi.fn<(input: ListHistoryPayload) => Promise<ListHistoryResult>>(),
);
vi.mock("../bridge", () => ({ bridge: () => ({ listHistory }) }));
afterEach(() => {
  cleanup();
  listHistory.mockReset();
});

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
        <CanvasHistory ctx={ctx} />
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
  await screen.findByText("Layout");
  expect(screen.getByText("Saved · Nova")).toBeTruthy();
  expect(screen.getByText("Deleted · Mia")).toBeTruthy();
  expect(screen.getByText("Renamed · Mia")).toBeTruthy();
  expect(container.querySelector("time")?.dateTime).toBe("2026-12-01T09:18:00.000Z");
  const current = screen.getByRole("button", { name: /flyer.pdf/ });
  expect(container.querySelectorAll("button.cv-change")).toHaveLength(1);
  fireEvent.click(current);
  expect(open).toHaveBeenCalledWith({ kind: "file", path: source });
  fireEvent.click(screen.getByText("Load older"));
  await screen.findByText("earlier.md");
  expect(screen.getByText("Layout")).toBeTruthy();
  expect(screen.getByText("Saved · Link visitor")).toBeTruthy();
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
  expect(screen.queryByText("flyer.pdf")).toBeNull();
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
  await screen.findByText("new.md");
  await act(async () => old.resolve(timelinePage([file(folder + "/stale.md")])));
  expect(screen.queryByText("flyer.pdf")).toBeNull();
  expect(screen.queryByText("stale.md")).toBeNull();
  expect(screen.getByText("new.md")).toBeTruthy();
});
