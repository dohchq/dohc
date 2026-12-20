// @vitest-environment jsdom
import { act, cleanup, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import type { DatasetDescription } from "@dohc/security-contract/dataset";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EmailShareForm } from "../EmailShareForm";
import { webhooksAShareReaches } from "../../ipc/incomingWebhookShareReach";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { useCanvasShareLists } from "./CanvasShareLists";
import type { Source } from "./types";

const bridgeMock = {
  automationShareImpact: vi.fn(),
  createRelayShare: vi.fn(),
  dataset: vi.fn(),
  onWorkspaceActivity: vi.fn(),
};
vi.mock("../bridge", () => ({ bridge: () => bridgeMock }));
const store = vi.hoisted(() => ({
  readLayout: vi.fn(),
  resolveCardsReporting: vi.fn(),
  readRoomWire: vi.fn(),
}));
vi.mock("./canvasStore", async (original) => ({
  markerId: (await original<typeof import("./canvasStore")>()).markerId,
  ...store,
}));

const CANVAS = "11111111-2222-4333-8444-555555555555";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [READ, EDIT, TALLY, ADD] = [id(5), id(6), id(7), id(8)];
const stock: DatasetDescription = {
  datasetId: id(1),
  name: "Stock",
  revision: 3,
  revisionSha256: "a".repeat(64),
  tables: [],
  operations: [
    { operationId: READ, name: "read", label: "Read stock", readOnly: true, access: "helper" },
    { operationId: EDIT, name: "edit", label: "Edit stock", readOnly: false, access: "helper" },
    { operationId: TALLY, name: "tally", label: "Tally", readOnly: true, access: "owner" },
  ],
} as unknown as DatasetDescription;
// A list whose actions are all the owner's own.
const ledger: DatasetDescription = {
  datasetId: id(4),
  name: "Ledger",
  revision: 1,
  revisionSha256: "d".repeat(64),
  tables: [],
  operations: [{ operationId: id(10), name: "sum", label: "Sum", readOnly: true, access: "owner" }],
} as unknown as DatasetDescription;
// A list whose only shareable action changes records.
const orders: DatasetDescription = {
  datasetId: id(3),
  name: "Orders",
  revision: 1,
  revisionSha256: "b".repeat(64),
  tables: [],
  operations: [
    { operationId: ADD, name: "add", label: "Add order", readOnly: false, access: "helper" },
  ],
} as unknown as DatasetDescription;

beforeEach(() => {
  vi.resetAllMocks();
  bridgeMock.automationShareImpact.mockResolvedValue({ stops: [] });
  bridgeMock.onWorkspaceActivity.mockReturnValue(() => undefined);
  store.readRoomWire.mockResolvedValue("room-wire");
  bridgeMock.createRelayShare.mockResolvedValue({
    shareId: "share-1",
    grantId: "grant-1",
    shareCode: "dohc-share:share-1:http://relay.test",
    recipientEmail: "ben@dohc.test",
    invitationEmail: "sent",
  });
});
afterEach(cleanup);

const inSession = ({ children }: { children: ReactNode }) => (
  <WorkspaceSessionProvider workspaceId="ws-1">{children}</WorkspaceSessionProvider>
);

describe("the lists a canvas share offers", () => {
  it("are only this home's Data Collections with a widget on the canvas", async () => {
    const table = (path: string, datasetId: string): Source => ({
      kind: "table",
      path,
      datasetId,
      tableId: id(9),
    });
    store.readLayout.mockResolvedValue({ layout: { cards: [] }, hash: "h" });
    store.resolveCardsReporting.mockResolvedValue({
      missed: false,
      sources: new Map<string, Source>([
        ["a", table("Library/Stock/dataset.json", stock.datasetId)],
        // Another owner's list, received into this home.
        ["b", table("shared-with-me/ana/Prices/dataset.json", id(2))],
        ["c", { kind: "file", path: "Library/Notes/collection.yaml" }],
        ["d", { kind: "app", path: "Library/Shop" }],
        ["e", { kind: "room" }],
        // A second widget of the same list.
        ["f", table("Library/Stock/dataset.json", stock.datasetId)],
      ]),
    });
    bridgeMock.dataset.mockResolvedValue({ kind: "description", dataset: stock });
    const { result } = renderHook(() => useCanvasShareLists("ws-1", CANVAS), {
      wrapper: inSession,
    });
    await waitFor(() => expect(result.current.lists).toEqual([stock]));
    await waitFor(() => expect(result.current.room).toBe("room-wire"));
    expect(result.current.missed).toBe(false);
    expect(bridgeMock.dataset).toHaveBeenCalledTimes(1);
    expect(bridgeMock.dataset).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      datasetPath: "Library/Stock/dataset.json",
      action: "describe",
    });
  });

  it("shows the Retry row when a batch of the canvas's widgets went unread", async () => {
    store.readLayout.mockResolvedValue({ layout: { cards: [] }, hash: "h" });
    store.resolveCardsReporting.mockResolvedValue({ missed: true, sources: new Map() });
    const { result } = renderHook(() => useCanvasShareLists("ws-1", CANVAS), {
      wrapper: inSession,
    });
    await waitFor(() => expect(result.current.missed).toBe(true));
  });
});

