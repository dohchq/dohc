import { parseLiveUpdateIdentifier } from "@dohc/live-session-contract";
import { jsonResponse, TokenBucketLimiter } from "@dohc/service-http";
import { MoveWidgets } from "@dohc/workspace-contracts/canvas";
import { accountDisplayName } from "./accountDisplayName";
import { namedCollectionEditGrant } from "./collectionEditGrant";
import { badRequest, relayError } from "./errors";
import { readJsonObject } from "./requestInputs";
import type { SyncRelayStorage } from "./storage";
import type { CommitCanvasMovesInput } from "./storage/canvasMoves";

export type CanvasMoveRoute = { route: "share-canvas-moves"; shareId: string };

// 256 moves, each an id and eight numbers, fit well inside this.
export const MAX_CANVAS_MOVES_BODY_BYTES = 128 * 1024;
// Each drag sends one request: a burst of 60 for each grant, then one a second.
const BURST = 60;
const REFILL_PER_SECOND = 1;
const MAX_GRANTS = 10_000;

/**
 * `POST /sync/shares/:shareId/canvas-moves`: a person with Edit on a canvas
 * moves and resizes the widgets open to them, in the owner's own layout.
 */
export function createCanvasMoveRoutes(input: {
  storage: SyncRelayStorage;
  nowMs: () => number;
  newId: () => string;
  claimPendingShares: (userId: string) => Promise<void>;
  opensApp: CommitCanvasMovesInput["opensApp"];
  lookupUserDisplayName?: (userId: string) => Promise<string | null> | string | null;
}) {
  const { storage } = input;
  const limiter = new TokenBucketLimiter(BURST, REFILL_PER_SECOND, MAX_GRANTS);

  return async function respondToCanvasMoves(
    request: Request,
    route: CanvasMoveRoute,
    userId: string,
  ): Promise<Response> {
    if (request.method !== "POST") throw relayError("method_not_allowed");
    await input.claimPendingShares(userId);
    const { share, grant } = namedCollectionEditGrant(storage, route.shareId, userId);
    if (!limiter.allow(grant.grantId, input.nowMs()))
      throw relayError("collection_write_rate_limited", "Too many moves. Try again in a moment.");
    const moves = MoveWidgets.safeParse(await readJsonObject(request));
    if (!moves.success) throw badRequest("moves are not valid");
    const name = await accountDisplayName(input.lookupUserDisplayName, userId);
    let humanName = "Unnamed";
    try {
      humanName = parseLiveUpdateIdentifier(name);
    } catch {}
    await storage.commitCanvasMoves({
      shareId: share.shareId,
      grantId: grant.grantId,
      grantGeneration: grant.generation,
      userId,
      humanName,
      moves: moves.data,
      opensApp: input.opensApp,
      nowMs: input.nowMs(),
      newId: input.newId,
    });
    return jsonResponse({ ok: true });
  };
}
