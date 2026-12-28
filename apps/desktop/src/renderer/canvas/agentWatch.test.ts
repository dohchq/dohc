// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Source } from "../../canvasLayout";
import { HOLD_MS } from "./agentLights";
import { createAgentWatch, lightOf, showsSave } from "./agentWatch";

const at = { canvasId: "c", roomId: "r" };
const heard = new Map<string, (event: object) => void>();
const readCanvasThreadWork = vi.fn();
const listEngineMoments = vi.fn();
const dataset = vi.fn();
const readRooms = vi.fn();
const api = new Proxy({ readCanvasThreadWork, listEngineMoments, dataset } as never, {
  get: (known, name: string) =>
    name in (known as object)
      ? known[name]
      : (listener: (event: object) => void) => {
          heard.set(name, listener);
          return () => heard.delete(name);
        },
});
let sources: Source[];
let watch: ReturnType<typeof createAgentWatch>;
let stop: () => void;
let hidden = false;
let saves: [key: string, deleted: boolean][];

const lit = (source: Source | null, id = "p") => lightOf(watch.lights, at, { id, source });
const room = () => lit({ kind: "room" });
const thread = () =>
  lightOf(watch.lights, at, { id: "thread:t", source: null, privateThread: true });
const run = (id: string, finished = true, ago = 0) => ({
  id,
  finished,
  endedAtMs: Date.now() - ago,
});
const row = (activeRun: boolean, agentWork = {}) => ({
  chats: [
    {
      channelId: "r",
      kind: "channel" as const,
      unreadCount: 0,
      activeRun,
      agentWork: { forwarded: false, ...(activeRun ? { runId: "1" } : {}), ...agentWork },
    },
  ],
});
const work = (working: boolean, lastRun?: object) => [
  { linkId: "t", working, runIds: working ? ["1"] : [], lastRun },
];
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const show = (visible: boolean) => {
  hidden = !visible;
  document.dispatchEvent(new Event("visibilitychange"));
};
function open() {
  watch = createAgentWatch({ api, workspaceId: "w", sources: () => sources, readRooms });
  stop = watch.start();
  saves = [];
  watch.lights.onSaved((...save) => void saves.push(save));
}
/** Whether a widget on `source` was told of a save. */
const savedIn = (source: Source) => saves.some((save) => showsSave(source, ...save));

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  hidden = false;
  vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
  sources = [];
  readCanvasThreadWork.mockResolvedValue([]);
  open();
});
afterEach(() => {
  stop();
  vi.useRealTimers();
});

it("lights a Room whose run was already going when the home opened, and pulses when it finishes", () => {
  watch.rooms(row(true));
  expect(room().lit).toBe(true);
  watch.rooms(row(false, { lastRun: run("1") }));
  expect(room()).toEqual({ lit: false, succeeded: true });
});

it("ends a Room's failed or stopped run without the pulse", () => {
  watch.rooms(row(true));
  watch.rooms(row(false, { lastRun: run("1", false) }));
  expect(room()).toEqual({ lit: false, succeeded: false });
});

it("replays nothing that ended or was posted before the home opened", () => {
  watch.rooms(row(false, { lastRun: run("1"), lastPost: { id: "m", atMs: Date.now() } }));
  watch.rooms(row(false, { lastRun: run("1"), lastPost: { id: "m", atMs: Date.now() } }));
  expect(room().lit).toBe(false);
});

it("marks a Room run that began and ended between two reads", async () => {
  watch.rooms(row(false));
  watch.rooms(row(false, { lastRun: run("1") }));
  expect(room().lit).toBe(true);
  await wait(HOLD_MS);
  expect(room()).toEqual({ lit: false, succeeded: false });
});

it("lights a Room for an agent's post, and while a linked thread has its message", async () => {
  watch.rooms(row(false));
  watch.rooms(row(false, { lastPost: { id: "m", atMs: Date.now() } }));
  expect(room().lit).toBe(true);
  watch.rooms(row(false, { forwarded: true, lastPost: { id: "m", atMs: Date.now() } }));
  await wait(HOLD_MS * 10);
  expect(room().lit).toBe(true);
  heard.get("onAgentThreadLines")!({ workspaceId: "w", revision: 1, lines: [] });
  expect(readRooms).toHaveBeenCalledOnce();
  watch.rooms(row(false));
  expect(room().lit).toBe(false);
});

