import type {
  SyncRelayStorage,
  SqliteDb,
  OpenSyncRelayStorageOptions,
  LiveTicketStoragePolicy,
} from "./types";
import type { RelayWriteScope } from "../relayWriteChanges";

/** What a domain module works over: the relay database and its write transactions. */
export interface RelayStore {
  readonly db: SqliteDb;
  tx<T>(run: () => T, scope?: RelayWriteScope): T;
}

export interface StorageContext extends SyncRelayStorage, RelayStore {
  workReferenceDatasetAccess?: (input: {
    workspaceId: string;
    userId?: string;
    grantId?: string;
    linkAuth?: Extract<import("../appBackendAuthority").AppBackendAuth, { kind: "link" }>;
    target: Extract<
      import("@dohc/workspace-engine-client/daemon").WorkTarget,
      { kind: "transactionalCollection" | "transactionalRecord" }
    >;
  }) => Promise<(() => boolean) | null>;
  readonly options: Required<Omit<OpenSyncRelayStorageOptions, "liveTickets" | "opened">> & {
    /** The folder that holds the relay database. */
    readonly directory: string;
  };
  readonly newDiscussionId: () => string;
  quietTx<T>(run: () => T): T;
  readTx<T>(run: () => T): T;
  ticketTransaction<T>(run: (now: number, policy: LiveTicketStoragePolicy) => T): T | null;
}

/** A domain operation as its module's interface shows it, with the registry argument bound. */
export type Bound<F> = F extends (storage: never, ...args: infer A) => infer R
  ? (...args: A) => R
  : never;

/**
 * Binds a domain's operations to the registry. `storage` must be the registry
 * object itself: readiness notices and the account fence are keyed on it.
 */
export function bindTo(storage: StorageContext) {
  return <A extends unknown[], R>(operation: (storage: StorageContext, ...args: A) => R) =>
    (...args: A): R =>
      operation(storage, ...args);
}
