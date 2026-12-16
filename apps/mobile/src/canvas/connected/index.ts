import { useMemo, useSyncExternalStore } from "react";
import { useAccount } from "../../account/AccountProvider";
import { connectedCanvases, type Inventory } from "./model";

export type { CanvasLayout, CanvasCard, ConnectedCanvas } from "./model";

export function useConnectedCanvases(): Inventory & { refresh(): Promise<void> } {
  const { data, signIn, currentWorkspaceId, workspaces, choosingWorkspace } = useAccount();
  const selected =
    !choosingWorkspace &&
    workspaces.status === "ready" &&
    workspaces.workspaces.some(
      (home) =>
        home.workspaceId === currentWorkspaceId &&
        home.workspaceId === data?.workspaceId &&
        home.role === "owner" &&
        home.canOpen &&
        home.showOnPhone,
    );
  const model = useMemo(
    () => connectedCanvases(selected ? data : null, signIn),
    [data, signIn, selected],
  );
  const state = useSyncExternalStore(model.subscribe, model.snapshot);
  const status =
    choosingWorkspace || workspaces.status === "loading"
      ? "loading"
      : workspaces.status === "failed"
        ? "error"
        : state.status;
  const problem = workspaces.status === "failed" ? workspaces.problem : state.problem;
  return { ...state, status, problem, refresh: model.refresh };
}