it("puts a Room's light out when it can no longer be read, and on again when it can", async () => {
  watch.rooms(row(true));
  watch.roomsFailed();
  expect(room().lit).toBe(true);
  await wait(1_000);
  expect(readRooms).toHaveBeenCalledTimes(1);
  watch.roomsFailed();
  expect(room()).toEqual({ lit: false, succeeded: false });
  watch.rooms(row(true));
  expect(room().lit).toBe(true);
  watch.rooms({ chats: [] });
  expect(room().lit).toBe(false);
});

it("lights a thread at work, from the first read to the pulse", async () => {
  readCanvasThreadWork.mockResolvedValue(work(true));
  await wait(5_000);
  watch.placed();
  await wait(0);
  expect(thread().lit).toBe(true);
  readCanvasThreadWork.mockResolvedValue(work(false, run("1")));
  await wait(5_000);
  expect(thread()).toEqual({ lit: false, succeeded: true });
});

it("marks a thread's run that was shorter than the time between reads", async () => {
  readCanvasThreadWork.mockResolvedValue(work(false));
  watch.placed();
  await wait(0);
  readCanvasThreadWork.mockResolvedValue(work(false, run("1", true, -1_000)));
  await wait(5_000);
  expect(thread().lit).toBe(true);
  await wait(HOLD_MS);
  expect(thread().lit).toBe(false);
});

it("asks about threads only while one is linked and the window shows", async () => {
  await wait(60_000);
  expect(readCanvasThreadWork).toHaveBeenCalledTimes(1);
  readCanvasThreadWork.mockResolvedValue(work(true));
  watch.placed();
  await wait(10_000);
  expect(readCanvasThreadWork).toHaveBeenCalledTimes(4);
  show(false);
  expect(thread()).toEqual({ lit: false, succeeded: false });
  await wait(60_000);
  expect(readCanvasThreadWork).toHaveBeenCalledTimes(4);
  show(true);
  await wait(0);
  expect(thread().lit).toBe(true);
  expect(readRooms).toHaveBeenCalledOnce();
});

it("drops an answer about threads that arrives once the window is hidden", async () => {
  let answer = (_: unknown) => {};
  readCanvasThreadWork.mockReturnValue(new Promise((resolve) => (answer = resolve)));
  watch.placed();
  show(false);
  answer(work(true));
  await wait(0);
  expect(thread().lit).toBe(false);
});

it("puts a thread's light out once T3 Code can't be read twice, and keeps trying", async () => {
  readCanvasThreadWork.mockResolvedValue(work(true));
  watch.placed();
  await wait(0);
  readCanvasThreadWork.mockRejectedValue(new Error("gone"));
  await wait(5_000);
  expect(thread().lit).toBe(true);
  await wait(1_000);
  expect(thread()).toEqual({ lit: false, succeeded: false });
  readCanvasThreadWork.mockResolvedValue(work(true));
  await wait(2_000);
  expect(thread().lit).toBe(true);
});

it("tells every widget an agent's saved file shows in, and does not say it is at work", async () => {
  listEngineMoments.mockResolvedValue({
    moments: [
      {
        id: "1",
        path: "Shop/index.html",
        authors: [{ kind: "agent" }],
        recordedAtMs: Date.now(),
      },
    ],
    nextCursor: null,
  });
  heard.get("onWorkspaceActivity")!({ workspaceId: "w" });
  await wait(250);
  expect(savedIn({ kind: "file", path: "Shop/index.html" })).toBe(true);
  expect(savedIn({ kind: "app", path: "Shop" })).toBe(true);
  expect(savedIn({ kind: "file", path: "Shop/collection.yaml" })).toBe(true);
  expect(savedIn({ kind: "app", path: "Sho" })).toBe(false);
  expect(savedIn({ kind: "room" })).toBe(false);
  expect(lit({ kind: "app", path: "Shop" }).lit).toBe(false);
});

