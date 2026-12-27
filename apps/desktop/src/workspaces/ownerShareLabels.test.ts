import { expect, it, vi } from "vitest";
import {
  createOwnerShareLabelRefresh,
  createRoomCanvasNameLookup,
  ownerShareLabels,
  refreshOwnerShareLabels,
} from "./ownerShareLabels";

const canvas = (roomId: string, title: string) => ({
  folder: "canvas-" + roomId,
  layout: { roomId, title },
});

function channelLabels(
  lookup: ReturnType<typeof createRoomCanvasNameLookup>,
  groupName: (wireId: string) => Promise<string | null>,
) {
  const resolve = (recheck: boolean) => (selector: { channelWireId?: unknown }) =>
    ownerShareLabels({
      rootPath: "/home",
      selector,
      groupName,
      roomCanvasName: (wireId) => lookup(wireId, recheck),
    });
  return { labels: resolve(false), recheckChannel: resolve(true) };
}

it("looks up Room titles once per refresh and only writes changed, active shares", async () => {
  const row = (shareId: string, subjectName: string) => ({
    workspaceId: "home",
    shareId,
    subjectName,
    selector: { channelWireId: shareId },
  });
  const granted = [
    row("a", "First"),
    row("b", "Second"),
    row("b", "Duplicate"),
    row("group", "Team"),
    { ...row("revoked", "Old"), revokedAtMs: 1 },
    { ...row("foreign", "Old"), workspaceId: "other" },
  ];
  let title = "Second";
  const scan = vi.fn(async () => ({
    canvases: [canvas("a", "First"), canvas("a", "Other"), canvas("b", title)],
    unreadable: [],
  }));
  const groupName = vi.fn(async () => "Team");
  const readTitle = vi.fn(async () => title);
  const update = vi.fn(async () => undefined);
  const changed = vi.fn();
  const refresh = () => {
    const roomCanvasName = createRoomCanvasNameLookup(scan, readTitle);
    return refreshOwnerShareLabels({
      workspaceId: "home",
      list: async () => ({ granted }),
      ...channelLabels(roomCanvasName, groupName),
      update,
      changed,
    });
  };
  await refresh();
  expect(scan).toHaveBeenCalledTimes(1);
  expect(readTitle).not.toHaveBeenCalled();
  expect(groupName.mock.calls).toEqual([["group"]]);
  expect(update).not.toHaveBeenCalled();
  expect(changed).not.toHaveBeenCalled();

  title = "Renamed";
  await refresh();
  expect(scan).toHaveBeenCalledTimes(2);
  expect(readTitle.mock.calls).toEqual([["canvas-b", "b"]]);
  expect(update.mock.calls).toEqual([["b", { subjectName: "Renamed" }]]);
  expect(changed).toHaveBeenCalledTimes(1);
});

it.each([
  { change: "renamed", before: "Original", after: "New", listed: "Old", expected: "New" },
  { change: "removed", before: "Original", after: null, listed: "Old", expected: "Team" },
  { change: "added", before: null, after: "New", listed: "Old", expected: "New" },
  { change: "already current", before: "Original", after: "New", listed: "New", expected: null },
])(
  "rechecks a Room $change during an earlier update",
  async ({ before, after, listed, expected }) => {
    let title = before;
    const lookup = createRoomCanvasNameLookup(
      async () => ({
        canvases: [canvas("a", "First"), ...(title ? [canvas("b", title)] : [])],
        unreadable: [],
      }),
      async (folder) => (folder === "canvas-a" ? "First" : title),
    );
    const update = vi.fn(async () => {
      title = after;
    });
    await refreshOwnerShareLabels({
      workspaceId: "home",
      list: async () => ({
        granted: [
          { workspaceId: "home", shareId: "a", selector: { channelWireId: "a" } },
          {
            workspaceId: "home",
            shareId: "b",
            selector: { channelWireId: "b" },
            subjectName: listed,
          },
        ],
      }),
      ...channelLabels(lookup, async () => "Team"),
      update,
    });
    expect(update.mock.calls).toEqual([
      ["a", { subjectName: "First" }],
      ...(expected ? [["b", { subjectName: expected }]] : []),
    ]);
  },
);

it("isolates a failed Room recheck without publishing its cached title", async () => {
  const failure = Error("read failed");
  const lookup = createRoomCanvasNameLookup(
    async () => ({ canvases: [canvas("a", "First"), canvas("b", "Second")], unreadable: [] }),
    async (folder) => {
      if (folder === "canvas-a") throw failure;
      return "Second";
    },
  );
  const update = vi.fn(async () => undefined);
  await expect(
    refreshOwnerShareLabels({
      workspaceId: "home",
      list: async () => ({
        granted: ["a", "b"].map((shareId) => ({
          workspaceId: "home",
          shareId,
          selector: { channelWireId: shareId },
        })),
      }),
      ...channelLabels(lookup, async () => null),
      update,
    }),
  ).rejects.toMatchObject({ errors: [failure] });
  expect(update.mock.calls).toEqual([["b", { subjectName: "Second" }]]);
});

