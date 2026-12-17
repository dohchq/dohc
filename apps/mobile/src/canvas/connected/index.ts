import { useCallback, useMemo, useSyncExternalStore } from "react";
import { useAccount } from "../../account/AccountProvider";
import { connectedCanvases, type Inventory } from "./model";

export { shownCards, type CanvasLayout, type CanvasCard, type ConnectedCanvas } from "./model";

export function useConnectedCanvases(): Inventory & { refresh(): Promise<void> } {
  const { data, signIn, currentWorkspaceId, workspaces, choosingWorkspace, reloadWorkspaces } =
    useAccount();
  const loading = choosingWorkspace || workspaces.status === "loading";
  const home =
    workspaces.status === "ready" &&
    workspaces.workspaces.find((w) => w.workspaceId === currentWorkspaceId);
  const selected =
    !loading &&
    home &&
    home.role === "owner" &&
    home.canOpen &&
    home.showOnPhone &&
    home.workspaceId === data?.workspaceId
      ? data
      : null;
  const model = useMemo(() => connectedCanvases(selected, signIn), [selected, signIn]);
  const retry = useCallback(async () => reloadWorkspaces(), [reloadWorkspaces]);
  const state = useSyncExternalStore(model.subscribe, model.snapshot);
  if (loading) return { ...state, status: "loading", refresh: model.refresh };
  if (workspaces.status === "failed")
    return { ...state, status: "error", problem: workspaces.problem, refresh: retry };
  return { ...state, refresh: model.refresh };
}