it("tells a widget of a file deleted beside it, and not the one that showed it", () => {
  const save = ["file:Shop/a.md", true] as const;
  expect(showsSave({ kind: "file", path: "Shop/a.md" }, ...save)).toBe(false);
  expect(showsSave({ kind: "app", path: "Shop" }, ...save)).toBe(true);
});

it("never takes a run that finished or a post for a save", () => {
  watch.rooms(row(true));
  watch.rooms(row(false, { lastRun: run("1"), lastPost: { id: "m", atMs: Date.now() } }));
  expect(saves).toEqual([]);
});

it("lights an open note or drawing as the agent's edit appears, until it is saved", async () => {
  heard.get("onAgentEditShown")!({ workspaceId: "other", path: "a.excalidraw" });
  expect(lit({ kind: "file", path: "a.excalidraw" }).lit).toBe(false);
  heard.get("onAgentEditShown")!({ workspaceId: "w", path: "a.excalidraw" });
  expect(lit({ kind: "file", path: "a.excalidraw" }).lit).toBe(true);
  expect(saves).toEqual([]);
  listEngineMoments.mockResolvedValue({
    moments: [
      { id: "1", path: "a.excalidraw", authors: [{ kind: "agent" }], recordedAtMs: Date.now() },
    ],
    nextCursor: null,
  });
  heard.get("onWorkspaceActivity")!({ workspaceId: "w" });
  await wait(250);
  expect(savedIn({ kind: "file", path: "a.excalidraw" })).toBe(true);
  expect(lit({ kind: "file", path: "a.excalidraw" }).lit).toBe(false);
});

it.each(["onCollectionRecordsChanged", "onCollectionRulesChanged", "onCollectionCopyChanged"])(
  "tells the list an agent changed after %s, and no other table",
  async (event) => {
    const table = (tableId: string): Source => ({
      kind: "table",
      path: "l.dataset",
      datasetId: "l",
      tableId,
    });
    sources = [table("t")];
    dataset.mockImplementation(async ({ action }) =>
      action === "describe"
        ? { kind: "description", dataset: { tables: [{ tableId: "t" }] } }
        : {
            kind: "history",
            headRevision: 1,
            entries: [
              { revision: 1, recordedAtMs: Date.now(), changesetBytes: 100, by: { kind: "agent" } },
            ],
            nextBeforeRevision: null,
          },
    );
    heard.get(event)!({ workspaceId: "w", datasetId: "l" });
    await wait(250);
    expect(savedIn(table("t"))).toBe(true);
    expect(savedIn(table("u"))).toBe(false);
    expect(lit(table("t")).lit).toBe(false);
  },
);

it("stops listening and reading when the home closes", async () => {
  readCanvasThreadWork.mockResolvedValue(work(true));
  watch.placed();
  await wait(0);
  stop();
  expect(heard.size).toBe(0);
  const reads = readCanvasThreadWork.mock.calls.length;
  await wait(60_000);
  expect(readCanvasThreadWork).toHaveBeenCalledTimes(reads);
});

it("pulses only for the run it watched, as it ends", async () => {
  watch.rooms(row(true));
  watch.rooms(row(false, { lastRun: run("2") }));
  expect(room()).toEqual({ lit: false, succeeded: false });
  watch.rooms(row(true));
  watch.rooms(row(false, { lastRun: run("1", true, 3_600_000) }));
  expect(room()).toEqual({ lit: false, succeeded: false });
});

it("doesn't light a Room again when the end of the run it showed is saved late", () => {
  watch.rooms(row(true));
  watch.rooms(row(false));
  watch.rooms(row(false, { lastRun: run("1") }));
  expect(room().lit).toBe(false);
});

it("lights nothing on return for work that ended while the window was hidden", async () => {
  watch.rooms(row(true));
  readCanvasThreadWork.mockResolvedValue(work(false));
  watch.placed();
  await wait(0);
  show(false);
  watch.rooms(row(false, { lastRun: run("1"), lastPost: { id: "m", atMs: Date.now() } }));
  await wait(1_000);
  readCanvasThreadWork.mockResolvedValue(work(false, run("2", true, 1_000)));
  show(true);
  await wait(0);
  expect(room()).toEqual({ lit: false, succeeded: false });
  expect(thread().lit).toBe(false);
});