describe("the canvas's Room while the sheet is open", () => {
  it("arrives when the canvas's layout changes, and can be read again after a failure", async () => {
    let tell: (event: { workspaceId?: string; paths?: string[] }) => void = () => undefined;
    bridgeMock.onWorkspaceActivity.mockImplementation((listener: typeof tell) => {
      tell = listener;
      return () => undefined;
    });
    store.readRoomWire
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(null)
      .mockResolvedValue("room-wire");
    const { result } = renderHook(() => useCanvasShareLists("ws-1", CANVAS), {
      wrapper: inSession,
    });
    await waitFor(() => expect(result.current.roomFailed).toBe(true));
    act(() => result.current.retryRoom());
    await waitFor(() => expect(result.current.room).toBeNull());
    // Another file changing leaves the Room alone; the canvas's layout reads it again.
    act(() => tell({ workspaceId: "ws-1", paths: ["Library/Notes/a.md"] }));
    expect(store.readRoomWire).toHaveBeenCalledTimes(2);
    act(() => tell({ workspaceId: "ws-1", paths: [`canvas-${CANVAS}/canvas.dohc.json`] }));
    await waitFor(() => expect(result.current.room).toBe("room-wire"));
  });
});

describe("Share canvas", () => {
  const user = () => userEvent.setup();
  type Lists = {
    lists?: DatasetDescription[];
    missed?: boolean;
    room?: string | null;
    roomRead?: { wire: string | null };
    roomFailed?: boolean;
    retryRoom?: () => void;
    retry?: () => void;
    pending?: boolean;
    readRoom?: () => Promise<string | null>;
  };
  const ROOM_READ = { wire: "room-wire" };
  const read = (lists: Lists = {}) => ({
    lists: lists.lists ?? [stock],
    missed: lists.missed ?? false,
    retry: lists.retry ?? (() => undefined),
    pending: lists.pending ?? false,
    room: lists.room === undefined ? "room-wire" : lists.room,
    roomRead: lists.roomRead ?? ROOM_READ,
    roomFailed: lists.roomFailed ?? false,
    retryRoom: lists.retryRoom ?? (() => undefined),
    readRoom: lists.readRoom ?? (async () => (lists.room === undefined ? "room-wire" : lists.room)),
  });
  const form = (lists: Lists = {}) => (
    <EmailShareForm
      workspaceId="ws-1"
      target={{
        kind: "paths",
        paths: [`canvas-${CANVAS}`],
        label: "Print fair",
        canvas: { id: CANVAS },
      }}
      canvasLists={read(lists)}
    />
  );
  const sheet = (lists: Lists = {}) => render(form(lists));
  async function choose(u: ReturnType<typeof user>, level: "view" | "comment" | "edit") {
    await u.click(screen.getByTestId("share-access"));
    await u.click(await screen.findByTestId(`share-access-${level}`));
  }
  const box = (name: string) => screen.queryByRole("checkbox", { name: new RegExp(name) });
  const row = (dataset: DatasetDescription) =>
    screen.getByTestId(`canvas-share-list-${dataset.datasetId}`);
  const sentLists = (call = 0) => bridgeMock.createRelayShare.mock.calls[call]![0].canvas.lists;
  async function share(u: ReturnType<typeof user>, email = "ben@dohc.test") {
    await u.type(screen.getByTestId("share-email"), email);
    await u.click(screen.getByTestId("share-create"));
  }

  it("includes nothing at first, and says what comes along as plain lines", () => {
    sheet();
    expect(row(stock).textContent).toContain("Not shared");
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
    expect(screen.getByTestId("canvas-share-terms").textContent).toContain(
      "The person sees the Room's whole history",
    );
  });

  it("offers write actions only at Edit, and lowering the level drops them", async () => {
    const u = user();
    sheet();
    await u.click(screen.getByRole("button", { name: "Include Stock" }));
    expect((box("Read stock") as HTMLInputElement).checked).toBe(true);
    expect(box("Edit stock")).toBeNull();
    expect(box("Tally")).toBeNull();

    await choose(u, "edit");
    await u.click(box("Edit stock")!);
    expect((box("Edit stock") as HTMLInputElement).checked).toBe(true);
    await choose(u, "comment");
    expect(box("Edit stock")).toBeNull();
    await choose(u, "edit");
    expect((box("Edit stock") as HTMLInputElement).checked).toBe(false);

    await choose(u, "view");
    await share(u);
    expect(sentLists()).toEqual([
      {
        datasetId: stock.datasetId,
        operationIds: [READ],
        revision: 3,
        revisionSha256: "a".repeat(64),
      },
    ]);
  });

  it("sends a write action picked at Edit", async () => {
    const u = user();
    sheet();
    await choose(u, "edit");
    await u.click(screen.getByRole("button", { name: "Include Stock" }));
    await u.click(box("Edit stock")!);
    await share(u);
    expect(bridgeMock.createRelayShare.mock.calls[0]![0].access).toBe("edit");
    expect(sentLists()).toEqual([
      expect.objectContaining({ datasetId: stock.datasetId, operationIds: [READ, EDIT] }),
    ]);
  });

  it("shares at Comment with the lists' reads", async () => {
    const u = user();
    sheet();
    await choose(u, "comment");
    await u.click(screen.getByRole("button", { name: "Include Stock" }));
    expect(box("Edit stock")).toBeNull();
    await share(u);
    expect(bridgeMock.createRelayShare.mock.calls[0]![0].access).toBe("comment");
    expect(sentLists()).toEqual([expect.objectContaining({ operationIds: [READ] })]);
  });

  it("lets the owner pick a write-only list at Edit, and says why it can't come below Edit", async () => {
    const u = user();
    sheet({ lists: [stock, orders] });
    expect(row(orders).textContent).toContain("it can come only at Can edit");
    expect(screen.queryByRole("button", { name: "Include Orders" })).toBeNull();

    await choose(u, "edit");
    await u.click(screen.getByRole("button", { name: "Include Orders" }));
    // Nothing is chosen for them, so the row says Not shared and offers no Leave out.
    expect((box("Add order") as HTMLInputElement).checked).toBe(false);
    expect(row(orders).textContent).toContain("Not shared");
    expect(screen.queryByRole("button", { name: "Leave out Orders" })).toBeNull();
    await u.click(box("Add order")!);
    expect(row(orders).textContent).not.toContain("Not shared");
    expect(screen.getByRole("button", { name: "Leave out Orders" })).toBeTruthy();
    await share(u);
    expect(sentLists()).toEqual([
      expect.objectContaining({ datasetId: orders.datasetId, operationIds: [ADD] }),
    ]);
  });

  it("drops a pick once the list's rules change, and never sends it under rules the owner didn't see", async () => {
    const u = user();
    const view = sheet();
    await u.click(screen.getByRole("button", { name: "Include Stock" }));
    const changed = { ...stock, revision: 4, revisionSha256: "c".repeat(64) };
    view.rerender(form({ lists: [changed] }));
    await waitFor(() => expect(row(changed).textContent).toContain("Not shared"));
    expect(box("Read stock")).toBeNull();
    await share(u);
    expect(sentLists()).toEqual([]);
  });

  it("reads the lists again after a refusal, and starts over for a new address", async () => {
    const u = user();
    const retry = vi.fn();
    bridgeMock.createRelayShare.mockRejectedValueOnce(
      new Error("The Collection's rules changed after you chose this access. Choose it again."),
    );
    sheet({ retry });
    await u.click(screen.getByRole("button", { name: "Include Stock" }));
    await share(u);
    await screen.findByTestId("share-error");
    expect(retry).toHaveBeenCalledTimes(1);
    // The same address keeps the picks, so the owner can share again in place.
    expect((box("Read stock") as HTMLInputElement).checked).toBe(true);
    await u.type(screen.getByTestId("share-email"), "x");
    expect(box("Read stock")).toBeNull();
    expect(row(stock).textContent).toContain("Not shared");
  });

  it("holds Share after a refusal until the lists are read again", async () => {
    const u = user();
    bridgeMock.createRelayShare.mockRejectedValueOnce(
      new Error("The Collection's rules changed after you chose this access. Choose it again."),
    );
    const lists = [stock];
    const view = sheet({ lists });
    await u.click(screen.getByRole("button", { name: "Include Stock" }));
    await share(u);
    await screen.findByTestId("share-error");
    // Reading the lists again failed, so they are still the ones refused.
    view.rerender(form({ lists, missed: true }));
    const shareButton = () => screen.getByTestId("share-create") as HTMLButtonElement;
    expect(shareButton().disabled).toBe(true);
    await u.type(screen.getByTestId("share-email"), "{Enter}");
    expect(bridgeMock.createRelayShare).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("canvas-share-lists-failed")).toBeTruthy();
    view.rerender(form({ lists: [stock] }));
    await waitFor(() => expect(shareButton().disabled).toBe(false));
  });

  it("starts over for a new address after a try at one that isn't an email", async () => {
    const u = user();
    sheet();
    await u.click(screen.getByRole("button", { name: "Include Stock" }));
    await share(u, "ben");
    expect((await screen.findByTestId("share-error")).textContent).toContain(
      "Enter an email address",
    );
    expect((box("Read stock") as HTMLInputElement).checked).toBe(true);
    await u.type(screen.getByTestId("share-email"), "@dohc.test");
    expect(box("Read stock")).toBeNull();
    expect(row(stock).textContent).toContain("Not shared");
  });

  it("starts over for a new address after any try that didn't go through, like a failed Room read", async () => {
    const u = user();
    sheet({ readRoom: () => Promise.reject(new Error("dohc could not read this canvas.")) });
    await u.click(screen.getByRole("button", { name: "Include Stock" }));
    await share(u);
    expect((await screen.findByTestId("share-error")).textContent).toBe(
      "dohc could not read this canvas.",
    );
    expect(bridgeMock.createRelayShare).not.toHaveBeenCalled();
    expect((box("Read stock") as HTMLInputElement).checked).toBe(true);
    await u.type(screen.getByTestId("share-email"), "x");
    expect(box("Read stock")).toBeNull();
    expect(row(stock).textContent).toContain("Not shared");
  });

  it("sends nothing once the sheet closes while the Room is read", async () => {
    const u = user();
    let answer: (room: string) => void = () => undefined;
    const view = sheet({ readRoom: () => new Promise((resolve) => (answer = resolve)) });
    await share(u);
    view.unmount();
    await act(async () => answer("room-wire"));
    expect(bridgeMock.createRelayShare).not.toHaveBeenCalled();
  });

  it("holds Share while the lists are read again", async () => {
    const u = user();
    sheet({ pending: true });
    await u.type(screen.getByTestId("share-email"), "ben@dohc.test{Enter}");
    expect((screen.getByTestId("share-create") as HTMLButtonElement).disabled).toBe(true);
    expect(bridgeMock.createRelayShare).not.toHaveBeenCalled();
  });

  it("says a list with no shareable actions has none", () => {
    sheet({ lists: [ledger] });
    expect(row(ledger).textContent).toContain("It has no actions you can share.");
    expect(screen.queryByRole("button", { name: "Include Ledger" })).toBeNull();
  });

  it("keeps lists picked before the first address is typed", async () => {
    const u = user();
    sheet();
    await u.click(screen.getByRole("button", { name: "Include Stock" }));
    await share(u);
    expect(sentLists()).toEqual([expect.objectContaining({ operationIds: [READ] })]);
  });

  it("says up front when the Room isn't on the server, and waits", async () => {
    const u = user();
    sheet({ room: null });
    expect(screen.getByTestId("canvas-share-no-room").textContent).toBe(
      "This canvas's Room isn't on your server yet. Share turns on when it arrives.",
    );
    await u.type(screen.getByTestId("share-email"), "ben@dohc.test{Enter}");
    expect((screen.getByTestId("share-create") as HTMLButtonElement).disabled).toBe(true);
    expect(bridgeMock.createRelayShare).not.toHaveBeenCalled();
    expect(screen.queryByTestId("share-error")).toBeNull();
  });

  it("clears the no-Room line once the Room arrives", async () => {
    const u = user();
    // The Room was there when the sheet opened, and gone by the time Share asked.
    const view = render(form({ readRoom: async () => null }));
    await share(u);
    expect((await screen.findByTestId("share-error")).textContent).toContain(
      "Room isn't on your server yet",
    );
    view.rerender(form({ room: "room-2" }));
    await waitFor(() => expect(screen.queryByTestId("share-error")).toBeNull());
  });

  it("clears the no-Room line when the same Room answers again", async () => {
    const u = user();
    const view = render(form({ readRoom: async () => null }));
    await share(u);
    await screen.findByTestId("share-error");
    view.rerender(form({ roomRead: { wire: "room-wire" } }));
    await waitFor(() => expect(screen.queryByTestId("share-error")).toBeNull());
  });

  it("offers to read the Room again whenever reading it failed", async () => {
    const u = user();
    const retryRoom = vi.fn();
    sheet({ room: null, roomFailed: true, retryRoom });
    await u.click(
      within(screen.getByTestId("canvas-share-room-failed")).getByRole("button", {
        name: "Try again",
      }),
    );
    expect(retryRoom).toHaveBeenCalledTimes(1);
  });

  it("warns before sharing when the server's incoming webhooks couldn't be checked", async () => {
    const u = user();
    bridgeMock.automationShareImpact.mockResolvedValue({ stops: [], webhooksUnchecked: true });
    sheet();
    await share(u);
    expect((await screen.findByTestId("share-automation-warning")).textContent).toContain(
      "dohc could not check this server's incoming webhooks",
    );
    expect(bridgeMock.createRelayShare).not.toHaveBeenCalled();
    await u.click(screen.getByTestId("share-create"));
    await waitFor(() => expect(bridgeMock.createRelayShare).toHaveBeenCalledTimes(1));
  });

  it("warns before sharing when who can edit couldn't be listed for the automation check", async () => {
    const u = user();
    bridgeMock.automationShareImpact.mockResolvedValue({ stops: [], automationsUnchecked: true });
    sheet();
    await share(u);
    expect((await screen.findByTestId("share-automation-warning")).textContent).toContain(
      "dohc could not check which automations this share stops.",
    );
    expect(bridgeMock.createRelayShare).not.toHaveBeenCalled();
    await u.click(screen.getByTestId("share-create"));
    await waitFor(() => expect(bridgeMock.createRelayShare).toHaveBeenCalledTimes(1));
  });

  it("shares in one click at View and Edit while a list on the canvas has an incoming webhook", async () => {
    const stockFolder = `canvas-${CANVAS}/Stock`;
    const hooks = [
      { webhookId: "wh-1", name: "Stock orders", collectionPath: stockFolder, paused: false },
    ];
    // Main answers with the webhooks the relay would pause.
    bridgeMock.automationShareImpact.mockImplementation(async ({ paths }: { paths: string[] }) => ({
      stops: [],
      pausedWebhooks: webhooksAShareReaches(hooks, paths, [stockFolder]),
    }));
    for (const level of ["view", "edit"] as const) {
      bridgeMock.createRelayShare.mockClear();
      const u = user();
      const view = sheet();
      await choose(u, level);
      await u.click(screen.getByRole("button", { name: "Include Stock" }));
      await share(u);
      await waitFor(() => expect(bridgeMock.createRelayShare).toHaveBeenCalledTimes(1));
      expect(screen.queryByTestId("share-automation-warning")).toBeNull();
      view.unmount();
    }
  });

  it("makes one share named by the canvas title, with its Room", async () => {
    const u = user();
    sheet();
    await u.type(screen.getByTestId("share-email"), "ben@dohc.test");
    expect(screen.getByTestId("share-create").textContent).toBe("Share");
    await u.click(screen.getByTestId("share-create"));
    expect(bridgeMock.createRelayShare).toHaveBeenCalledTimes(1);
    expect(bridgeMock.createRelayShare).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      recipientEmail: "ben@dohc.test",
      access: "view",
      paths: [`canvas-${CANVAS}`],
      canvas: { channelWireId: "room-wire", subjectName: "Print fair", lists: [] },
    });
  });

  it("shows the relay's refusal as it is", async () => {
    const u = user();
    const words = "This canvas is already shared with this person. Change its level instead.";
    bridgeMock.createRelayShare.mockRejectedValue(new Error(words));
    sheet();
    await share(u);
    expect((await screen.findByTestId("share-error")).textContent).toBe(words);
  });
});
