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
      /** The owner's agent making this change, as the owner's computer reports it. Provenance only. */
      agent?: { depth: number; agentId?: string };
      /**
       * Set only by the relay, for a browser sign-in that came through the viewer. Agents reach the relay through the
       * desktop's sign-in, so only this lane can allow a Member app.
       */
      person?: true;
      /**
       * Set only by the relay: the owner's phone account operation, or the desktop sign-in activating an app. With a
       * phone launch, only these reach an Owner Publication.
       */
      device?: "phone" | "desktop";
      /** A phone launch's binding, which the owner's authority checks at admission, before each commit, and inside it. */
      launch?: PhoneAppLaunchGuard;
    };

/** What a phone launch is bound to, checked again while its request works. */
export interface PhoneAppLaunchGuard {
  /** Reads only relay storage, so it runs inside a commit. Throws not-found once the launch's reach has ended. */
  authorizeOperation(): void;
  /**
   * The sign-in too, read from the session table, then everything `authorizeOperation` checks. Awaited after a
   * write's operation runs and before its commit, and before any answer leaves the relay.
   */
  recheck(): Promise<void>;
}
