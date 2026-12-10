import { SHA256_HEX_PATTERN } from "@dohc/security-contract/wire-patterns";
import { engineApiMinimum } from "./apiVersion";
import { badRequest, notFound, relayError } from "./errors";
import { readJsonObject, parseString } from "./requestInputs";
import type { SyncRelayStorage } from "./storage";
import { accountIsFenced } from "./storage/accountDeletion";
import type { StorageContext } from "./storage/context";
import { liveEditors } from "./liveEditors";
import { relayLiveNotes } from "./storage/liveDocumentAuthority";
import { claimOrdinarySeed, type OrdinarySeedClaim } from "./storage/ordinaryActivationBasis";

/**
 * `GET` lists a workspace owner's notes that are live on the relay, each with its object id and
 * why: `activation`, `room-edits`, `pause` or `enrolment` while its last lineage is still
 * ending, and `session` while someone has it open for live editing through the relay.
 * `POST seeds` takes the owner's claims of which file version seeded a note's base, for bases
 * that name none, and answers `kept`, `unverified` or `unknown` for each.
 */
export type LiveNoteRoute = { route: "live-notes"; workspaceId: string; action?: "seeds" };

const MAX_SEED_CLAIMS = 64;
const CLAIM_KEYS = "lineageClaimId,objectId,seedBlobSha256,seedMomentId";

function parseSeedClaims(body: Record<string, unknown>): OrdinarySeedClaim[] {
  const { claims } = body;
  if (
    Object.keys(body).join() !== "claims" ||
    !Array.isArray(claims) ||
    claims.length < 1 ||
    claims.length > MAX_SEED_CLAIMS
  )
    throw badRequest(`Send 1 to ${MAX_SEED_CLAIMS} seed claims.`);
  return claims.map((claim: Record<string, unknown> | null) => {
    const { objectId, lineageClaimId, seedMomentId, seedBlobSha256 } = claim ?? {};
    if (
      Object.keys(claim ?? {})
        .sort()
        .join() !== CLAIM_KEYS ||
      typeof lineageClaimId !== "string" ||
      !SHA256_HEX_PATTERN.test(lineageClaimId)
    )
      throw badRequest("Invalid seed claim.");
    const id = parseString(objectId, "objectId", 512);
    return { objectId: id, lineageClaimId, seedMomentId, seedBlobSha256 };
  });
}

export function createLiveNoteRoutes(
  storage: SyncRelayStorage,
  env: Readonly<Record<string, string | undefined>> = process.env,
) {
  const engineApiMin = engineApiMinimum(env);
  return async (request: Request, route: LiveNoteRoute, ownerUserId: string) => {
    if (!storage.workspaces.isOwnedBy(route.workspaceId, ownerUserId)) throw notFound();
    if (route.action === "seeds") {
      if (request.method !== "POST") throw relayError("method_not_allowed");
      const claims = parseSeedClaims(await readJsonObject(request));
      const { workspaceId } = route,
        context = storage as StorageContext;
      const results = context.tx(() => {
        if (
          !storage.workspaces.isOwnedBy(workspaceId, ownerUserId) ||
          accountIsFenced(storage, ownerUserId)
        )
          throw notFound();
        const floor = context.getEpochLogFloor(workspaceId);
        return claims.map((claim) => claimOrdinarySeed(context.db, workspaceId, floor, claim));
      });
      return Response.json({ results }, { headers: { "cache-control": "private, no-store" } });
    }
    if (request.method !== "GET") throw relayError("method_not_allowed");
    return Response.json(
      {
        engineApiMin,
        notes: relayLiveNotes(
          storage as StorageContext,
          route.workspaceId,
          liveEditors(storage).liveObjects(route.workspaceId),
        ),
      },
      { headers: { "cache-control": "private, no-store" } },
    );
  };
}
