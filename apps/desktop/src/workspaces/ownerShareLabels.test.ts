import { expect, it, vi } from "vitest";
import { createOwnerShareLabelRefresh, ownerShareLabels } from "./ownerShareLabels";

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
