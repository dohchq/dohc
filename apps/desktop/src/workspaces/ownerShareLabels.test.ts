import { expect, it, vi } from "vitest";
import { ownerShareLabels, refreshOwnerShareLabels } from "./ownerShareLabels";
it("names a workspace, selected file, and Group from the owner's local state", async () => {
  const base = { rootPath: "C:\\work\\Trip", groupName: async () => "Travel group" };
  expect(await ownerShareLabels({ ...base, selector: {} })).toEqual({ subjectName: "Trip" });
  expect(
    (await ownerShareLabels({ ...base, selector: { paths: ["docs/plan.md"] } })).subjectName,
  ).toBe("plan.md");
  expect(
    (
      await ownerShareLabels({
        ...base,
        selector: { paths: ["apps/trip"] },
        appName: async () => "Trip planner",
      })
    ).subjectName,
  ).toBe("Trip planner");
  expect(
    (await ownerShareLabels({ ...base, selector: { channelWireId: "wire", paths: ["folder"] } }))
      .subjectName,
  ).toBe("Travel group");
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
it("does not overwrite saved labels after a lookup fails", async () => {
  const update = vi.fn();
  const input = {
    rootPath: "C:/Trip",
    selector: { channelWireId: "group" },
    groupName: async () => {
      throw Error("offline");
    },
  };
  await expect(
    refreshOwnerShareLabels({
      workspaceId: "w",
      list: async () => ({
        granted: [
          { shareId: "s", workspaceId: "w", selector: input.selector, subjectName: "Travel" },
        ],
      }),
      labels: () => ownerShareLabels(input),
      update,
    }),
  ).rejects.toThrow("Some share labels could not be refreshed.");
  expect(update).not.toHaveBeenCalled();
  await expect(
    ownerShareLabels({
      ...input,
      selector: { paths: ["apps/trip"] },
      appName: async () => {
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

it("says the shares changed only when it renamed one", async () => {
  const refresh = async (subjectName: string) => {
    const changed = vi.fn();
    await refreshOwnerShareLabels({
      workspaceId: "w",
      list: async () => ({
        granted: [{ shareId: "s", workspaceId: "w", selector: { paths: ["a.md"] }, subjectName }],
      }),
      labels: async () => ({ subjectName: "a.md" }),
      update: async () => undefined,
      changed,
    });
    return changed.mock.calls.length;
  };
  expect(await refresh("Old name")).toBe(1);
  expect(await refresh("a.md")).toBe(0);
});
