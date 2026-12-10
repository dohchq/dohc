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
  readonly options: Required<Omit<OpenSyncRelayStorageOptions, "liveTickets" | "opened">>;
  readonly newDiscussionId: () => string;
  quietTx<T>(run: () => T): T;
  readTx<T>(run: () => T): T;
  ticketTransaction<T>(run: (now: number, policy: LiveTicketStoragePolicy) => T): T | null;
}