it("tries again when the first read of the Rooms failed before it began", async () => {
  stop();
  watch = createAgentWatch({ api, workspaceId: "w", sources: () => sources, readRooms });
  watch.roomsFailed();
  stop = watch.start();
  await wait(1_000);
  expect(readRooms).toHaveBeenCalledOnce();
});

it("marks a thread's run that ended after its light went out", async () => {
  readCanvasThreadWork.mockResolvedValue(work(true));
  watch.placed();
  await wait(0);
  readCanvasThreadWork.mockResolvedValue(work(false));
  await wait(5_000);
  expect(thread().lit).toBe(false);
  readCanvasThreadWork.mockResolvedValue(work(false, run("1")));
  await wait(5_000);
  expect(thread().lit).toBe(true);
});

it("marks a run that ended while nobody could say how it went", async () => {
  watch.rooms(row(true));
  watch.roomsFailed();
  watch.roomsFailed();
  expect(room().lit).toBe(false);
  watch.rooms(row(false, { lastRun: run("1") }));
  expect(room().lit).toBe(true);
});

it("asks for a fresh answer about threads when the window is back", async () => {
  readCanvasThreadWork.mockResolvedValue(work(true));
  watch.placed();
  await wait(0);
  expect(readCanvasThreadWork).toHaveBeenLastCalledWith({ workspaceId: "w" });
  show(false);
  show(true);
  expect(readCanvasThreadWork).toHaveBeenLastCalledWith({ workspaceId: "w", fresh: true });
});

it("leaves work from before the home opened alone when its report comes late", () => {
  watch.rooms(row(false));
  watch.rooms(
    row(false, { lastRun: run("1", true, 1_000), lastPost: { id: "m", atMs: Date.now() - 1_000 } }),
  );
  expect(room().lit).toBe(false);
});

it.each([
  ["run", () => ({ lastRun: run("1") }), () => ({ lastRun: run("2") })],
  [
    "post",
    () => ({ lastPost: { id: "m1", atMs: Date.now() } }),
    () => ({ lastPost: { id: "m2", atMs: Date.now() } }),
  ],
])("takes an older %s for no new one", async (_, older, newer) => {
  await wait(1_000);
  const old = older();
  await wait(1_000);
  watch.rooms(row(false, newer()));
  watch.rooms(row(false, old));
  expect(room().lit).toBe(false);
});

it("says what agents do on one canvas, until it can no longer read them", async () => {
  readCanvasThreadWork.mockResolvedValue([
    { linkId: "t", canvasId: "c", working: true, runIds: ["1"] },
    { linkId: "u", canvasId: "c", working: false, runIds: [], waiting: true },
    { linkId: "v", canvasId: "other", working: true, runIds: ["2"] },
  ]);
  expect(watch.doing("c", "r")).toEqual({ working: false, waiting: false });
  show(true);
  await wait(0);
  expect(watch.doing("c", "r")).toEqual({ working: true, waiting: true });
  expect(watch.doing("other", "s")).toEqual({ working: true, waiting: false });

  // Nothing is read while the window is hidden, so what was read is no longer known.
  show(false);
  expect(watch.doing("c", "r")).toEqual({ working: false, waiting: false });
  show(true);
  await wait(0);
  expect(watch.doing("c", "r")).toEqual({ working: true, waiting: true });

  readCanvasThreadWork.mockRejectedValue(new Error("no T3 Code"));
  await wait(60_000);
  expect(watch.doing("c", "r")).toEqual({ working: false, waiting: false });
  watch.rooms(row(false, { waiting: true }));
  expect(watch.doing("c", "r")).toEqual({ working: false, waiting: true });
  watch.rooms(row(true));
  expect(watch.doing("c", "r")).toEqual({ working: true, waiting: false });
  watch.rooms(row(false));
  expect(watch.doing("c", "r")).toEqual({ working: false, waiting: false });
});
