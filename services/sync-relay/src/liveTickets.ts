import { randomUUID, type BinaryLike } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  parseLiveTicketAudience,
  parseLiveTicketToken,
  type RedeemedLiveTicket,
} from "@dohc/live-session-contract/live-ticket";
import { parseLiveUpdateIdentifier } from "@dohc/live-session-contract/live-update-admission";
import type { LiveTicketScope } from "./liveBrowserContext.js";
import type { SyncRelayStorage, TicketHostReport } from "./storage.js";
import {
  ticketRecord,
  snapshotLiveTicketScope,
  snapshotTicketHostReport,
} from "./liveTicketInputs.js";
import { hashLiveTicketToken, mintLiveTicketToken } from "./liveTicketSecurity.js";
import { LiveTicketFailure } from "./liveOpenRefusalLog";
import { liveEditors } from "./liveEditors.js";

export interface LiveTicketOptions {
  readonly storage: Pick<
    SyncRelayStorage,
    "mintLiveTicket" | "readLiveTicketTarget" | "redeemLiveTicket" | "resolveLiveObjectHostBinding"
  >;
  readonly audience: string;
  readonly key: BinaryLike;
  readonly hostReports: {
    currentBinding(
      scope: LiveTicketScope,
      objectId: string,
      signal?: AbortSignal,
    ): Promise<TicketHostReport | null>;
  };
  readonly entropy?: (byteLength: number) => Uint8Array;
  readonly newTicketId?: () => string;
}

export function createLiveTickets(options: LiveTicketOptions) {
  const { storage, entropy, hostReports } = options;
  const audience = parseLiveTicketAudience(options.audience);
  const suppliedKey = options.key;
  const key =
    typeof suppliedKey === "string"
      ? suppliedKey
      : Buffer.from(
          new Uint8Array(suppliedKey.buffer, suppliedKey.byteOffset, suppliedKey.byteLength),
        );
  const newTicketId = options.newTicketId ?? randomUUID;
  const currentBinding = hostReports.currentBinding.bind(hostReports);

  async function readReport(
    scope: LiveTicketScope,
    objectId: string,
    signal?: AbortSignal,
  ): Promise<TicketHostReport | null> {
    signal?.throwIfAborted();
    const candidate = await currentBinding({ ...scope }, objectId, signal);
    signal?.throwIfAborted();
    if (candidate === null) return null;
    try {
      return snapshotTicketHostReport(candidate);
    } catch {
      return null;
    }
  }

  return {
    async mint(
      input: unknown,
      context: LiveTicketScope,
      signal?: AbortSignal,
    ): Promise<{ token: string; expiresAtMs: number; publicPrincipalId?: string } | null> {
      let scope: LiveTicketScope;
      let objectId: string;
      try {
        scope = snapshotLiveTicketScope(context);
        objectId = parseLiveUpdateIdentifier(
          ticketRecord(input, ["objectId"]).objectId,
          "object ID",
        );
      } catch {
        return null;
      }
      try {
        signal?.throwIfAborted();
        if (liveEditors(storage as SyncRelayStorage).isWorkspaceDraining(scope.workspaceId))
          return null;
        const before = storage.resolveLiveObjectHostBinding(scope, objectId);
        // A live host that changed or went away while this ran, as when it reconnects, is a
        // failure to ask again after, not a refusal. The link route answers the same before minting.
        const refuseUnlessHostChanged = (report: TicketHostReport | null) => {
          if (before.kind !== "current") return null;
          const now = storage.resolveLiveObjectHostBinding(scope, objectId);
          const changed =
            now.kind === "current"
              ? report === null ||
                !isDeepStrictEqual({ ...now.binding }, { ...report.binding }) ||
                !isDeepStrictEqual({ ...now.host }, { ...report.connection })
              : now.reason === "host-unavailable" || now.reason === "stale-document";
          if (changed) throw new Error("The live host changed.");
          return null;
        };
        const candidate = await currentBinding({ ...scope }, objectId, signal);
        signal?.throwIfAborted();
        if (candidate === null) return refuseUnlessHostChanged(null);
        let report: TicketHostReport;
        try {
          report = snapshotTicketHostReport(candidate);
        } catch {
          return null;
        }
        if (liveEditors(storage as SyncRelayStorage).isWorkspaceDraining(scope.workspaceId))
          return null;
        const token = mintLiveTicketToken(entropy);
        const tokenHash = hashLiveTicketToken(token, key);
        const minted = storage.mintLiveTicket({
          objectId,
          scope,
          report,
          audience,
          ticketId: newTicketId(),
          tokenHash,
        });
        return minted === null ? refuseUnlessHostChanged(report) : { token, ...minted };
      } catch (cause) {
        throw new LiveTicketFailure(cause);
      }
    },
    async redeem(
      token: unknown,
      context: LiveTicketScope,
      signal?: AbortSignal,
    ): Promise<RedeemedLiveTicket | null> {
      let scope: LiveTicketScope;
      try {
        parseLiveTicketToken(token);
        scope = snapshotLiveTicketScope(context);
      } catch {
        return null;
      }
      try {
        if (liveEditors(storage as SyncRelayStorage).isWorkspaceDraining(scope.workspaceId))
          return null;
        const tokenHash = hashLiveTicketToken(token as string, key);
        const target = storage.readLiveTicketTarget({ tokenHash, scope, audience });
        if (target === null) return null;
        const report = await readReport(scope, target.objectId, signal);
        if (liveEditors(storage as SyncRelayStorage).isWorkspaceDraining(scope.workspaceId))
          return null;
        return report === null
          ? null
          : storage.redeemLiveTicket({ tokenHash, scope, audience, report });
      } catch {
        throw new Error("Live-ticket operation failed.");
      }
    },
  };
}