it.each([
  { missing: "root", canvases: [], unreadable: ["/home"] },
  { missing: "target", canvases: [canvas("a", "First")], unreadable: ["canvas-b"] },
])(
  "skips an inconclusive Room recheck with an unreadable $missing and retries on the next share",
  async (partial) => {
    const scan = vi
      .fn(async () => ({ canvases: [canvas("b", "Recovered")], unreadable: [] as string[] }))
      .mockResolvedValueOnce({ canvases: [canvas("b", "Room")], unreadable: ["canvas-other"] })
      .mockResolvedValueOnce(partial);
    const readTitle = vi.fn(async () => "Recovered");
    const groupName = vi.fn(async () => "Team");
    const update = vi.fn(async () => undefined);
    await expect(
      refreshOwnerShareLabels({
        workspaceId: "home",
        list: async () => ({
          granted: ["first", "next"].map((shareId) => ({
            workspaceId: "home",
            shareId,
            selector: { channelWireId: "b" },
            subjectName: "Old",
          })),
        }),
        ...channelLabels(createRoomCanvasNameLookup(scan, readTitle), groupName),
        update,
      }),
    ).rejects.toMatchObject({
      errors: [expect.objectContaining({ message: "Could not verify the Room title." })],
    });
    expect(groupName).not.toHaveBeenCalled();
    expect(update.mock.calls).toEqual([["next", { subjectName: "Recovered" }]]);
    expect(scan).toHaveBeenCalledTimes(3);
    expect(readTitle).toHaveBeenCalledTimes(1);
  },
);

it("retries failed and partial scans and isolates lookups for the same Room ID", async () => {
  const scan = vi
    .fn(async () => ({ canvases: [canvas("room", "Home")], unreadable: [] as string[] }))
    .mockRejectedValueOnce(new Error("read failed"))
    .mockResolvedValueOnce({ canvases: [canvas("ok", "Visible")], unreadable: ["unreadable"] });
  const home = createRoomCanvasNameLookup(scan);
  const other = createRoomCanvasNameLookup(async () => ({
    canvases: [canvas("room", "Other")],
    unreadable: [],
  }));
  await ownerShareLabels({
    rootPath: "/home",
    selector: { paths: ["notes"] },
    groupName: async () => null,
    roomCanvasName: home,
  });
  expect(scan).not.toHaveBeenCalled();
  await expect(home("room")).rejects.toThrow("read failed");
  expect(await home("ok")).toBe("Visible");
  expect(await home("room")).toBe("Home");
  expect(await other("room")).toBe("Other");
  expect(await home("room")).toBe("Home");
  expect(scan).toHaveBeenCalledTimes(3);
});

it("refreshes each workspace at most once per ten minutes without overlapping requests", async ({
  onTestFinished,
}) => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const schedule = createOwnerShareLabelRefresh(vi.fn());
  const pending = Promise.withResolvers<void>();
  const refresh = vi.fn(() => pending.promise);
  schedule("one", refresh);
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  schedule("one", refresh);
  expect(refresh).toHaveBeenCalledTimes(1);

  pending.resolve();
  await vi.advanceTimersByTimeAsync(0);
  schedule("one", refresh);
  schedule("two", refresh);
  expect(refresh).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(10 * 60_000 - 1);
  schedule("one", refresh);
  expect(refresh).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(1);
  schedule("one", refresh);
  expect(refresh).toHaveBeenCalledTimes(4);
});

it("never substitutes the owner's workspace for an unknown Group", async () => {
  const input = {
    rootPath: "C:/private-work",
    selector: { channelWireId: "unmapped" },
    groupName: async () => null,
  };
  expect((await ownerShareLabels(input)).subjectName).toBeNull();
  await expect(
    ownerShareLabels({
      ...input,
      groupName: async () => {
        throw Error("offline");
      },
    }),
  ).rejects.toThrow("offline");
});

it("names a canvas and its Room by the canvas's title", async () => {
  const base = {
    rootPath: "C:/Shop",
    groupName: async () => "Print fair 57c81b99-8a8",
    canvasName: async (folder: string) =>
      folder === "canvas-57c81b99-8a8c-49d0-a531-a3add98e1659" ? "Print fair" : null,
    roomCanvasName: async (wireId: string) => (wireId === "room-wire" ? "Print fair" : null),
  };
  expect(
    (
      await ownerShareLabels({
        ...base,
        selector: { paths: ["canvas-57c81b99-8a8c-49d0-a531-a3add98e1659"] },
      })
    ).subjectName,
  ).toBe("Print fair");
  expect(
    (await ownerShareLabels({ ...base, selector: { channelWireId: "room-wire" } })).subjectName,
  ).toBe("Print fair");
  // Any other channel keeps its own name.
  expect(
    (await ownerShareLabels({ ...base, selector: { channelWireId: "other" } })).subjectName,
  ).toBe("Print fair 57c81b99-8a8");
  // A canvas that is gone keeps its folder's name.
  expect(
    (
      await ownerShareLabels({
        ...base,
        selector: { paths: ["canvas-0b7e1e0c-5f0c-4b8e-9d3e-2a1f0c9b8a7d"] },
      })
    ).subjectName,
  ).toBe("canvas-0b7e1e0c-5f0c-4b8e-9d3e-2a1f0c9b8a7d");
});
