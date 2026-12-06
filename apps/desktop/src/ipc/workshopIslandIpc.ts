import { workshopIslandOperations } from "./bridgeContract";
import { registerOperations, type OperationBoundary } from "./operationTable";
import type { CreatedWorkspace } from "../workspaces/createWorkspaceFolder";

export function registerWorkshopIslandIpc<Event, Operation>(
  boundary: OperationBoundary<Event, Operation>,
  deps: {
    // Why this computer can't run local apps, or undefined when it can.
    appCompilerRefusal(): Promise<string | undefined>;
    play(event: Event): Promise<CreatedWorkspace>;
    refreshNativeWorkspaceSurfaces(): void;
  },
): void {
  registerOperations(boundary, workshopIslandOperations, {
    workshopIslandOffered: async () => (await deps.appCompilerRefusal()) === undefined,
    playWorkshopIsland: async (_input, { event }) => {
      if ((await deps.appCompilerRefusal()) !== undefined)
        throw new Error("Workshop Island needs local apps, which this computer can't run.");
      const workspace = await deps.play(event);
      deps.refreshNativeWorkspaceSurfaces();
      return workspace;
    },
  });
}
