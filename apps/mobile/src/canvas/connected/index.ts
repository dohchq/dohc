import { useCallback, useMemo, useSyncExternalStore } from "react";
import { useAccount } from "../../account/AccountProvider";
import { connectedCanvases, type Inventory } from "./model";

export {
  shownCards,
  type CanvasLayout,
  type CanvasCard,
  type ConnectedCanvas,
  type DrawnCanvas,
} from "./model";

type Reads = {
  /** Reads everything again, as Refresh and Try again ask. */
  refresh(): Promise<void>;
  /** Reads what failed and what the change feed can't report, as a return to the canvas needs. */
  recheck(): Promise<void>;
  confirmFirst(id: string): void;
};

export function useConnectedCanvases(): Inventory & Reads {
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
  const { refresh, recheck, confirmFirst } = model;
  if (loading) return { ...state, status: "loading", refresh, recheck, confirmFirst };
  if (workspaces.status === "failed")
    return {
      ...state,
      status: "error",
      problem: workspaces.problem,
      refresh: retry,
      recheck: retry,
      confirmFirst,
    };
  return { ...state, refresh, recheck, confirmFirst };
}
