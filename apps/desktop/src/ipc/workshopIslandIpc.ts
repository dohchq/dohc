import type { MembersResult } from "@dohc/cli/members";
import { workshopIslandOperations } from "./bridgeContract";
import { registerOperations, type OperationBoundary } from "./operationTable";
import type { CreatedWorkspace } from "../workspaces/createWorkspaceFolder";
import { shareViewIsPresent } from "../workspaces/shareViewMarker";

export function registerWorkshopIslandIpc<
  Event,
  Operation extends {
    workspace: { shareView?: unknown; remote?: unknown; pausedRemote?: unknown };
  },
>(
  boundary: OperationBoundary<Event, Operation>,
  deps: {
    // Why this computer can't run local apps, or undefined when it can.
    appCompilerRefusal(): Promise<string | undefined>;
    readMembers(operation: Operation): Promise<MembersResult>;
    // Staging approves a Collection on Main only, so an island added to another version can't be reviewed.
    activeVersion(operation: Operation): Promise<string>;
    add(operation: Operation): Promise<void>;
    // Approves the island as dohc ships it, from the window that added it.
    approve(operation: Operation, event: Event): Promise<boolean>;
    play(rootPath: string, event: Event): Promise<CreatedWorkspace>;
    refreshNativeWorkspaceSurfaces(): void;
  },
): void {
  const { inactiveMessage } = workshopIslandOperations.addWorkshopIsland;
  const offered = async () => (await deps.appCompilerRefusal()) === undefined;
  const canAdd = async (operation: Operation) => {
    const { workspace } = operation;
    if (shareViewIsPresent(workspace.shareView)) return false;
    if (!workspace.remote && !workspace.pausedRemote) return true;
    const members = await deps.readMembers(operation);
    return (
      members.status === "ready" &&
      !members.view.people.some((person) => person.state === "active" && person.role !== "owner")
    );
  };
  registerOperations(boundary, workshopIslandOperations, {
    workshopIslandOffered: async ({ workspaceId }, { event }) =>
      (await offered()) &&
      (workspaceId === undefined ||
        (await boundary.withActiveWorkspace(event, workspaceId, inactiveMessage, canAdd))),
    playWorkshopIsland: async ({ rootPath }, { event }) => {
      if (!(await offered()))
        throw new Error("Workshop Island needs local apps, which this computer can't run.");
      const workspace = await deps.play(rootPath, event);
      deps.refreshNativeWorkspaceSurfaces();
      return workspace;
    },
    addWorkshopIsland: async (_input, { operation }) => {
      if (!(await offered()))
        throw new Error("Workshop Island needs local apps, which this computer can't run.");
      if (!(await canAdd(operation)))
        throw new Error(
          "Workshop Island can only be added to your own workspace without other members.",
        );
      if ((await deps.activeVersion(operation)) !== "main")
        throw new Error("Switch to Main to add Workshop Island.");
      await deps.add(operation);
    },
    approveWorkshopIsland: (_input, { event, operation }) => deps.approve(operation, event),
  });
}
