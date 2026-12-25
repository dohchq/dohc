import { isCanvasFolder } from "@dohc/workspace-contracts/canvas";
import type { RosterObservation } from "../automations/shareRoster";
import type { SharedAppWait } from "../ipc/bridgeContract";
import type { AppWaitsError } from "../workspaces/appApproval";
import type { NoticeStore, SettledApps } from "./noticeStore";

export type SharedAppWaits = ReturnType<typeof createSharedAppWaits>;
type Asked = { workspaceId: string; error: AppWaitsError; at: SharedAppWait; askedAtMs: number };

/** The Notices of apps that wait to be published on a link, or included for a person on a canvas. None of these fail. */
export function createSharedAppWaits(deps: {
  store(): Pick<NoticeStore, "setAppWaits" | "settleSharedApps">;
  /** The shares this computer knows of, without asking the server. */
  shares(workspaceId: string): Pick<RosterObservation, "listing" | "checkedAtMs">;
  /** Lists the shares again, for a limited time. */
  refresh(workspaceId: string): Promise<unknown>;
  canvasTitle(workspaceId: string, folder: string): Promise<string>;
}) {
  // An error can quote a file, so the log has only its kind.
  const warn = (error: NodeJS.ErrnoException) =>
    console.warn("[desktop] shared app waits notice:", error.code ?? error.name);
  /** What people and links hold now. */
  const grantsOf = (workspaceId: string) => {
    const { listing } = deps.shares(workspaceId);
    if (!listing?.grants) return null;
    const links = listing.links.flatMap(({ ended, grant }) => (ended ? [] : [grant]));
    return [...listing.grants, ...links].filter((grant) => grant.status === "active");
  };
  /** Asked for a person this computer doesn't know of yet. */
  const unplaced = new Set<Asked>();
  const settle = async (workspaceId: string, sinceMs: number, settled: SettledApps) => {
    for (const asked of unplaced)
      if (asked.workspaceId === workspaceId && asked.askedAtMs <= sinceMs)
        if (await settled(asked.error.appRoot, asked.at)) unplaced.delete(asked);
    await deps.store().settleSharedApps(workspaceId, sinceMs, settled);
  };
  /** Keeps the row, or answers false while no canvas is known for it to open. */
  const keep = async ({ workspaceId, error: { appRoot, waits }, at, askedAtMs }: Asked) => {
    let who = "people with the link";
    let canvas: string | undefined;
    if (at.reference !== undefined) {
      const grant = grantsOf(workspaceId)?.find((row) => row.grantId === at.grantId);
      const paths = grant && "paths" in grant.selector ? grant.selector.paths : [];
      const folder = paths.find(isCanvasFolder);
      if (!grant || !folder) return false;
      canvas = folder.slice("canvas-".length);
      who = grant.recipientEmail ?? `someone on ${await deps.canvasTitle(workspaceId, folder)}`;
    }
    const { account, grantId, live, reference } = at;
    await deps.store().setAppWaits(workspaceId, appRoot, {
      words: `For ${who}, ${waits.words[0]!.toLowerCase()}${waits.words.slice(1)}`,
      request: `${waits.request}:${account}:${grantId}:${live}`,
      sharedApp: { account, grantId, live, reference, canvas },
      askedAtMs,
    });
    return true;
  };
  const ask = async (workspaceId: string, error: AppWaitsError, at: SharedAppWait) => {
    const asked = { workspaceId, error, at, askedAtMs: Date.now() };
    if (await keep(asked)) return;
    unplaced.add(asked);
    // The agent gets its answer meanwhile.
    void deps
      .refresh(workspaceId)
      .catch(warn)
      .then(() => unplaced.delete(asked) && keep(asked))
      .catch(warn);
  };
  return {
    ask: (...asked: Parameters<typeof ask>) => ask(...asked).catch(warn),
    settle: (...answer: Parameters<typeof settle>) => settle(...answer).catch(warn),
    /** Nothing waits for a person who left, or on a link that ended. */
    async sharesListed(workspaceId: string) {
      const held = grantsOf(workspaceId)?.map((grant) => grant.grantId);
      const left: SettledApps = (_app, { grantId }) => grantId !== null && !held!.includes(grantId);
      const { checkedAtMs } = deps.shares(workspaceId);
      if (held && checkedAtMs !== null) await settle(workspaceId, checkedAtMs, left).catch(warn);
    },
  };
}
