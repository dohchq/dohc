import type { MembersResult } from "@dohc/cli/members";
import { expect, it, vi } from "vitest";
import { workshopIslandOperations } from "./bridgeContract";
import { operationBridge } from "./operationTable";
import { registerWorkshopIslandIpc } from "./workshopIslandIpc";

it("offers, adds, and approves only in the sending window's own workspace, adding without other members and only on Main", async () => {
  const workspace: { shareView?: unknown; remote?: unknown; pausedRemote?: unknown } = {};
  const view: Extract<MembersResult, { status: "ready" }>["view"] = {
    workspaceId: "current",
    workspaceName: "Personal",
    viewer: { role: "owner", memberId: "owner" },
    memberLevel: "edit",
    inviteLink: null,
    folderRules: null,
    groupRules: null,
    people: [],
  };
  const handlers = new Map<string, (event: boolean, input: unknown) => Promise<unknown>>();
  const readMembers = vi.fn(async (): Promise<MembersResult> => ({ status: "ready", view }));
  const add = vi.fn(async () => {});
  const approve = vi.fn(async () => true);
  let version = "main";
  const appCompilerRefusal = vi.fn<() => Promise<string | undefined>>(async () => undefined);
  registerWorkshopIslandIpc(
    {
      handle: (channel, handler) => {
        handlers.set(channel, handler);
      },
      assertTrustedSender: () => {},
      withActiveWorkspace: async (_event, workspaceId, inactive, run) => {
        if (workspaceId !== "current") throw new Error(inactive);
        return run({ workspace });
      },
    },
    {
      appCompilerRefusal,
      readMembers,
      activeVersion: async () => version,
      add,
      approve,
      play: async () => {
        throw new Error("Unexpected Play");
      },
      refreshNativeWorkspaceSurfaces: () => {},
    },
  );
  const api = operationBridge(workshopIslandOperations, (channel, payload) =>
    handlers.get(channel)!(true, payload),
  );
  const current = { workspaceId: "current" };
  await expect(api.workshopIslandOffered({})).resolves.toBe(true);
  await expect(api.workshopIslandOffered(current)).resolves.toBe(true);
  expect(readMembers).not.toHaveBeenCalled();
  await expect(api.addWorkshopIsland({ workspaceId: "other" })).rejects.toThrow(
    /changed workspaces/,
  );
  await expect(api.approveWorkshopIsland({ workspaceId: "other" })).rejects.toThrow(
    /changed workspaces/,
  );
  expect(approve).not.toHaveBeenCalled();
  await expect(api.approveWorkshopIsland(current)).resolves.toBe(true);
  expect(approve).toHaveBeenCalledWith({ workspace }, true);

  workspace.pausedRemote = {};
  await expect(api.workshopIslandOffered(current)).resolves.toBe(true);
  view.people.push({
    memberId: "member",
    role: "member",
    state: "active",
    name: null,
    paletteSlot: 0,
    email: null,
    invitedAtMs: null,
    joinedAtMs: null,
    removedAtMs: null,
  });
  await expect(api.workshopIslandOffered(current)).resolves.toBe(false);
  await expect(api.addWorkshopIsland(current)).rejects.toThrow(/without other members/);
  view.people[0]!.state = "removed";

  workspace.shareView = null;
  await expect(api.workshopIslandOffered(current)).resolves.toBe(false);
  await expect(api.addWorkshopIsland(current)).rejects.toThrow(/your own workspace/);
  delete workspace.shareView;
  appCompilerRefusal.mockResolvedValueOnce("Local apps are unavailable");
  await expect(api.workshopIslandOffered(current)).resolves.toBe(false);
  version = "draft";
  await expect(api.addWorkshopIsland(current)).rejects.toThrow(/Switch to Main/);
  expect(add).not.toHaveBeenCalled();
  version = "main";
  await expect(api.addWorkshopIsland(current)).resolves.toBeUndefined();
  expect(add).toHaveBeenCalledOnce();
});
