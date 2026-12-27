import type { AppDatasetCapability } from "@dohc/security-contract/dataset";
import { badRequest, notFound } from "./errors";

export type AppBackendAuth =
  | {
      kind: "link";
      capabilityHash: string;
      profileTokenHash: string;
      /** Set only by the relay, from a session share-web forwarded with its exchange key. */
      appUserId?: string;
    }
  | {
      kind: "named";
      workspaceId: string;
      userId: string;
      grantId?: string;
      /** Set only by the received canvas handler after resolving the recipient's share. */
      canvas?: { reference: string; sessionId: string };
      /** The owner's agent making this change, as the owner's computer reports it. Provenance only. */
      agent?: { depth: number; agentId?: string };
      /**
       * Set only by the relay: the owner's phone account operation, or the desktop sign-in activating an app. With a
       * phone launch, only these reach an Owner Publication.
       */
      device?: "phone" | "desktop";
      /** A phone or received canvas launch, checked at admission, before each commit and inside it. */
      launch?: PhoneAppLaunchGuard;
    };

/** What an app launch is bound to, checked again while its request works. */
export interface PhoneAppLaunchGuard {
  /** Reads only relay storage, so it runs inside a commit. Throws not-found once the launch's reach has ended. */
  authorizeOperation(): void;
  /**
   * The sign-in too, read from the session table, then everything `authorizeOperation` checks. Awaited after a
   * write's operation runs and before its commit, and before any answer leaves the relay.
   */
  recheck(): Promise<void>;
}

export function resolveTargetCapability(
  capabilities: readonly AppDatasetCapability[],
  dataset?: string,
): AppDatasetCapability {
  if (capabilities.length === 1) {
    const only = capabilities[0]!;
    if (dataset !== undefined && only.alias !== dataset) throw notFound();
    return only;
  }
  if (capabilities.length > 1) {
    if (dataset === undefined) throw badRequest("Choose which Collection this app action targets.");
    const matched = capabilities.find((cap) => cap.alias === dataset);
    if (!matched) throw notFound();
    return matched;
  }
  throw notFound();
}
