import type { MembersResult } from "@dohc/cli/members";
import { workshopIslandOperations } from "./bridgeContract";
import { registerOperations, type OperationBoundary } from "./operationTable";
import type { CreatedWorkspace } from "../workspaces/createWorkspaceFolder";
import { shareViewIsPresent } from "../workspaces/shareViewMarker";

type IslandWorkspace = { shareView?: unknown; remote?: unknown; pausedRemote?: unknown };

type IslandChecks<Operation> = {
  // Why this computer can't run local apps, or undefined when it can.
  appCompilerRefusal(): Promise<string | undefined>;
  readMembers(operation: Operation): Promise<MembersResult>;
  // Staging approves a Collection on Main only, so an island on another version can't be reviewed.
  activeVersion(operation: Operation): Promise<string>;
};

async function ownWorkspace<Operation extends { workspace: IslandWorkspace }>(
  deps: IslandChecks<Operation>,
  operation: Operation,
) {
  const { workspace } = operation;
  if (shareViewIsPresent(workspace.shareView)) return false;
  if (!workspace.remote && !workspace.pausedRemote) return true;
  const members = await deps.readMembers(operation);
  return (
    members.status === "ready" &&
    !members.view.people.some((person) => person.state === "active" && person.role !== "owner")
  );
}

/** Why Workshop Island can't be added or updated in this workspace now, or undefined when it can. */
export async function workshopIslandRefusal<Operation extends { workspace: IslandWorkspace }>(
  deps: IslandChecks<Operation>,
  operation: Operation,
  verb: "add" | "update",
): Promise<string | undefined> {
  if ((await deps.appCompilerRefusal()) !== undefined)
    return "Workshop Island needs local apps, which this computer can't run.";
  if (!(await ownWorkspace(deps, operation)))
    return `Workshop Island can only be ${verb === "add" ? "added to" : "updated in"} your own workspace without other members.`;
  if ((await deps.activeVersion(operation)) !== "main")
    return `Switch to Main to ${verb} Workshop Island.`;
  return undefined;
}

export function registerWorkshopIslandIpc<Event, Operation extends { workspace: IslandWorkspace }>(
  boundary: OperationBoundary<Event, Operation>,
  deps: IslandChecks<Operation> & {
    add(operation: Operation): Promise<void>;
    // Approves the island as dohc ships it, from the window that added it.
    approve(operation: Operation, event: Event): Promise<boolean>;
    play(rootPath: string, event: Event): Promise<CreatedWorkspace>;
    refreshNativeWorkspaceSurfaces(): void;
  },
): void {
  const { inactiveMessage } = workshopIslandOperations.addWorkshopIsland;
  const offered = async () => (await deps.appCompilerRefusal()) === undefined;
  registerOperations(boundary, workshopIslandOperations, {
    workshopIslandOffered: async ({ workspaceId }, { event }) =>
      (await offered()) &&
      (workspaceId === undefined ||
        (await boundary.withActiveWorkspace(event, workspaceId, inactiveMessage, (operation) =>
          ownWorkspace(deps, operation),
        ))),
    playWorkshopIsland: async ({ rootPath }, { event }) => {
      if (!(await offered()))
        throw new Error("Workshop Island needs local apps, which this computer can't run.");
      const workspace = await deps.play(rootPath, event);
      deps.refreshNativeWorkspaceSurfaces();
      return workspace;
    },
    addWorkshopIsland: async (_input, { operation }) => {
      const refusal = await workshopIslandRefusal(deps, operation, "add");
      if (refusal) throw new Error(refusal);
      await deps.add(operation);
    },
    approveWorkshopIsland: (_input, { event, operation }) => deps.approve(operation, event),
  });
}
