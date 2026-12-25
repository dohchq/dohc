import type { RosterListing } from "@dohc/automation-executor/roster-listing";
import { isCanvasFolder } from "@dohc/workspace-contracts/canvas";
import type { SharedAppWait } from "../ipc/bridgeContract";
import type { AppWaitsError } from "../workspaces/appApproval";
import type { NoticeStore, SettledApps } from "./noticeStore";

export type SharedAppWaits = ReturnType<typeof createSharedAppWaits>;
type Asked = {
  workspaceId: string;
  error: AppWaitsError;
  at: SharedAppWait;
  order: number;
  /** The store has it, or has it next. */
  kept?: boolean;
};

/** The Notices of apps that wait to be published on a link, or included for a person on a canvas. None of these fail. */
export function createSharedAppWaits(deps: {
  store(): Pick<NoticeStore, "setAppWaits" | "settleSharedApps">;
  /** The shares this computer knows of, without asking the server. */
  shares(workspaceId: string): RosterListing | null;
  /** Lists the shares again, for a limited time. */
  refresh(workspaceId: string): Promise<unknown>;
  canvasTitle(workspaceId: string, folder: string): Promise<string>;
}) {
  // An error can quote a file, so the log has only its kind.
  const warn = (error: NodeJS.ErrnoException) =>
    console.warn("[desktop] shared app waits notice:", error.code ?? error.name);
  // What agents asked since dohc started, in order: the last request for each app and place. An answer
  // settles only what was asked before it started.
  let asks = 0;
  const latest = new Map<string, Asked>();
  const listings = new Map<string, number>();
  const placeOf = (workspaceId: string, appRoot: string, { reference, grantId }: SharedAppWait) =>
    JSON.stringify([workspaceId, appRoot, reference === undefined ? null : grantId]);
  const settle = async (workspaceId: string, since: number, settled: SettledApps) => {
    for (const [place, asked] of latest)
      if (asked.workspaceId === workspaceId && asked.order <= since && !asked.kept)
        if ((await settled(asked.error.appRoot, asked.at)) && latest.get(place) === asked)
          latest.delete(place);
    await deps
      .store()
      .settleSharedApps(
        workspaceId,
        settled,
        (appRoot, at) => (latest.get(placeOf(workspaceId, appRoot, at))?.order ?? 0) <= since,
      );
  };
  /** Keeps the row, or answers false while no canvas is known for it to open. */
  const keep = async (place: string, asked: Asked) => {
    const { workspaceId, at } = asked;
    const { appRoot, waits } = asked.error;
    let who = "people with the link";
    let canvas: string | undefined;
    if (at.reference !== undefined) {
      const listing = deps.shares(workspaceId);
      // Manage apps has only the people invited by name, as the access list tells them apart.
      const byLink = new Set(listing?.grants && listing.links.map(({ grant }) => grant.shareId));
      const grant = listing?.grants?.find(
        (row) => row.status === "active" && row.grantId === at.grantId && !byLink.has(row.shareId),
      );
      const paths = grant && "paths" in grant.selector ? grant.selector.paths : [];
      const folder = paths.find(isCanvasFolder);
      if (!grant || !folder) return false;
      canvas = folder.slice("canvas-".length);
      who = grant.recipientEmail ?? `someone on ${await deps.canvasTitle(workspaceId, folder)}`;
    }
    // Settled or asked again meanwhile.
    if (latest.get(place) !== asked) return true;
    asked.kept = true;
    const { account, grantId, live, reference } = at;
    await deps.store().setAppWaits(workspaceId, appRoot, {
      words: `For ${who}, ${waits.words[0]!.toLowerCase()}${waits.words.slice(1)}`,
      request: `${waits.request}:${account}:${grantId}:${live}`,
      sharedApp: { account, grantId, live, reference, canvas },
    });
    return true;
  };
  const ask = async (workspaceId: string, error: AppWaitsError, at: SharedAppWait) => {
    const place = placeOf(workspaceId, error.appRoot, at);
    const asked: Asked = { workspaceId, error, at, order: ++asks };
    latest.set(place, asked);
    if (await keep(place, asked)) return;
    // Shared on another device, perhaps. The agent gets its answer meanwhile.
    void deps
      .refresh(workspaceId)
      .then(() => keep(place, asked))
      .catch(warn);
  };
  return {
    /** Marks the start of a request whose answer can settle what waits. */
    mark: () => asks,
    ask: (...asked: Parameters<typeof ask>) => ask(...asked).catch(warn),
    settle: (...answer: Parameters<typeof settle>) => settle(...answer).catch(warn),
    listingShares: (workspaceId: string) => void listings.set(workspaceId, asks),
    /** Nothing waits for a person who left, or on a link that ended. */
    async sharesListed(workspaceId: string) {
      const listing = deps.shares(workspaceId);
      if (!listing?.grants) return;
      const links = listing.links.flatMap(({ ended, grant }) => (ended ? [] : [grant]));
      const held = new Set(
        [...listing.grants, ...links].flatMap((row) =>
          row.status === "active" ? [row.grantId] : [],
        ),
      );
      const left: SettledApps = (_app, { grantId }) => grantId !== null && !held.has(grantId);
      await settle(workspaceId, listings.get(workspaceId) ?? 0, left).catch(warn);
    },
  };
}
