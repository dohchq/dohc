// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import type { DatasetDescription } from "@dohc/security-contract/dataset";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EmailShareForm } from "../EmailShareForm";
import { webhooksAShareReaches } from "../../ipc/incomingWebhookShareReach";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { useCanvasShareLists, type DocumentList } from "./CanvasShareLists";
import type { CanvasFile, CanvasFileStay } from "../../ipc/canvasFileMoveOperations";
import type { Source } from "./types";

const bridgeMock = {
  automationShareImpact: vi.fn(),
  checkCanvasFileMoves: vi.fn(),
  createRelayShare: vi.fn(),
  dataset: vi.fn(),
  listFileComments: vi.fn(),
  listWorkspaceFiles: vi.fn(),
  moveCanvasFile: vi.fn(),
  stopCanvasFileMove: vi.fn(),
  onWorkspaceActivity: vi.fn(),
};
vi.mock("../bridge", () => ({ bridge: () => bridgeMock }));
const store = vi.hoisted(() => ({
  readLayout: vi.fn(),
  resolveCardsReporting: vi.fn(),
  readRoomWire: vi.fn(),
}));
vi.mock("./canvasStore", async (original) => ({
  ...(await original<typeof import("./canvasStore")>()),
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
  bridgeMock.checkCanvasFileMoves.mockImplementation(async ({ files }: { files: unknown[] }) => ({
    stays: files.map(() => null),
    people: files.map(() => []),
  }));
  bridgeMock.stopCanvasFileMove.mockResolvedValue(undefined);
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
  it("are only this home's lists with a widget on the canvas", async () => {
    const table = (path: string, datasetId: string): Source => ({
      kind: "table",
      path,
      datasetId,
      tableId: id(9),
    });
    store.readLayout.mockResolvedValue({ layout: { cards: [] }, hash: "h" });
    store.resolveCardsReporting.mockResolvedValue({
      missed: false,
      unread: new Set<string>(),
      sources: new Map<string, Source>([
        ["a", table("Library/Stock/dataset.json", stock.datasetId)],
        // Another owner's list, received into this home.
        ["b", table("shared-with-me/ana/Prices/dataset.json", id(2))],
        ["c", { kind: "file", path: "Library/Notes/collection.yaml" }],
        // Another owner's list of files, and one whose definition is hidden from sharing.
        ["g", { kind: "file", path: "shared-with-me/ana/Trips/collection.yaml" }],
        ["h", { kind: "file", path: "Library/Diary/collection.yaml" }],
        ["d", { kind: "app", path: "Library/Shop" }],
        ["e", { kind: "room" }],
        // A second widget of the same list.
        ["f", table("Library/Stock/dataset.json", stock.datasetId)],
      ]),
    });
    bridgeMock.dataset.mockResolvedValue({ kind: "description", dataset: stock });
    bridgeMock.listWorkspaceFiles.mockResolvedValue({
      files: [
        "Library/Notes/collection.yaml",
        "Library/Notes/automations.yaml",
        "Library/Notes/photo.png",
        "Library/Notes/Zoo.md",
        "Library/Notes/Ant.md",
        "Library/Notes/Secret.md",
        "Library/Notes/Old/Bee.md",
        "Library/Beside.md",
        "Library/Diary/collection.yaml",
        "shared-with-me/ana/Trips/collection.yaml",
      ].map((path) => ({ path })),
      visibility: {
        status: "ready",
        rules: ["Library/Notes/Secret.md", "Library/Diary/collection.yaml"].map((path) => ({
          path,
          visibility: "hidden",
        })),
      },
    });
    const { result } = renderHook(() => useCanvasShareLists("ws-1", CANVAS), {
      wrapper: inSession,
    });
    await waitFor(() => expect(result.current.lists).toEqual([stock]));
    await waitFor(() => expect(result.current.room).toBe("room-wire"));
    expect(result.current.missed).toBe(false);
    expect(result.current.collections).toEqual([
      { path: "Library/Notes", name: "Notes", records: ["Ant", "Zoo"], automated: true },
    ]);
    expect(bridgeMock.dataset).toHaveBeenCalledTimes(1);
    expect(bridgeMock.dataset).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      datasetPath: "Library/Stock/dataset.json",
      action: "describe",
    });
  });

  it("shows the Retry row when a batch of the canvas's widgets went unread", async () => {
    store.readLayout.mockResolvedValue({ layout: { cards: [] }, hash: "h" });
    store.resolveCardsReporting.mockResolvedValue({
      missed: true,
      unread: new Set(["unknown"]),
      sources: new Map(),
    });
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

describe("What this invitation includes", () => {
  const folder = "canvas-" + CANVAS;
  const tableId = id(9);
  const first = "a".repeat(43);
  const second = "b".repeat(43);
  const table: Source = {
    kind: "table",
    path: "Library/Stock/dataset.json",
    datasetId: stock.datasetId,
    tableId,
  };
  const placed = (reference: string, n: number) => ({ id: id(n), reference });
  const preview = () => screen.getByRole("region", { name: "What this invitation includes" });
  const detail = (name: string) => within(preview()).getByText(name).parentElement!.textContent;
  const described = {
    ...stock,
    tables: [
      { tableId, name: "Items" },
      { tableId: id(11), name: "Costs" },
    ],
    operations: stock.operations.map((op) => ({ ...op, kind: op.name, tableId })),
  };
  const live = (canvas = CANVAS) => {
    function Sheet({ canvas, revision }: { canvas: string; revision?: string }) {
      const lists = useCanvasShareLists("ws-1", canvas);
      return (
        <EmailShareForm
          sharesRevision={revision}
          key={canvas}
          workspaceId="ws-1"
          target={{ kind: "paths", paths: ["canvas-" + canvas], canvas: { id: canvas } }}
          canvasLists={lists}
        />
      );
    }
    const sheet = render(<Sheet canvas={canvas} />, { wrapper: inSession });
    const sharesChanged = (revision: string) =>
      sheet.rerender(<Sheet canvas={canvas} revision={revision} />);
    return { ...sheet, sharesChanged };
  };
  let tell: (event: { workspaceId?: string; paths: string[]; chatChanged?: true }) => void;
  beforeEach(() => {
    bridgeMock.onWorkspaceActivity.mockImplementation((listener: typeof tell) => {
      tell = listener;
      return () => undefined;
    });
    store.readLayout.mockResolvedValue({
      layout: { cards: [placed(first, 1), placed(first, 2), placed(second, 3)] },
    });
    store.resolveCardsReporting.mockResolvedValue({
      sources: new Map([
        [first, table],
        [second, { ...table, tableId: id(11) }],
      ]),
      unread: new Set(),
      missed: false,
    });
    bridgeMock.dataset.mockResolvedValue({ kind: "description", dataset: described });
  });
  it("does not send a dropped pick when a failed list read recovers during Share", async () => {
    const u = userEvent.setup();
    live();
    await u.click(await screen.findByRole("button", { name: "Include Stock" }));
    const check = Promise.withResolvers<{ stops: [] }>();
    bridgeMock.automationShareImpact.mockReturnValueOnce(check.promise);
    await u.type(screen.getByTestId("share-email"), "ben@dohc.test{Enter}");
    await waitFor(() => expect(bridgeMock.automationShareImpact).toHaveBeenCalledOnce());
    bridgeMock.dataset.mockRejectedValueOnce(Error("offline"));
    act(() => tell({ paths: [table.path] }));
    const failed = await screen.findByTestId("canvas-share-lists-failed");
    await u.click(within(failed).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(detail("Stock · Items")).toContain("List left out"));
    await act(async () => check.resolve({ stops: [] }));
    await waitFor(() =>
      expect((screen.getByTestId("share-create") as HTMLButtonElement).disabled).toBe(false),
    );
    expect(bridgeMock.createRelayShare).not.toHaveBeenCalled();
    expect(screen.getByTestId("share-error").textContent).toContain("changed");
  });
  it("shows one missing Room notice with a retry when the Room disappears during Share", async () => {
    const u = userEvent.setup();
    live();
    await screen.findByText("Stock · Items");
    store.readRoomWire.mockResolvedValue(null);
    await u.type(screen.getByTestId("share-email"), "ben@dohc.test{Enter}");
    const missing = await screen.findByTestId("canvas-share-no-room");
    expect(screen.getAllByText(/Room isn't on your server yet/)).toHaveLength(1);
    store.readRoomWire.mockResolvedValue("room-again");
    await u.click(within(missing).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByTestId("canvas-share-no-room")).toBeNull());
    expect(bridgeMock.createRelayShare).not.toHaveBeenCalled();
    await u.click(screen.getByTestId("share-create"));
    await waitFor(() => expect(bridgeMock.createRelayShare).toHaveBeenCalledOnce());
  });
  it.each(["unread", "archived"])(
    "accounts for an %s table when listing additional grants",
    async (state) => {
      const u = userEvent.setup();
      const extra = { ...described.operations[0], operationId: id(20), tableId: id(11) };
      bridgeMock.dataset.mockResolvedValue({
        kind: "description",
        dataset: {
          ...described,
          archived: state === "archived",
          operations: [...described.operations, extra],
        },
      });
      store.resolveCardsReporting.mockResolvedValue({
        sources: new Map([[first, table]]),
        unread: new Set([second]),
        missed: true,
      });
      live();
      await u.click(await screen.findByRole("button", { name: "Include Stock" }));
      expect(detail("Stock · Costs")).toContain(
        state === "archived" ? "Archived" : "Placement unknown",
      );
    },
  );
  it("keeps the preview stable for selected reads on tables without a widget, even with identical labels", async () => {
    const u = userEvent.setup();
    const extra = { ...described.operations[0], operationId: id(20), tableId: id(11) };
    bridgeMock.dataset.mockResolvedValue({
      kind: "description",
      dataset: { ...described, operations: [...described.operations, extra] },
    });
    store.readLayout.mockResolvedValue({ layout: { cards: [placed(first, 1)] } });
    store.resolveCardsReporting.mockResolvedValue({
      sources: new Map([[first, table]]),
      unread: new Set(),
      missed: false,
    });
    live();
    const include = await screen.findByRole("button", { name: "Include Stock" });
    expect(detail("Stock · Costs")).toContain("No widget · left out");
    await u.click(include);
    expect(detail("Stock · Costs")).toContain("No widget · read access");
    await u.click(screen.getByRole("checkbox", { name: /Costs.*Read stock/ }));
    expect(detail("Stock · Costs")).toContain("No widget · left out");
    await u.type(screen.getByTestId("share-email"), "ben@dohc.test{Enter}");
    await waitFor(() => expect(bridgeMock.createRelayShare).toHaveBeenCalledOnce());
    expect(bridgeMock.createRelayShare.mock.calls[0]![0].canvas.lists).toEqual([
      expect.objectContaining({ operationIds: [READ] }),
    ]);
  });
  it.each([
    { kind: "delete", readOnly: false },
    { kind: "action", readOnly: false },
    { kind: "action", readOnly: true },
  ])(
    "describes a granted $kind (readOnly=$readOnly) outside the desktop widget",
    async ({ kind, readOnly }) => {
      const u = userEvent.setup();
      const operation = {
        ...described.operations[1],
        operationId: id(21),
        kind,
        readOnly,
        label: "Extra operation",
      };
      bridgeMock.dataset.mockResolvedValue({
        kind: "description",
        dataset: { ...described, operations: [...described.operations, operation] },
      });
      live();
      await u.click(await screen.findByRole("button", { name: "Include Stock" }));
      await u.click(screen.getByTestId("share-access"));
      await u.click(await screen.findByTestId("share-access-edit"));
      if (!readOnly) await u.click(screen.getByRole("checkbox", { name: /Extra operation/ }));
      expect(detail("Stock · Items")).toContain(
        readOnly
          ? "View only here · other actions outside the widget"
          : "View only here · changes allowed outside the widget",
      );
    },
  );
  it("applies only the first click when an owner double-clicks Include", async () => {
    const u = userEvent.setup();
    live();
    await u.dblClick(await screen.findByRole("button", { name: "Include Stock" }));
    expect(detail("Stock · Items")).toContain("View only");
    await u.click(screen.getByRole("button", { name: "Leave out Stock" }));
    expect(detail("Stock · Items")).toContain("List left out");
  });
  it.each(["layout", "Room"])(
    "reloads a changed %s after a missed activity event and lets the owner try again",
    async (change) => {
      const u = userEvent.setup();
      let hash = "old";
      let wire = "first";
      store.readLayout.mockImplementation(async () => ({
        hash,
        layout: { cards: hash === "old" ? [placed(first, 1)] : [placed(second, 2)] },
      }));
      store.readRoomWire.mockImplementation(async (_workspace, _canvas, expected) => {
        if (expected && expected !== hash)
          throw Error("The canvas changed. Check what’s included before sharing again.");
        return wire;
      });
      live();
      await screen.findByText("Stock · Items");
      if (change === "layout") hash = "new";
      else wire = "second";
      await u.type(screen.getByTestId("share-email"), "ben@dohc.test{Enter}");
      expect((await screen.findByTestId("share-error")).textContent).toContain("canvas changed");
      expect(bridgeMock.createRelayShare).not.toHaveBeenCalled();
      if (change === "layout") await screen.findByText("Stock · Costs");
      await u.click(screen.getByTestId("share-create"));
      await waitFor(() => expect(bridgeMock.createRelayShare).toHaveBeenCalledOnce());
      expect(bridgeMock.createRelayShare.mock.calls[0]![0].canvas.channelWireId).toBe(wire);
    },
  );
  it("matches the submitted actions per placed table, including a write without a read", async () => {
    const u = userEvent.setup();
    live();
    const include = await screen.findByRole("button", { name: "Include Stock" });
    expect(detail("Stock · Items")).toContain("List left out");
    await u.click(include);
    expect(detail("Stock · Items")).toContain("View only");
    expect(detail("Stock · Costs")).toContain("needs read access");
    await u.click(screen.getByTestId("share-access"));
    await u.click(await screen.findByTestId("share-access-edit"));
    expect(preview().textContent).toContain("Edit and view History");
    await u.click(screen.getByRole("checkbox", { name: /Edit stock/ }));
    expect(detail("Stock · Items")).toContain("Can read and change records");
    await u.click(screen.getByRole("checkbox", { name: /Read stock/ }));
    expect(detail("Stock · Items")).toContain("needs read access");
    await u.type(screen.getByTestId("share-email"), "ben@dohc.test{Enter}");
    await waitFor(() => expect(bridgeMock.createRelayShare).toHaveBeenCalledOnce());
    expect(bridgeMock.createRelayShare.mock.calls[0]![0].canvas.lists).toEqual([
      expect.objectContaining({ operationIds: [EDIT] }),
    ]);
  });
  it("checks files, apps and unknown widgets without showing sensitive saved text", async () => {
    const sources = new Map<string, Source>([
      [first, { kind: "file", path: folder + "/Plan.md" }],
      [second, { kind: "file", path: "Library/Private.md" }],
      ["c".repeat(43), { kind: "app", path: folder + "/Tally" }],
      ["d".repeat(43), { kind: "file", path: folder + "/Quotes/Friday.md" }],
      ["e".repeat(43), { kind: "file", path: folder + "/Quotes/collection.yaml" }],
      ["f".repeat(43), { ...table, path: "shared-with-me/Ana/Prices/dataset.json" }],
      ["g".repeat(43), { kind: "file", path: folder + "/Hidden.md" }],
    ]);
    const unread = "h".repeat(43);
    const cards = [
      ...[...sources.keys()].map(placed),
      { ...placed("browser", 10), browser: { url: "https://fair.test/path?private=token#secret" } },
      placed("future", 11),
      placed(unread, 12),
      placed("i".repeat(43), 13),
    ];
    store.readLayout.mockResolvedValue({
      layout: {
        cards: cards.map((c) => ({
          ...c,
          view: { search: "secret", filters: [{ value: "private" }] },
        })),
      },
    });
    store.resolveCardsReporting.mockResolvedValue({
      sources,
      unread: new Set([unread]),
      missed: true,
    });
    bridgeMock.listWorkspaceFiles.mockResolvedValue({
      files: [{ path: folder + "/Quotes/collection.yaml" }],
      visibility: {
        status: "ready",
        rules: [{ path: folder + "/Hidden.md", visibility: "hidden" }],
      },
    });
    live();
    const more = await screen.findByRole("button", { name: "Show 5 more" });
    expect(preview().textContent).toContain("whole history");
    expect(preview().textContent).toContain("saved searches and filters");
    expect(detail("Plan")).toContain("shared if synced");
    expect(within(preview()).queryByText("Private")).toBeNull();
    const outside = screen.getByRole("region", { name: "Files outside this canvas" });
    expect(outside.textContent).toContain("They won’t see Private.");
    await within(outside).findByRole("button", { name: "Move Private here" });
    expect(within(outside).getAllByRole("listitem")).toHaveLength(1);
    expect(detail("Tally")).toContain("Source files may be shared");
    expect(detail("Friday")).toContain("List folder left out");
    expect(detail("Quotes")).toContain("List left out");
    await userEvent.setup().click(more);
    expect(detail("Prices")).toContain("Another owner");
    expect(detail("fair.test")).toContain("Web widget left out");
    expect(preview().textContent).toContain("Left out · needs a newer dohc");
    expect(preview().textContent).toContain("Couldn’t check");
    expect(preview().textContent).toContain("Unavailable here too");
    expect(preview().textContent).not.toMatch(/secret|private|token|Hidden|Library\//);
    expect(bridgeMock.dataset).not.toHaveBeenCalled();
    expect(screen.getByTestId("canvas-share-lists-failed")).toBeTruthy();
  });
  it("shows an included list of files and its records, and starts over when the list leaves the canvas", async () => {
    const u = userEvent.setup();
    store.resolveCardsReporting.mockResolvedValue({
      sources: new Map<string, Source>([
        [first, { kind: "file", path: "Work/Leads/collection.yaml" }],
        [second, { kind: "file", path: "Work/Leads/Ana.md" }],
      ]),
      unread: new Set(),
      missed: false,
    });
    const files = ["Work/Leads/collection.yaml", "Work/Leads/Ana.md"];
    const listing = (...paths: string[]) => ({
      files: paths.map((path) => ({ path })),
      visibility: { status: "ready", rules: [] },
    });
    bridgeMock.listWorkspaceFiles.mockResolvedValue(listing(...files));
    bridgeMock.checkCanvasFileMoves.mockResolvedValue({ stays: ["part-of"], people: [[]] });
    live();
    await screen.findByRole("button", { name: "Include Leads" });
    expect(detail("Leads")).toContain("List left out");
    const outside = () => screen.queryByRole("region", { name: "Files outside this canvas" });
    await waitFor(() => expect(outside()!.textContent).toContain("AnaPart of a list or app"));
    await u.click(screen.getByRole("button", { name: "Include Leads" }));
    expect(outside()).toBeNull();
    expect(detail("Leads")).toContain("List included · read records");
    expect(detail("Ana")).toContain("Comes with Leads");
    await u.click(screen.getByTestId("share-access"));
    await u.click(await screen.findByTestId("share-access-edit"));
    expect(detail("Leads")).toContain("read and change records");

    // A record added meanwhile shows up before anything is sent.
    bridgeMock.listWorkspaceFiles.mockResolvedValue(listing(...files, "Work/Leads/Ben.md"));
    act(() => tell({ paths: ["Work/Leads/collection.yaml"] }));
    const reach = () => screen.getByTestId("canvas-share-collection-reach-Work/Leads").textContent;
    await waitFor(() => expect(reach()).toContain("2 records, and any added later: Ana, Ben"));

    bridgeMock.listWorkspaceFiles.mockResolvedValue(listing("Work/Leads/Ana.md"));
    act(() => tell({ paths: ["Work/Leads/collection.yaml"] }));
    await waitFor(() => expect(screen.queryByRole("button", { name: /Leads/ })).toBeNull());
    await u.type(screen.getByTestId("share-email"), "ben@dohc.test{Enter}");
    await waitFor(() => expect(bridgeMock.createRelayShare).toHaveBeenCalledOnce());
    expect(bridgeMock.createRelayShare.mock.calls[0]![0].canvas).not.toHaveProperty("collections");
  });
  describe("files outside the canvas", () => {
    const section = () => screen.findByRole("region", { name: "Files outside this canvas" });
    const button = (name: string) => screen.findByRole("button", { name });
    const noButtons = () => expect(screen.queryByRole("button", { name: /^Move/ })).toBeNull();
    const ref = (n: number) => String(n).repeat(43);
    // Where each widget's file is now. A move changes it, as the engine's own lookup does.
    let at: string[];
    // Main's answer for a file at a path, and what a click on it does.
    let stays: Record<string, CanvasFileStay | null>;
    // Who already has the canvas.
    let people: string[];
    function place(...paths: string[]) {
      at = paths;
      stays = {};
      people = [];
      store.readLayout.mockResolvedValue({
        layout: { cards: paths.map((_, n) => placed(ref(n), n)) },
      });
      store.resolveCardsReporting.mockImplementation(async () => ({
        sources: new Map<string, Source>(at.map((path, n) => [ref(n), { kind: "file", path }])),
        unread: new Set(),
        missed: false,
      }));
      bridgeMock.listWorkspaceFiles.mockImplementation(async () => ({
        files: at.map((path) => ({ path })),
        visibility: { status: "ready", rules: [] },
      }));
      bridgeMock.checkCanvasFileMoves.mockImplementation(
        async ({ files }: { files: CanvasFile[] }) => ({
          stays: files.map(({ path }) => stays[path] ?? null),
          people: files.map(({ path }) => (stays[path] ? [] : people)),
        }),
      );
      bridgeMock.moveCanvasFile.mockImplementation(async ({ file }: { file: CanvasFile }) => {
        const why = stays[file.path];
        if (why) return { stays: why };
        const to = file.backTo ?? `${folder}/${file.path.split("/").at(-1)}`;
        at = at.map((path, n) => (ref(n) === file.reference ? to : path));
        return { path: to };
      });
    }

    it("moves nothing and shares only the canvas's folder when the owner makes no choice", async () => {
      const u = userEvent.setup();
      place("Trips/Lisbon plan.md");
      live();
      await button("Move Lisbon plan here");
      expect((await section()).textContent).toContain("They won’t see Lisbon plan.");
      await u.type(screen.getByTestId("share-email"), "ben@dohc.test{Enter}");
      await waitFor(() => expect(bridgeMock.createRelayShare).toHaveBeenCalledOnce());
      expect(bridgeMock.moveCanvasFile).not.toHaveBeenCalled();
      expect(bridgeMock.createRelayShare.mock.calls[0]![0]).toMatchObject({
        paths: [folder],
        canvas: { lists: [] },
      });
    });

    it("says who will see each file on a shared canvas, sends those names, and asks again when they changed", async () => {
      const u = userEvent.setup();
      place("Trips/Lisbon plan.md", "Trips/Budget.md");
      people = ["Ana", "Ben"];
      const said = (path: string, bodies: number) => ({
        fileObjectId: path,
        canComment: true,
        comments: [{ messages: Array.from({ length: bodies }, () => ({})) }],
      });
      bridgeMock.listFileComments.mockImplementation(async ({ path }: { path: string }) =>
        // A comment that was never sent has no message.
        said(path, path === "Trips/Budget.md" ? 0 : 2),
      );
      live();
      await button("Move Lisbon plan here");
      const row = async (name: string) =>
        within(await section())
          .getAllByRole("listitem")
          .find((each) => each.textContent!.startsWith(name))!.textContent;
      expect(await row("Lisbon plan")).toContain(
        "Ana and Ben will see it. Its earlier comments stay with you.",
      );
      expect(await row("Budget")).toMatch(/Ana and Ben will see it\.$/);
      expect((await section()).textContent).toContain("They don’t see Budget or Lisbon plan.");

      // Cara got the canvas since.
      bridgeMock.moveCanvasFile.mockResolvedValueOnce({ stays: "people-changed" });
      people = ["Ana", "Ben", "Cara"];
      await u.click(await button("Move Lisbon plan here"));
      expect(bridgeMock.moveCanvasFile.mock.lastCall![0].people).toEqual(["Ana", "Ben"]);
      expect((await within(await section()).findByRole("alert")).textContent).toBe(
        "It didn’t move. Other people have this canvas now.",
      );
      await waitFor(async () => expect(await row("Budget")).toContain("Ana, Ben, and Cara will"));
      await u.click(await button("Move Lisbon plan here"));
      expect(bridgeMock.moveCanvasFile.mock.lastCall![0].people).toEqual(["Ana", "Ben", "Cara"]);
      await button("Move Lisbon plan back");
      await waitFor(async () =>
        expect(await row("Lisbon plan")).toMatch(/Ana, Ben, and Cara see it\.$/),
      );
    });

    it("moves only the named file on one click, and back, and keeps keyboard focus", async () => {
      const u = userEvent.setup();
      place("Trips/Lisbon plan.md", "Trips/Budget.md");
      live();
      await u.dblClick(await button("Move Lisbon plan here"));
      await button("Move Lisbon plan back");
      expect(bridgeMock.moveCanvasFile.mock.calls).toEqual([
        [
          {
            workspaceId: "ws-1",
            canvasId: CANVAS,
            moveId: expect.any(String),
            file: { reference: ref(0), path: "Trips/Lisbon plan.md" },
            people: [],
          },
        ],
      ]);
      // The move sent no invitation, and the other file still stays out.
      expect(bridgeMock.createRelayShare).not.toHaveBeenCalled();
      expect((await section()).textContent).toContain("They won’t see Budget.");
      // Nobody is invited yet, so it says only where the file is.
      expect((await section()).textContent).toContain("In this canvas now");
      expect((await section()).textContent).not.toContain("They can");
      const focused = () => document.activeElement?.getAttribute("aria-label");
      expect(focused()).toBe("Move Lisbon plan back");
      await waitFor(() => expect(detail("Lisbon plan")).toContain("In this folder"));
      await waitFor(() => expect(document.activeElement?.getAttribute("aria-disabled")).toBeNull());
      await u.keyboard("{Enter}");
      await button("Move Lisbon plan here");
      expect(at).toEqual(["Trips/Lisbon plan.md", "Trips/Budget.md"]);
      expect(focused()).toBe("Move Lisbon plan here");
    });

    it("offers nothing until main answers, and says what couldn't be checked", async () => {
      const u = userEvent.setup();
      place("Trips/Lisbon plan.md");
      const slow = Promise.withResolvers<{ stays: CanvasFileStay[]; people: string[][] }>();
      bridgeMock.checkCanvasFileMoves.mockReturnValueOnce(slow.promise);
      live();
      await section();
      noButtons();
      expect((await section()).textContent).not.toContain("Move a file here");
      await act(async () => slow.resolve({ stays: ["unchecked"], people: [[]] }));
      noButtons();
      // Try again asks again at once.
      await u.click(within(screen.getByTestId("canvas-share-files-unchecked")).getByRole("button"));
      await button("Move Lisbon plan here");
      expect(bridgeMock.checkCanvasFileMoves).toHaveBeenCalledTimes(2);
      expect((await section()).textContent).toContain("Move a file here to include it.");
    });

    it("offers no Move back when main can't say who can open the old place", async () => {
      const u = userEvent.setup();
      place("Trips/Lisbon plan.md");
      live();
      const here = await button("Move Lisbon plan here");
      stays[`${folder}/Lisbon plan.md`] = "unchecked";
      await u.click(here);
      await screen.findByTestId("canvas-share-files-unchecked");
      noButtons();
      // Focus stays in this section, which still says where the file is.
      expect(document.activeElement).toBe(await section());
    });

    it("shows main's refusal when something changed since the dialog asked", async () => {
      const u = userEvent.setup();
      place("Trips/Lisbon plan.md");
      live();
      const here = await button("Move Lisbon plan here");
      stays["Trips/Lisbon plan.md"] = "canvas-shared";
      await u.click(here);
      expect((await within(await section()).findByRole("alert")).textContent).toBe(
        "It didn’t move. This canvas is shared by a link.",
      );
      await waitFor(noButtons);
      expect(at).toEqual(["Trips/Lisbon plan.md"]);
    });

    it("asks main again when a link or person changes in the same dialog", async () => {
      place("Trips/Lisbon plan.md");
      const sheet = live();
      await button("Move Lisbon plan here");
      stays["Trips/Lisbon plan.md"] = "canvas-shared";
      sheet.sharesChanged("a link was made");
      await waitFor(noButtons);
      expect((await section()).textContent).toContain("This canvas is shared by a link");
    });

    it("offers nothing on the old answer while main is asked again", async () => {
      const u = userEvent.setup();
      place("Trips/Lisbon plan.md", "Trips/Budget.md");
      const sheet = live();
      await u.click(await button("Move Lisbon plan here"));
      await waitFor(() => expect(document.activeElement?.ariaDisabled).toBeNull());
      const slow = Promise.withResolvers<{ stays: null[]; people: string[][] }>();
      bridgeMock.checkCanvasFileMoves.mockReturnValueOnce(slow.promise);
      sheet.sharesChanged("a link was made");
      await waitFor(() => expect(screen.queryByRole("button", { name: /Budget/ })).toBeNull());
      // The button just pressed keeps its place and focus, and does nothing until main answers.
      const pressed = await button("Move Lisbon plan back");
      expect(document.activeElement).toBe(pressed);
      const moves = bridgeMock.moveCanvasFile.mock.calls.length;
      await u.click(pressed);
      expect(bridgeMock.moveCanvasFile).toHaveBeenCalledTimes(moves);
      await act(async () => slow.resolve({ stays: [null, null], people: [[], []] }));
      await button("Move Budget here");
      expect(document.activeElement).toBe(await button("Move Lisbon plan back"));
    });

    it("says once that it couldn't check", async () => {
      const u = userEvent.setup();
      place("Trips/Lisbon plan.md", "Trips/Budget.md");
      live();
      const here = await button("Move Lisbon plan here");
      stays = { "Trips/Lisbon plan.md": "unchecked", "Trips/Budget.md": "unchecked" };
      await u.click(here);
      await screen.findByTestId("canvas-share-files-unchecked");
      const said = (await section()).textContent!;
      expect(said).toContain("It didn’t move.");
      expect(said.match(/couldn’t check/gi)).toHaveLength(1);
      expect(said).toContain("In Trips");
    });

    it("counts the files left out, against the rest once one moved", async () => {
      const u = userEvent.setup();
      place("Trips/A.md", "Trips/B.md", "Trips/C.md", "Trips/D.md");
      live();
      await button("Move A here");
      expect((await section()).textContent).toContain("They won’t see these 4 files.");
      await u.click(await button("Move A here"));
      await button("Move A back");
      expect((await section()).textContent).toContain("They won’t see 3 of these files.");
    });

    it("forgets where a file came from once it went back", async () => {
      const u = userEvent.setup();
      place("Trips/Lisbon plan.md");
      live();
      await u.click(await button("Move Lisbon plan here"));
      await waitFor(async () =>
        expect((await button("Move Lisbon plan back")).ariaDisabled).toBeNull(),
      );
      await u.click(await button("Move Lisbon plan back"));
      await button("Move Lisbon plan here");
      // It comes into the canvas some other way, which this dialog can't undo.
      at = [`${folder}/Lisbon plan.md`];
      act(() => tell({ paths: [`${folder}/canvas.dohc.json`] }));
      await waitFor(() =>
        expect(screen.queryByRole("region", { name: "Files outside this canvas" })).toBeNull(),
      );
    });

    it("takes its buttons back when asking again fails", async () => {
      place("Trips/Lisbon plan.md");
      const sheet = live();
      await button("Move Lisbon plan here");
      bridgeMock.checkCanvasFileMoves.mockRejectedValueOnce(new Error("offline"));
      sheet.sharesChanged("a link was made");
      await screen.findByTestId("canvas-share-files-unchecked");
      noButtons();
    });

    it("tells two files of one name apart, and says a name is taken without the canvas's id", async () => {
      const u = userEvent.setup();
      place("Trips/Menu.md", "Menu.md");
      live();
      await button("Move Menu (top of this home) here");
      expect((await section()).textContent).toContain(
        "They won’t see Menu (top of this home) or Menu (Trips).",
      );
      stays["Trips/Menu.md"] = "name-taken";
      await u.click(await button("Move Menu (Trips) here"));
      const alert = await within(await section()).findByRole("alert");
      expect(alert.textContent).toBe("It didn’t move. A file there has the same name.");
    });

    it("lists a new file at the old path as its own, beside the one that moved", async () => {
      const u = userEvent.setup();
      place("Trips/Lisbon plan.md");
      live();
      await u.click(await button("Move Lisbon plan here"));
      await button("Move Lisbon plan back");
      at = [...at, "Trips/Lisbon plan.md"];
      store.readLayout.mockResolvedValue({
        layout: { cards: at.map((_, n) => placed(ref(n), n)) },
      });
      act(() => tell({ paths: [`${folder}/canvas.dohc.json`] }));
      await button("Move Lisbon plan (Trips) here");
      expect(within(await section()).getAllByRole("listitem")).toHaveLength(2);
    });

    it("stops a move main is still checking when the dialog closes", async () => {
      const u = userEvent.setup();
      place("Trips/Lisbon plan.md");
      bridgeMock.moveCanvasFile.mockReturnValueOnce(new Promise(() => undefined));
      const sheet = live();
      await u.click(await button("Move Lisbon plan here"));
      const { moveId } = bridgeMock.moveCanvasFile.mock.calls[0]![0];
      sheet.unmount();
      expect(bridgeMock.stopCanvasFileMove.mock.calls).toEqual([[{ workspaceId: "ws-1", moveId }]]);
    });

    it("holds Share while a file moves", async () => {
      const u = userEvent.setup();
      place("Trips/Lisbon plan.md");
      const answer = Promise.withResolvers<{ path: string }>();
      bridgeMock.moveCanvasFile.mockReturnValueOnce(answer.promise);
      live();
      await u.click(await button("Move Lisbon plan here"));
      await u.type(screen.getByTestId("share-email"), "ben@dohc.test{Enter}");
      const share = () => (screen.getByTestId("share-create") as HTMLButtonElement).disabled;
      expect(share()).toBe(true);
      await act(async () => answer.reject(new Error("The disk is full.")));
      expect((await within(await section()).findByRole("alert")).textContent).toContain(
        "The disk is full.",
      );
      expect(bridgeMock.createRelayShare).not.toHaveBeenCalled();
      expect(share()).toBe(false);
    });

    it("says why each file stays, in main's order", async () => {
      place("Home/Diary.md", "Shop/Prices.md", "shared-with-me/ana/Menu.md");
      stays = {
        "Home/Diary.md": "kept-out",
        "Shop/Prices.md": "part-of",
        "shared-with-me/ana/Menu.md": "another-persons",
      };
      live();
      await waitFor(async () =>
        expect(
          within(await section())
            .getAllByRole("listitem")
            .map((row) => row.textContent),
        ).toEqual([
          "DiaryKept out of sharing",
          "PricesPart of a list or app",
          "MenuAnother person’s file",
        ]),
      );
      noButtons();
    });
  });

  it("finishes a single Share after an unchanged refresh during the automation check", async () => {
    const u = userEvent.setup();
    live();
    await u.click(await screen.findByRole("button", { name: "Include Stock" }));
    const check = Promise.withResolvers<{ stops: [] }>();
    bridgeMock.automationShareImpact.mockReturnValueOnce(check.promise);
    await u.type(screen.getByTestId("share-email"), "ben@dohc.test{Enter}");
    await waitFor(() => expect(bridgeMock.automationShareImpact).toHaveBeenCalledOnce());
    const refresh = Promise.withResolvers<{ kind: string; dataset: typeof described }>();
    bridgeMock.dataset.mockReturnValueOnce(refresh.promise);
    act(() => tell({ paths: [table.path] }));
    expect(detail("Stock · Items")).toContain("View only");
    expect(preview().getAttribute("aria-busy")).toBe("true");
    await act(async () => check.resolve({ stops: [] }));
    expect(bridgeMock.createRelayShare).not.toHaveBeenCalled();
    await act(async () => refresh.resolve({ kind: "description", dataset: described }));
    await waitFor(() => expect(bridgeMock.createRelayShare).toHaveBeenCalledOnce());
    expect(bridgeMock.createRelayShare.mock.calls[0]![0].canvas.lists).toEqual([
      expect.objectContaining({ operationIds: [READ] }),
    ]);
  });
  it("accepts Enter during a background refresh but waits for the same rules", async () => {
    const u = userEvent.setup();
    live();
    await u.click(await screen.findByRole("button", { name: "Include Stock" }));
    await u.type(screen.getByTestId("share-email"), "ben@dohc.test");
    const updated = Promise.withResolvers<{ kind: string; dataset: typeof described }>();
    bridgeMock.dataset.mockReturnValueOnce(updated.promise);
    act(() => tell({ paths: [table.path] }));
    await u.keyboard("{Enter}");
    expect(bridgeMock.createRelayShare).not.toHaveBeenCalled();
    await act(async () => updated.resolve({ kind: "description", dataset: described }));
    await waitFor(() => expect(bridgeMock.createRelayShare).toHaveBeenCalledOnce());
  });
  it("keeps valid picks, retires changed rules, and cancels a send interrupted by a layout change", async () => {
    const u = userEvent.setup();
    live();
    await u.click(await screen.findByRole("button", { name: "Include Stock" }));
    act(() => tell({ paths: [], chatChanged: true }));
    act(() => tell({ paths: ["Library/Unrelated.md"] }));
    act(() => tell({ workspaceId: "elsewhere", paths: [folder + "/canvas.dohc.json"] }));
    expect(store.readLayout).toHaveBeenCalledOnce();
    let finish!: (room: string) => void;
    store.readRoomWire.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          finish = resolve;
        }),
    );
    await u.type(screen.getByTestId("share-email"), "ben@dohc.test{Enter}");
    await waitFor(() => expect(finish).toBeDefined());
    store.readLayout.mockResolvedValue({
      hash: "new",
      layout: { cards: [placed(first, 1), placed(second, 3)] },
    });
    act(() => tell({ paths: [folder + "/canvas.dohc.json"] }));
    await waitFor(() => expect(detail("Stock · Items")).toContain("View only"));
    await act(async () => finish("room-wire"));
    expect((await screen.findByTestId("share-error")).textContent).toContain("canvas changed");
    expect(bridgeMock.createRelayShare).not.toHaveBeenCalled();
    bridgeMock.dataset.mockResolvedValue({
      kind: "description",
      dataset: { ...described, revision: 4 },
    });
    act(() => tell({ paths: [table.path] }));
    await waitFor(() => expect(detail("Stock · Items")).toContain("List left out"));
    await u.click(screen.getByTestId("share-create"));
    await waitFor(() => expect(bridgeMock.createRelayShare).toHaveBeenCalledOnce());
    expect(bridgeMock.createRelayShare.mock.calls[0]![0].canvas.lists).toEqual([]);
  });
  it("offers Retry instead of showing a stale inventory after a read fails", async () => {
    live();
    await screen.findByText("Stock · Items");
    store.readLayout.mockRejectedValueOnce(Error("offline"));
    act(() => tell({ paths: [folder + "/canvas.dohc.json"] }));
    const failed = await screen.findByTestId("canvas-share-lists-failed");
    expect(preview().textContent).not.toContain("Stock");
    expect((screen.getByTestId("share-create") as HTMLButtonElement).disabled).toBe(true);
    const retry = Promise.withResolvers<unknown>();
    store.readLayout.mockReturnValueOnce(retry.promise);
    await userEvent.setup().click(within(failed).getByRole("button", { name: "Try again" }));
    expect(preview().textContent).not.toContain("Stock");
    expect(screen.queryByRole("button", { name: "Include Stock" })).toBeNull();
    expect((screen.getByTestId("share-create") as HTMLButtonElement).disabled).toBe(true);
    await act(async () => retry.resolve({ layout: { cards: [placed(first, 1)] } }));
    expect(await screen.findByText("Stock · Items")).toBeTruthy();
  });
  it("drops the old canvas’s slow answer after a switch", async () => {
    let finish!: (layout: unknown) => void;
    store.readLayout.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const { result, rerender } = renderHook(
      (canvas: string) => useCanvasShareLists("ws-1", canvas),
      { wrapper: inSession, initialProps: CANVAS },
    );
    rerender(id(30));
    await waitFor(() => expect(result.current.lists).toHaveLength(1));
    await act(async () => finish({ layout: { cards: [] } }));
    expect(store.resolveCardsReporting).toHaveBeenCalledOnce();
    expect(result.current.inventory?.cards).toHaveLength(3);
  });
});

describe("Share canvas", () => {
  const user = () => userEvent.setup();
  type Lists = {
    lists?: DatasetDescription[];
    collections?: DocumentList[];
    missed?: boolean;
    room?: string | null;
    roomRead?: { wire: string | null };
    roomFailed?: boolean;
    retryRoom?: () => void;
    retry?: () => Promise<void>;
    pending?: boolean;
    readRoom?: () => Promise<string | null>;
  };
  const ROOM_READ = { wire: "room-wire" };
  const NO_FILES: DocumentList[] = [];
  const leads: DocumentList = {
    path: "Work/Leads",
    name: "Leads",
    records: ["Ana", "Ben", "Cho", "Dev", "Eli", "Fay", "Gus"],
  };
  const read = (lists: Lists = {}) => ({
    lists: lists.lists ?? [stock],
    collections: lists.collections ?? NO_FILES,
    files: [],
    inventory: lists.pending
      ? undefined
      : {
          cards: [],
          sources: new Map(),
          unread: new Set<string>(),
          policy: undefined,
          listFolders: new Set<string>(),
        },
    missed: lists.missed ?? false,
    retry: lists.retry ?? (async () => undefined),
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
  const sheet = (lists: Lists = {}) => render(form(lists), { wrapper: inSession });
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

  it("starts with no lists shared and shows Room access for each role", async () => {
    const u = user();
    sheet();
    expect(row(stock).textContent).toContain("Not shared");
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
    const preview = screen.getByRole("region", { name: "What this invitation includes" });
    expect(preview.textContent).toContain("Room · Read. The whole history");
    expect(preview.textContent).toContain("quotes from work you leave out");
    expect(preview.textContent).toContain("It opens from its widget");
    // What the owner can do comes before what it all means, and each fact is said once.
    const follows = (a: Element, b: Element) =>
      !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(follows(screen.getByTestId("share-create"), row(stock))).toBe(true);
    expect(follows(row(stock), preview)).toBe(true);
    expect(preview.textContent!.match(/Older servers/g)).toHaveLength(1);
    expect(preview.textContent).toContain("Only you arrange it");
    await choose(u, "comment");
    expect(preview.textContent).toContain("Room · Read and post.");
    await choose(u, "edit");
    expect(preview.textContent).toContain("Room · Read and post.");
    expect(preview.textContent).toContain("They can move and resize the widgets open to them");
  });

  it("does not change another list's actions when Leave out moves a label under a second click", async () => {
    const u = user();
    sheet({ lists: [stock, { ...stock, name: "Prices", datasetId: id(20) }] });
    await choose(u, "edit");
    await u.click(screen.getByRole("button", { name: "Include Stock" }));
    await u.click(screen.getByRole("button", { name: "Include Prices" }));
    await u.click(screen.getByRole("button", { name: "Leave out Prices" }));
    const change = screen.getByRole("checkbox", { name: /Edit stock/ }) as HTMLInputElement;
    fireEvent.click(change.closest("label")!, { detail: 2 });
    expect(change.checked).toBe(false);
    fireEvent.click(change, { detail: 2 });
    expect(change.checked).toBe(false);
    await u.click(change.closest("label")!);
    expect(change.checked).toBe(true);
    await u.click(change);
    expect(change.checked).toBe(false);
    await u.keyboard(" ");
    expect(change.checked).toBe(true);
    await share(u);
    expect(sentLists()).toEqual([
      expect.objectContaining({ datasetId: stock.datasetId, operationIds: [READ, EDIT] }),
    ]);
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

  it("shows the number over the relay limit and lets the owner reduce it before sending", async () => {
    const u = user();
    const lists = Array.from({ length: 65 }, (_, n) => ({
      ...stock,
      name: "Stock " + n,
      datasetId: id(n + 100),
    }));
    sheet({ lists });
    await u.type(screen.getByTestId("share-email"), "ben@dohc.test");
    act(() => {
      for (const list of lists) row(list).querySelector("button")!.click();
    });
    expect(screen.getByRole("alert").textContent).toContain("65 lists. Include up to 64");
    await u.keyboard("{Enter}");
    expect(bridgeMock.createRelayShare).not.toHaveBeenCalled();
    await u.click(within(row(lists[0]!)).getByRole("button"));
    await u.click(screen.getByTestId("share-create"));
    await waitFor(() => expect(bridgeMock.createRelayShare).toHaveBeenCalledOnce());
    expect(sentLists()).toHaveLength(64);
  });
  it("counts lists of files toward the same limit", async () => {
    const u = user();
    const collections = Array.from({ length: 64 }, (_, n) => ({
      path: `Lists/L${n}`,
      name: `L${n}`,
      records: [],
    }));
    sheet({ collections });
    await u.type(screen.getByTestId("share-email"), "ben@dohc.test");
    act(() => {
      row(stock).querySelector("button")!.click();
      for (const { path } of collections)
        screen.getByTestId(`canvas-share-collection-${path}`).querySelector("button")!.click();
    });
    expect(screen.getByRole("alert").textContent).toContain("65 lists. Include up to 64");
    expect((screen.getByTestId("share-create") as HTMLButtonElement).disabled).toBe(true);
  });

  it("says which files a list of files brings at each level, and sends only its folder", async () => {
    const u = user();
    sheet({ collections: [leads] });
    const list = screen.getByTestId("canvas-share-collection-Work/Leads");
    expect(list.textContent).toContain("Not shared");
    await u.dblClick(screen.getByRole("button", { name: "Include Leads" }));
    expect(list.textContent).not.toContain("Not shared");
    expect(list.textContent).toContain(
      "7 records, and any added later: Ana, Ben, Cho, Dev, Eli Show 2 more",
    );
    await u.click(within(list).getByRole("button", { name: "Show 2 more" }));
    expect(list.textContent).toContain("Eli, Fay, Gus");
    expect(list.textContent).toContain("They can read the records and their comments.");
    expect(list.textContent).toContain(
      "Only you change its fields and views. Automations, images and other files in Leads stay private.",
    );
    await choose(u, "comment");
    expect(list.textContent).toContain("read the records and comment on them");
    await choose(u, "edit");
    expect(list.textContent).toContain("add, change and delete records, and see earlier versions");
    await share(u);
    expect(bridgeMock.automationShareImpact).toHaveBeenCalledWith(
      expect.objectContaining({ collections: ["Work/Leads"] }),
    );
    expect(bridgeMock.createRelayShare.mock.calls[0]![0].canvas).toEqual({
      channelWireId: "room-wire",
      subjectName: "Print fair",
      lists: [],
      collections: ["Work/Leads"],
    });
  });

  it("says at Edit that a changed record can run the list's automations", async () => {
    const u = user();
    sheet({ collections: [{ ...leads, automated: true }] });
    await u.click(screen.getByRole("button", { name: "Include Leads" }));
    const list = screen.getByTestId("canvas-share-collection-Work/Leads");
    expect(list.textContent).not.toContain("can run its automations");
    await choose(u, "edit");
    expect(list.textContent).toContain("Records they change can run its automations.");
  });

  it("leaves a list of files out again, and starts over for a new address", async () => {
    const u = user();
    sheet({ collections: [leads] });
    await u.click(screen.getByRole("button", { name: "Include Leads" }));
    await u.click(screen.getByRole("button", { name: "Leave out Leads" }));
    await u.click(screen.getByRole("button", { name: "Include Leads" }));
    bridgeMock.createRelayShare.mockRejectedValueOnce(new Error("No list is at Work/Leads."));
    await share(u);
    await screen.findByTestId("share-error");
    expect(screen.getByRole("button", { name: "Leave out Leads" })).toBeTruthy();
    await u.type(screen.getByTestId("share-email"), "x");
    expect(screen.getByRole("button", { name: "Include Leads" })).toBeTruthy();
  });

  it("holds Share until the first inventory arrives", async () => {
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
    expect(screen.getByTestId("canvas-share-no-room").textContent).toContain(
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
    const view = sheet({ readRoom: async () => null });
    await share(u);
    expect((await screen.findByTestId("share-error")).textContent).toContain(
      "Room isn't on your server yet",
    );
    view.rerender(form({ room: "room-2" }));
    await waitFor(() => expect(screen.queryByTestId("share-error")).toBeNull());
  });

  it("clears the no-Room line when the same Room answers again", async () => {
    const u = user();
    const view = sheet({ readRoom: async () => null });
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
