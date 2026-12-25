import type { RosterListing } from "@dohc/automation-executor/roster-listing";
import { isCanvasFolder } from "@dohc/workspace-contracts/canvas";
import type { SharedAppWait } from "../ipc/bridgeContract";
import type { AppWaitsError } from "../workspaces/appApproval";
import type { NoticeStore, SettledApps } from "./noticeStore";

export type SharedAppWaits = ReturnType<typeof createSharedAppWaits>;

/** The Notices of apps that wait to be published on a link, or included for a person on a canvas. None of these fail. */
export function createSharedAppWaits(deps: {
  store(): Pick<NoticeStore, "setAppWaits" | "settleSharedApps">;
  /** The shares this computer knows of, without asking the server. */
  shares(workspaceId: string): RosterListing | null;
  canvasTitle(workspaceId: string, folder: string): Promise<string>;
}) {
  // An error can quote a file, so the log has only its kind.
  const warn = (error: NodeJS.ErrnoException) =>
    console.warn("[desktop] shared app waits notice:", error.code ?? error.name);
  const grantsOf = (workspaceId: string) =>
    deps.shares(workspaceId)?.grants?.filter((grant) => grant.status === "active");
  const settle = (workspaceId: string, settled: SettledApps) =>
    deps.store().settleSharedApps(workspaceId, settled).catch(warn);
  const ask = async (workspaceId: string, { appRoot, waits }: AppWaitsError, at: SharedAppWait) => {
    const { account, grantId, live, reference } = at;
    let who = "people with the link";
    let canvas: string | undefined;
    if (reference !== undefined) {
      const grant = grantsOf(workspaceId)?.find((row) => row.grantId === grantId);
      const paths = grant && "paths" in grant.selector ? grant.selector.paths : [];
      const folder = paths.find(isCanvasFolder);
      // Without its canvas there is no Manage apps to open.
      if (!grant || !folder) return;
      canvas = folder.slice("canvas-".length);
      who = grant.recipientEmail ?? `someone on ${await deps.canvasTitle(workspaceId, folder)}`;
    }
    await deps.store().setAppWaits(workspaceId, appRoot, {
      words: `For ${who}, ${waits.words[0]!.toLowerCase()}${waits.words.slice(1)}`,
      request: `${waits.request}:${account}:${grantId}:${live}`,
      sharedApp: { account, grantId, live, reference, canvas },
    });
  };
  return {
    settle,
    ask: (...asked: Parameters<typeof ask>) => ask(...asked).catch(warn),
    /** Nobody waits on a canvas they left. */
    async sharesListed(workspaceId: string) {
      const held = grantsOf(workspaceId)?.map((grant) => grant.grantId);
      if (held) await settle(workspaceId, (_app, at) => !!at.canvas && !held.includes(at.grantId!));
    },
  };
}
