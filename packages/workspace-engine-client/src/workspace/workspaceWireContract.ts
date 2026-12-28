import { ProtocolShapeError, mutableStruct } from "../wireSchema";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import {
  COLLECTION_SCHEMA_REASON_CODES,
  FIELD_VALUE_REASON_CODES,
  OPTION_COLORS,
  type CollectionGetParams as CollectionGetContractParams,
  type CollectionGetRecordParams as CollectionGetRecordContractParams,
  type CollectionGetRecordResult as CollectionGetRecordContractResult,
  type CollectionGetResult as CollectionGetContractResult,
  type CollectionListResult as CollectionListContractResult,
  type CollectionQueryParams as CollectionQueryContractParams,
  type CollectionQueryResult as CollectionQueryContractResult,
  type CollectionValue,
} from "@dohc/workspace-contracts/collection";
import {
  VersionBlockedSchema,
  NamedAuthorSchema,
  LinkAuthorSchema,
  type AgentAuthor,
  type WriteAuthor,
} from "../versioned/versionedWireContract";
import type { JsonValue } from "../protocol";

export type HeldNoteChangeInput = { path: string } & (
  | { action: "review" }
  | { action: "drop" | "undo"; token: string; author: WriteAuthor }
);
export type HeldNoteChangeResult = WorkspaceMethodResultMap[typeof WORKSPACE_METHOD.heldNoteChange];

export const WORKSPACE_METHOD = {
  open: "workspace.open",
  close: "workspace.close",
  replicaCut: "replica.cut",
  conflictsList: "conflicts.list",
  conflictsOpen: "conflicts.open",
  conflictsResolve: "conflicts.resolve",
  collectionsList: "collections.list",
  collectionsListPendingAdoptions: "collections.listPendingAdoptions",
  collectionsGet: "collections.get",
  collectionsQuery: "collections.query",
  collectionsGetRecord: "collections.getRecord",
  searchQueryPage: "search.queryPage",
  searchQueryChatMessagesGranular: "search.queryChatMessagesGranular",
  watcherStatus: "watcher.status",
  captureClearRecovery: "capture.clearRecovery",
  captureImportRecovery: "capture.importRecovery",
  privateDraftBinding: "privateDrafts.binding",
  privateDrafts: "privateDrafts.list",
  preparePrivateDraft: "privateDrafts.prepare",
  finishPrivateDraft: "privateDrafts.finish",
  discardPrivateDraft: "privateDrafts.discard",
  keptCopiesList: "keptCopies.list",
  keptCopiesSave: "keptCopies.save",
  heldNoteChange: "documents.heldChange",
  retainedCopiesList: "retainedCopies.list",
  retainedCopiesDelete: "retainedCopies.delete",
  captureFlush: "capture.flush",
  captureReconcile: "capture.reconcile",
  captureRetry: "capture.retry",
  captureRetryHeld: "capture.retryHeld",
  captureOutsideChanges: "capture.outsideChanges",
  captureSetAuthor: "capture.setAuthor",
  captureHold: "capture.hold",
  captureRenew: "capture.renew",
  captureRelease: "capture.release",
  captureDuplicateFile: "capture.duplicateFile",
  captureMoveFile: "capture.moveFile",
  filesReplace: "files.replace",
  filesObserveRename: "files.observeRename",
  filesMaterializeHeads: "files.materializeHeads",
  secretsPlacePull: "secrets.placePull",
  filesLarge: "files.large",
  filesLargeSync: "files.largeSync",
  filesTrackLarge: "files.trackLarge",
  automationsSubscribe: "automations.subscribe",
  automationsUnsubscribe: "automations.unsubscribe",
  automationsReleaseGroups: "automations.releaseGroups",
  automationsWatchGroups: "automations.watchGroups",
  automationsClaimNext: "automations.claimNext",
  automationsFailures: "automations.failures",
  automationsGroupSkips: "automations.groupSkips",
  automationsListClaims: "automations.listClaims",
  automationsGetClaim: "automations.getClaim",
  automationsPruneHistory: "automations.pruneHistory",
  automationsMakeDurable: "automations.makeDurable",
  automationsSettle: "automations.settle",
  automationsRetry: "automations.retry",
  automationsRelease: "automations.release",
  automationsPress: "automations.press",
  automationsClaimSchedule: "automations.claimSchedule",
  automationsScheduleMarks: "automations.scheduleMarks",
  syncRemoteChanges: "sync.remoteChanges",
  syncCollectionsWaiting: "sync.collectionsWaiting",
  syncFirstExportsHeldOpen: "sync.firstExportsHeldOpen",
  ydocHeldChange: "ydoc.heldChange",
  ydocTakeOutsideChange: "ydoc.takeOutsideChange",
  automationsRunNow: "automations.runNow",
} as const;

/**
 * Emitted by the daemon post-commit, once per automation claim a LOCAL apply
 * inserted (ADR 0008: a synced apply claims nothing). A wake-up for the
 * desktop's drain loop, not the claim transport — the claim is taken with
 * `automations.claimNext`. The payload is the claim without its field facts.
 */
export const AUTOMATION_CLAIMED_EVENT = "automation.claimed";

export type WorkspaceMethod = (typeof WORKSPACE_METHOD)[keyof typeof WORKSPACE_METHOD];
type WorkspaceJsonObject = {
  [key: string]: JsonValue | undefined;
};

export type WorkspaceOpenParams = WorkspaceJsonObject & {
  rootDir: string;
  workspaceId: string;
  captureAuthor?: AgentAuthor | null;
  captureMode?: "none";
  storeMode?: "passive";
  recoverRunningDispatches?: boolean;
  /** Full owner opens without relay only: an unfinished ordinary pull's pages become local truth. */
  abandonOrdinaryPull?: boolean;
};
export type CaptureRecoveryImportParams = WorkspaceJsonObject & {
  versionId: string;
  objectId: string;
  path: string;
  expectedClaimId: string | null;
  expectedStateVectorSha256: string;
  expectedDiskSha256: string | null;
  admittedBaseBase64: string;
  stateBase64: string;
  text: string;
  updates: {
    requestId: string;
    updateBase64: string;
    actorOriginId?: string;
    attribution?: import("../ydoc/ydocWireContract").ChangeAttributionWire;
  }[];
};
export type CaptureRecoveryImportResult =
  WorkspaceMethodResultMap[typeof WORKSPACE_METHOD.captureImportRecovery];
type WorkspaceEmptyParams = WorkspaceJsonObject;
export type CollectionGetParams = WorkspaceJsonObject & CollectionGetContractParams;
export type CollectionQueryParams = CollectionQueryContractParams;
export type CollectionGetRecordParams = WorkspaceJsonObject & CollectionGetRecordContractParams;
export type ConflictListParams = WorkspaceJsonObject & {
  status?: "open" | "resolved";
  afterConflictId?: string;
};
export type ConflictOpenParams = WorkspaceJsonObject & {
  conflict?: WorkspaceJsonObject;
  envelope?: WorkspaceJsonObject;
};
export type ConflictResolveParams = WorkspaceJsonObject & {
  local?: WorkspaceJsonObject;
  envelope?: WorkspaceJsonObject;
};
export type SearchQueryPageParams = WorkspaceJsonObject & {
  query: string;
  limit?: number;
  cursor?: string;
  nowMs?: number;
  caseSensitive?: boolean;
  wholeWord?: boolean;
  regex?: boolean;
  includeGlob?: string;
  excludeGlob?: string;
};
type SearchQueryChatMessagesGranularParams = WorkspaceJsonObject & {
  query: string;
  limit: number;
};

export const MAX_GRANULAR_CHAT_QUERY_CHARS = 4096;

export type ConflictFileState = typeof ConflictFileStateSchema.Type;

export type ConflictRecord = typeof ConflictRecordSchema.Type;

export type ConflictOpenResult = WorkspaceMethodResultMap[typeof WORKSPACE_METHOD.conflictsOpen];
export type ConflictResolveResult =
  WorkspaceMethodResultMap[typeof WORKSPACE_METHOD.conflictsResolve];

export type CollectionListResult = CollectionListContractResult;
type CollectionListParams = WorkspaceJsonObject & {
  limit?: number;
  cursor?: string;
};
export type CollectionListPage = typeof CollectionListPageSchema.Type;
export type CollectionPendingAdoptionCursor = typeof CollectionPendingAdoptionCursorSchema.Type;
export type CollectionPendingAdoptionsParams = WorkspaceJsonObject & {
  versionId?: string;
  filePath?: string;
  limit?: number;
  cursor?: CollectionPendingAdoptionCursor;
};
export type CollectionPendingAdoptionsPage = typeof CollectionPendingAdoptionsPageSchema.Type;
export type CollectionGetResult = CollectionGetContractResult;
export type CollectionQueryResult = CollectionQueryContractResult;
export type CollectionGetRecordResult = CollectionGetRecordContractResult;

export type SearchResult = typeof SearchResultSchema.Type;
export type GranularChatMessageSearchResult = GranularChatMessageSearchResponse["results"][number];
export type GranularChatMessageSearchResponse = typeof GranularChatMessageSearchResponseSchema.Type;

export type WatcherStatusResult = WorkspaceMethodResultMap[typeof WORKSPACE_METHOD.watcherStatus];
/** A file that changed outside dohc while its note was live. */
export type OutsideChange = typeof OutsideChangeSchema.Type;
/** What taking a live note's outside change into its owner draft did. */
export type OutsideChangeTakeResult =
  WorkspaceMethodResultMap[typeof WORKSPACE_METHOD.ydocTakeOutsideChange];

/** One held save, as `ydoc.heldChange` answers for it. */
export type HeldChange = NonNullable<
  WorkspaceMethodResultMap[typeof WORKSPACE_METHOD.ydocHeldChange]["change"]
>;
/**
 * A file dohc moved aside while it saved, because another program changed
 * it meanwhile. It waits in the engine's staging directory until
 * `keptCopies.save` moves it to a visible copy.
 */
export type KeptCopy =
  WorkspaceMethodResultMap[typeof WORKSPACE_METHOD.keptCopiesList]["keptCopies"][number];
export type KeptCopiesListResult = WorkspaceMethodResultMap[typeof WORKSPACE_METHOD.keptCopiesList];
/**
 * `saved` with the copy's workspace-relative path; `gone` when nothing is
 * kept under that id any more; `no-valid-name` when no name beside the file
 * fits the engine's path limits, so the copy stays kept.
 */
export type KeptCopySaveResult = WorkspaceMethodResultMap[typeof WORKSPACE_METHOD.keptCopiesSave];

/**
 * Old versions of files that a replace set aside on a drive that cannot tell
 * dohc whether another program still has one open, so dohc never deletes
 * them itself: how many, and their logical size in bytes. Deleting them may
 * free less disk space than `bytes`.
 */
export type RetainedCopiesSummary = WatcherStatusResult["retainedCopies"];
/** One retained copy a delete may remove, with the revision it must match. */
export type RetainedCopy =
  WorkspaceMethodResultMap[typeof WORKSPACE_METHOD.retainedCopiesList]["copies"][number];
export type RetainedCopiesListResult =
  WorkspaceMethodResultMap[typeof WORKSPACE_METHOD.retainedCopiesList];
export type RetainedCopiesDeleteResult =
  WorkspaceMethodResultMap[typeof WORKSPACE_METHOD.retainedCopiesDelete];

export type CaptureFlushResult = typeof CaptureFlushResultSchema.Type;
export type CaptureMoveFileResult =
  WorkspaceMethodResultMap[typeof WORKSPACE_METHOD.captureMoveFile];
/** A kind of record change a subscription wants and a claim runs for. */
export type AutomationChangeKind = "added" | "changed" | "removed";

/** Mirrors AutomationSubscribeParams in crates/dohc-workspace-engine. */
export type AutomationSubscribeParams = WorkspaceJsonObject & {
  automationId: string;
  /** Collection path prefix; "." covers the whole workspace. */
  path: string;
  /** The change kinds that claim; at least one. */
  kinds: AutomationChangeKind[];
  /**
   * A changed record claims only when one of these fields changed (at most
   * 64). Omitted, any field change claims. Added and removed records ignore
   * it.
   */
  fields?: string[];
};

/** Mirrors AutomationUnsubscribeParams in crates/dohc-workspace-engine. */
export type AutomationUnsubscribeParams = WorkspaceJsonObject & {
  automationId: string;
  path: string;
};

/**
 * What the next automation host needs so each Group message claims exactly
 * once across a handover. `automations.releaseGroups` answers it and
 * `automations.watchGroups` takes it; the relay carries it between them.
 */
export type AutomationGroupHandover = typeof AutomationGroupHandoverSchema.Type;

/** One Collection automation's interest in one Group's messages, optionally only those that start with some text. */
type AutomationGroupSubscription = WorkspaceJsonObject & {
  automationId: string;
  groupId: string;
  startsWith?: string;
};

/**
 * The last release or take over the relay recorded: the host generation it
 * started, 0 for none, and the handover when a release left it for this
 * computer.
 */
export type AutomationGroupRelayRecord = WorkspaceJsonObject & {
  generation: number;
  handover: AutomationGroupHandover | null;
};

/**
 * Mirrors AutomationWatchGroupsParams in crates/dohc-workspace-engine: every
 * Group subscription this computer watches, at the automation host
 * generation it runs at (0 for a workspace that never synced). Without
 * `relay`, a generation it has not watched at changes nothing and answers
 * `needsHandover`.
 */
export type AutomationWatchGroupsParams = WorkspaceJsonObject & {
  generation: number;
  subscriptions: AutomationGroupSubscription[];
  relay?: AutomationGroupRelayRecord;
};

export type AutomationClaimNextParams = WorkspaceJsonObject & {
  nowMs?: number;
  /**
   * Serve only claims whose automation id starts with this. The Collection
   * executor drains "collection:" (ids
   * "collection:<collection id>#<automation id>").
   */
  automationIdPrefix: string;
};

export type AutomationMakeDurableParams = WorkspaceJsonObject & { claimId?: string };

export type AutomationSettleParams = WorkspaceJsonObject & {
  claimId: string;
  state: "done" | "failed";
  /** Required exactly when state is "failed". */
  error?: string;
  nowMs?: number;
};

export type AutomationRetryParams = WorkspaceJsonObject & {
  claimId: string;
  nowMs?: number;
};

export type AutomationReleaseParams = WorkspaceJsonObject & {
  claimId: string;
  nowMs?: number;
};

export type AutomationListClaimsParams = WorkspaceJsonObject & {
  automationId: string;
  /** The `next` of the page before. Omitted for the newest page. */
  before?: string;
  /** 1 to 100 claims. 20 when omitted. */
  limit?: number;
};

/** A claim by its id, or by its automation and the trigger key it claimed under. */
export type AutomationGetClaimParams = WorkspaceJsonObject &
  ({ claimId: string } | { automationId: string; key: string });

export type AutomationPruneHistoryParams = WorkspaceJsonObject & {
  /** Claims to keep past their time: the runs an unfinished Undo still names. */
  keep: string[];
  nowMs?: number;
};

/** Mirrors AutomationPressParams in crates/dohc-workspace-engine. */
export type AutomationPressParams = WorkspaceJsonObject & {
  /** The pressing window's id for the press. Send the same id again after a lost reply. */
  pressId: string;
  /** The Collection automation the button runs: "collection:<collection id>#<id>". */
  automationId: string;
  recordId: string;
  /**
   * The person who pressed. The run acts for them, so the caller must take
   * it from its own checked identity, never from a renderer.
   */
  pressedBy: string;
  by: AutomationPressActor;
  nowMs?: number;
};

/**
 * Who made a press for the person who pressed: the person, or an agent
 * acting for them, by its origin id, from a run at `depth`. The press claims
 * at that depth, and stops at once at the chain cap.
 */
export type AutomationPressActor =
  | { kind: "human" }
  | { kind: "agent"; originId: string; depth: number };

/** Mirrors AutomationRunNowParams in crates/dohc-workspace-engine. */
export type AutomationRunNowParams = WorkspaceJsonObject & {
  /** The Collection automation to run: "collection:<collection id>#<id>". */
  automationId: string;
  /** The skipped-run notice whose Run now this is. One claim per notice. */
  noticeId: string;
  nowMs?: number;
};

/** Mirrors AutomationClaimScheduleParams in crates/dohc-workspace-engine. */
export type AutomationClaimScheduleParams = WorkspaceJsonObject & {
  /** The Collection automation the schedule runs: "collection:<collection id>#<id>". */
  automationId: string;
  /** The scheduler's hash of the schedule. A new hash starts a new mark. */
  scheduleHash: string;
  /** Due times to run, each after the stored mark and at or before throughMs; at most 100. */
  run: number[];
  /** The mark's new position. A due time after the stored mark that is not in run is skipped. */
  throughMs: number;
  nowMs?: number;
};

/** A claim `automations.claimNext` serves, with its change's field facts. */
export type AutomationClaim = typeof AutomationClaimSchema.Type;

/** A claim without its field facts, as settle, retry, release, and the history answer. */
export type AutomationClaimSummary = typeof AutomationClaimSummarySchema.Type;

export type AutomationSubscribeResult =
  WorkspaceMethodResultMap[typeof WORKSPACE_METHOD.automationsSubscribe];

export type AutomationUnsubscribeResult =
  WorkspaceMethodResultMap[typeof WORKSPACE_METHOD.automationsUnsubscribe];

export type AutomationReleaseGroupsResult =
  WorkspaceMethodResultMap[typeof WORKSPACE_METHOD.automationsReleaseGroups];

export type AutomationWatchGroupsResult =
  WorkspaceMethodResultMap[typeof WORKSPACE_METHOD.automationsWatchGroups];

/** Null when no pending claim remains: the drain loop's stop condition. */
export type AutomationClaimNextResult =
  WorkspaceMethodResultMap[typeof WORKSPACE_METHOD.automationsClaimNext];

export type AutomationFailuresResult =
  WorkspaceMethodResultMap[typeof WORKSPACE_METHOD.automationsFailures];

export type AutomationGroupSkipsResult =
  WorkspaceMethodResultMap[typeof WORKSPACE_METHOD.automationsGroupSkips];

/** One page of an automation's run history, newest first, and the cursor of the next page, or null after the oldest. */
export type AutomationListClaimsResult =
  WorkspaceMethodResultMap[typeof WORKSPACE_METHOD.automationsListClaims];

/** One claim in run history, however old, or null. */
export type AutomationGetClaimResult =
  WorkspaceMethodResultMap[typeof WORKSPACE_METHOD.automationsGetClaim];

/** How many claims left run history, and whether more are past their time. */
export type AutomationPruneHistoryResult =
  WorkspaceMethodResultMap[typeof WORKSPACE_METHOD.automationsPruneHistory];

/**
 * The claim that runs a press: new, or the same person's earlier press of
 * the button on the record. `busy` is true, with no claim, while the button
 * runs on the record for someone else.
 */
export type AutomationPressResult =
  WorkspaceMethodResultMap[typeof WORKSPACE_METHOD.automationsPress];

/**
 * The claims a schedule step inserted and the mark after it. A step with no
 * due times and a mark behind the stored one changes nothing and answers
 * the stored mark.
 */
export type AutomationClaimScheduleResult =
  WorkspaceMethodResultMap[typeof WORKSPACE_METHOD.automationsClaimSchedule];

export type AutomationScheduleMarksResult =
  WorkspaceMethodResultMap[typeof WORKSPACE_METHOD.automationsScheduleMarks];

/** The notice's Run now claim: the one this call made, or the one an earlier call made. */
export type AutomationRunNowResult =
  WorkspaceMethodResultMap[typeof WORKSPACE_METHOD.automationsRunNow];

type CaptureSetAuthorParams = WorkspaceJsonObject & {
  author: AgentAuthor | null;
};

export type WorkspaceMethodParamsMap = {
  [WORKSPACE_METHOD.replicaCut]: WorkspaceJsonObject & {
    selectors: Array<{ versionId: string | null; paths: string[] }>;
    knownTextShas?: string;
    since?: { revision: number; logCursor: number; journalCursor: number } | null;
    incarnation: string;
    position?: { revision: number; logCursor: number; journalCursor: number } | null;
    cursor?: { path: string; objectId: string; versionId: string; removed?: number } | null;
  };
  [WORKSPACE_METHOD.open]: WorkspaceOpenParams;
  [WORKSPACE_METHOD.close]: WorkspaceEmptyParams;
  [WORKSPACE_METHOD.conflictsList]: ConflictListParams;
  [WORKSPACE_METHOD.conflictsOpen]: ConflictOpenParams;
  [WORKSPACE_METHOD.conflictsResolve]: ConflictResolveParams;
  [WORKSPACE_METHOD.collectionsList]: CollectionListParams;
  [WORKSPACE_METHOD.collectionsListPendingAdoptions]: CollectionPendingAdoptionsParams;
  [WORKSPACE_METHOD.collectionsGet]: CollectionGetParams;
  [WORKSPACE_METHOD.collectionsQuery]: CollectionQueryParams;
  [WORKSPACE_METHOD.collectionsGetRecord]: CollectionGetRecordParams;
  [WORKSPACE_METHOD.searchQueryPage]: SearchQueryPageParams;
  [WORKSPACE_METHOD.searchQueryChatMessagesGranular]: SearchQueryChatMessagesGranularParams;
  [WORKSPACE_METHOD.watcherStatus]: WorkspaceEmptyParams;
  [WORKSPACE_METHOD.captureClearRecovery]: WorkspaceJsonObject & { momentId: string };
  [WORKSPACE_METHOD.captureImportRecovery]: CaptureRecoveryImportParams;
  [WORKSPACE_METHOD.privateDraftBinding]: WorkspaceEmptyParams;
  [WORKSPACE_METHOD.privateDrafts]: WorkspaceJsonObject & { proof: string | null };
  [WORKSPACE_METHOD.preparePrivateDraft]: WorkspaceJsonObject & {
    proof: string;
    id: string;
    destination: string;
  };
  [WORKSPACE_METHOD.finishPrivateDraft]: WorkspaceJsonObject & {
    proof: string;
    ticket: string;
    commit: boolean;
  };
  [WORKSPACE_METHOD.discardPrivateDraft]: WorkspaceJsonObject & { proof: string; id: string };
  [WORKSPACE_METHOD.keptCopiesList]: WorkspaceEmptyParams;
  [WORKSPACE_METHOD.keptCopiesSave]: WorkspaceJsonObject & { id: number };
  [WORKSPACE_METHOD.heldNoteChange]: HeldNoteChangeInput;
  [WORKSPACE_METHOD.retainedCopiesList]: WorkspaceEmptyParams;
  /**
   * At most 100 listed copies. A program that still has one open may lose
   * what it writes next, so the caller accepts that risk explicitly.
   */
  [WORKSPACE_METHOD.retainedCopiesDelete]: WorkspaceJsonObject & {
    copies: { id: number; revision: number }[];
    acceptLateWriteRisk: true;
  };
  [WORKSPACE_METHOD.captureFlush]: WorkspaceEmptyParams;
  [WORKSPACE_METHOD.captureReconcile]: WorkspaceEmptyParams;
  [WORKSPACE_METHOD.captureRetry]: WorkspaceEmptyParams;
  [WORKSPACE_METHOD.captureRetryHeld]: WorkspaceJsonObject & { path: string };
  [WORKSPACE_METHOD.captureOutsideChanges]: WorkspaceEmptyParams;
  [WORKSPACE_METHOD.captureSetAuthor]: CaptureSetAuthorParams;
  [WORKSPACE_METHOD.captureHold]: WorkspaceJsonObject & { operationId?: string };
  [WORKSPACE_METHOD.captureRenew]: WorkspaceJsonObject & { holdId: string };
  [WORKSPACE_METHOD.captureRelease]: WorkspaceJsonObject & { holdId: string };
  [WORKSPACE_METHOD.captureDuplicateFile]: WorkspaceJsonObject & {
    holdId: string;
    fromPath: string;
    toPath: string;
    author?: WriteAuthor;
  };
  [WORKSPACE_METHOD.captureMoveFile]: WorkspaceJsonObject & {
    holdId: string;
    fromPath: string;
    toPath: string;
  };
  /**
   * `temporary` is the `.dohc-write-<id>.tmp` name beside `path` that the write goes through.
   * `sha256` names content the engine holds, for a file too large for one message.
   * Either form can keep the original under `keepAs`. Its digest and
   * `diskIdentity` (decimal device:inode from the move receipt) must match.
   * On a second move, `moveReceiptId` identifies the pending desktop receipt
   * where the engine records the staged file's identity before moving it.
   * Two nulls require an empty name for stored content.
   */
  [WORKSPACE_METHOD.filesReplace]: WorkspaceJsonObject & {
    path: string;
    temporary: string;
  } & (
      | { bytesBase64: string }
      | { sha256: string; diskSha256: null; keepAs: null }
      | (({ bytesBase64: string } | { sha256: string }) & {
          diskSha256: string;
          diskIdentity: string;
          moveReceiptId?: string;
          keepAs: string;
        })
    );
  [WORKSPACE_METHOD.filesObserveRename]: WorkspaceJsonObject & { path: string; versionId: string };
  [WORKSPACE_METHOD.secretsPlacePull]: WorkspaceJsonObject & {
    path: string;
    versionId: string;
    delete: boolean;
    observed: string | null;
    copyId?: string;
  };
  /** `diskSha256` is the file's digest the caller approved, or null for no file. */
  [WORKSPACE_METHOD.filesMaterializeHeads]: WorkspaceJsonObject & {
    files: {
      path: string;
      diskSha256: string | null;
      /** Bind a pull to the version and ordinary head inspected by the desktop. */
      pull?: {
        versionId: string;
        target: string;
        keepOriginal: boolean;
        /** Only a non-secret digest goes to the placement writer. */
        draftStamp?: string;
        /** Keep an oversized or multiply linked original under its move receipt. */
        moveOriginal?: { diskIdentity: string; keepAs: string };
      };
    }[];
  };
  [WORKSPACE_METHOD.filesLarge]: WorkspaceEmptyParams;
  [WORKSPACE_METHOD.filesLargeSync]: WorkspaceJsonObject & { references: string[] };
  /** `upgrade` says the person agreed that an older dohc can't open this workspace any more. */
  [WORKSPACE_METHOD.filesTrackLarge]: WorkspaceJsonObject & {
    path: string;
    upgrade?: boolean;
    author?: WriteAuthor;
  };
  [WORKSPACE_METHOD.automationsSubscribe]: AutomationSubscribeParams;
  [WORKSPACE_METHOD.automationsUnsubscribe]: AutomationUnsubscribeParams;
  [WORKSPACE_METHOD.automationsReleaseGroups]: WorkspaceEmptyParams;
  [WORKSPACE_METHOD.automationsWatchGroups]: AutomationWatchGroupsParams;
  [WORKSPACE_METHOD.automationsClaimNext]: AutomationClaimNextParams;
  [WORKSPACE_METHOD.automationsFailures]: WorkspaceEmptyParams;
  [WORKSPACE_METHOD.automationsGroupSkips]: WorkspaceEmptyParams;
  [WORKSPACE_METHOD.automationsListClaims]: AutomationListClaimsParams;
  [WORKSPACE_METHOD.automationsGetClaim]: AutomationGetClaimParams;
  [WORKSPACE_METHOD.automationsPruneHistory]: AutomationPruneHistoryParams;
  [WORKSPACE_METHOD.automationsMakeDurable]: AutomationMakeDurableParams;
  [WORKSPACE_METHOD.automationsSettle]: AutomationSettleParams;
  [WORKSPACE_METHOD.automationsRetry]: AutomationRetryParams;
  [WORKSPACE_METHOD.automationsRelease]: AutomationReleaseParams;
  [WORKSPACE_METHOD.automationsPress]: AutomationPressParams;
  [WORKSPACE_METHOD.automationsClaimSchedule]: AutomationClaimScheduleParams;
  [WORKSPACE_METHOD.automationsScheduleMarks]: WorkspaceEmptyParams;
  [WORKSPACE_METHOD.syncRemoteChanges]: WorkspaceJsonObject & {
    since?: number;
    paths?: string[];
  };
  [WORKSPACE_METHOD.syncCollectionsWaiting]: WorkspaceEmptyParams;
  [WORKSPACE_METHOD.syncFirstExportsHeldOpen]: WorkspaceEmptyParams;
  [WORKSPACE_METHOD.ydocHeldChange]: WorkspaceJsonObject & { path: string };
  [WORKSPACE_METHOD.ydocTakeOutsideChange]: WorkspaceJsonObject & { path: string };
  [WORKSPACE_METHOD.automationsRunNow]: AutomationRunNowParams;
};

type CollectionMethodResultMap = {
  [WORKSPACE_METHOD.collectionsList]: CollectionListPage;
  [WORKSPACE_METHOD.collectionsListPendingAdoptions]: CollectionPendingAdoptionsPage;
  [WORKSPACE_METHOD.collectionsGet]: CollectionGetResult;
  [WORKSPACE_METHOD.collectionsQuery]: CollectionQueryResult;
  [WORKSPACE_METHOD.collectionsGetRecord]: CollectionGetRecordResult;
};

export type WorkspaceMethodResultMap = {
  [M in WorkspaceMethod]: M extends keyof CollectionMethodResultMap
    ? CollectionMethodResultMap[M]
    : (typeof WorkspaceResultSchemas)[M]["Type"];
};

const COLLECTION_INTEGER_MARKER = "$dohcInt64";
const COLLECTION_FLOAT_MARKER = "$dohcFloat64";
const MAX_SAFE_COLLECTION_INTEGER = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_COLLECTION_INTEGER = -(1n << 63n);
const MAX_COLLECTION_INTEGER = (1n << 64n) - 1n;

function isCollectionMarkerSpelling(key: string): boolean {
  return /^\$+dohc(?:Int64|Float64)$/.test(key);
}

function unescapeCollectionMarkerKey(key: string): string | null {
  return key.startsWith("$$") && isCollectionMarkerSpelling(key) ? key.slice(1) : null;
}

function collectionWireObject(value: JsonValue | undefined): WorkspaceJsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function singleCollectionWireEntry(value: JsonValue): [string, JsonValue | undefined] | null {
  const object = collectionWireObject(value);
  if (object === null) return null;
  const entries = Object.entries(object);
  return entries.length === 1 ? entries[0]! : null;
}

function collectionIntegerMarker(value: JsonValue): bigint | null {
  const entry = singleCollectionWireEntry(value);
  if (entry?.[0] !== COLLECTION_INTEGER_MARKER) {
    return null;
  }
  const decimal = entry[1];
  if (typeof decimal !== "string" || !/^-?(?:0|[1-9]\d*)$/.test(decimal)) {
    throw new ProtocolShapeError(
      "A collection integer marker must contain a canonical decimal string.",
    );
  }
  const integer = BigInt(decimal);
  if (integer < MIN_COLLECTION_INTEGER || integer > MAX_COLLECTION_INTEGER) {
    throw new ProtocolShapeError(
      "A collection integer marker must fit in the engine's 64-bit integer range.",
    );
  }
  if (integer >= -MAX_SAFE_COLLECTION_INTEGER && integer <= MAX_SAFE_COLLECTION_INTEGER) {
    throw new ProtocolShapeError(
      "A collection integer marker must contain an out-of-safe-range engine integer.",
    );
  }
  return integer;
}

function collectionFloatMarker(value: JsonValue): number | null {
  const entry = singleCollectionWireEntry(value);
  if (entry?.[0] !== COLLECTION_FLOAT_MARKER) {
    return null;
  }
  const decimal = entry[1];
  if (typeof decimal !== "string" || !/^-?(?:0|[1-9]\d*)$/.test(decimal)) {
    throw new ProtocolShapeError(
      "A collection float marker must contain a canonical decimal string.",
    );
  }
  const number = Number(decimal);
  if (
    !Number.isFinite(number) ||
    !Number.isInteger(number) ||
    Number.isSafeInteger(number) ||
    BigInt(number).toString() !== decimal
  ) {
    throw new ProtocolShapeError(
      "A collection float marker must contain an out-of-safe-range integral float.",
    );
  }
  return number;
}

export function decodeCollectionValue(value: JsonValue): CollectionValue {
  const entry = singleCollectionWireEntry(value);
  const unescapedKey = entry === null ? null : unescapeCollectionMarkerKey(entry[0]);
  if (entry !== null && unescapedKey !== null) {
    return { [unescapedKey]: decodeCollectionValue(entry[1]!) };
  }
  const integer = collectionIntegerMarker(value);
  if (integer !== null) return integer;
  const float = collectionFloatMarker(value);
  if (float !== null) return float;
  if (Array.isArray(value)) return value.map(decodeCollectionValue);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [key, decodeCollectionValue(child!)]),
    );
  }
  return value;
}

export function encodeCollectionValue(value: CollectionValue): JsonValue {
  if (
    typeof value === "number" &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    !Number.isSafeInteger(value)
  ) {
    return { [COLLECTION_FLOAT_MARKER]: BigInt(value).toString() };
  }
  if (typeof value === "bigint") {
    if (value < MIN_COLLECTION_INTEGER || value > MAX_COLLECTION_INTEGER) {
      throw new ProtocolShapeError(
        "A collection integer must fit in the engine's 64-bit integer range.",
      );
    }
    if (value >= -MAX_SAFE_COLLECTION_INTEGER && value <= MAX_SAFE_COLLECTION_INTEGER) {
      return Number(value);
    }
    return { [COLLECTION_INTEGER_MARKER]: value.toString() };
  }
  if (Array.isArray(value)) return value.map(encodeCollectionValue);
  if (value !== null && typeof value === "object") {
    const encoded = Object.fromEntries(
      Object.entries(value).map(([key, child]) => [key, encodeCollectionValue(child)]),
    );
    const entry = Object.entries(encoded);
    const key = entry.length === 1 ? entry[0]?.[0] : undefined;
    return key !== undefined && isCollectionMarkerSpelling(key)
      ? { [`$${key}`]: entry[0]![1] }
      : encoded;
  }
  return value;
}

export function encodeCollectionQueryParams(input: CollectionQueryParams): JsonValue {
  return {
    ...input,
    ...(input.filter !== undefined
      ? {
          filter: {
            ...input.filter,
            value: encodeCollectionValue(input.filter.value),
          },
        }
      : {}),
    ...(input.cursor !== undefined
      ? {
          cursor: {
            ...input.cursor,
            sortValues: input.cursor.sortValues.map((value) => ({
              ...value,
              value: encodeCollectionValue(value.value),
            })),
          },
        }
      : {}),
  } as unknown as JsonValue;
}

export type CollectionBlobResult = typeof CollectionBlobResultSchema.Type;

export function collectionResultExpectsBlob(value: JsonValue): boolean {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    value.collectionJson === null
  );
}

const NullableString = Schema.NullOr(Schema.String);
const NullableInt = Schema.NullOr(Schema.Int);
const JsonObjectSchema = Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown));
const OptionalIntFromNullable = Schema.optional(Schema.NullOr(Schema.Int)).pipe(
  Schema.decodeTo(Schema.optionalKey(Schema.Int), {
    decode: SchemaGetter.transformOptional(
      Option.filter((value): value is number => value != null),
    ),
    encode: SchemaGetter.passthrough(),
  }),
);

const ConflictSnapshotSchema = mutableStruct({
  workspaceId: Schema.String,
  versionId: Schema.String,
  objectId: Schema.String,
  path: Schema.String,
  /**
   * `null` when the daemon withheld the body, beside the `inbandLimitBytes`
   * that says so. `conflicts.resolve` withholds every over-cap side to keep
   * its answer in one control frame; `conflicts.list` withholds the sides of
   * a row past the conflict row frame cap. Either way `blobSha256` names the
   * body, and the adapter hydrates it through `versionedText.readBlob`.
   */
  text: Schema.NullOr(Schema.String),
  inbandLimitBytes: OptionalIntFromNullable,
  contentKind: Schema.Literal("text"),
  sha256: Schema.String,
  byteLength: Schema.Int,
  blobSha256: Schema.String,
  updatedAtMs: Schema.Int,
  latestMomentId: Schema.String,
  metadataOrigin: Schema.String,
  metadataSummary: NullableString,
  metadataCorrelationId: NullableString,
});

const ConflictFileStateSchema = mutableStruct({
  path: Schema.String,
  contentKind: Schema.Literals(["text", "binary"]),
  snapshot: Schema.NullOr(ConflictSnapshotSchema),
  binarySha256: NullableString,
  binaryByteLength: NullableInt,
  binaryObjectId: NullableString,
  binaryLatestMomentId: NullableString,
  metadataSummary: NullableString,
  metadataCorrelationId: NullableString,
});

const ConflictWaitingVersionSchema = mutableStruct({
  code: Schema.Literal("resolve-existing-conflict"),
  objectId: Schema.NonEmptyString,
  originId: Schema.NonEmptyString,
  originSeq: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

const ConflictRecordSchema = mutableStruct({
  id: Schema.String,
  workspaceId: Schema.String,
  path: Schema.String,
  targetVersionId: Schema.String,
  sourceVersionId: Schema.String,
  createdAtMs: Schema.Int,
  updatedAtMs: Schema.Int,
  status: Schema.Literals(["open", "resolved"]),
  chosenFrom: Schema.Literals(["current", "incoming", "merged"]),
  resolution: Schema.NullOr(
    Schema.Literals(["kept-current", "applied-incoming", "applied-merged"]),
  ),
  metadata: mutableStruct({
    origin: Schema.String,
    summary: NullableString,
    correlationId: NullableString,
  }),
  base: ConflictFileStateSchema,
  current: ConflictFileStateSchema,
  incoming: ConflictFileStateSchema,
  /** Listings carry it; resolve answers do not. */
  waitingVersion: Schema.optionalKey(Schema.NullOr(ConflictWaitingVersionSchema)),
  review: Schema.optionalKey(Schema.NullOr(mutableStruct({ id: Schema.NonEmptyString }))),
});

const ReplicatedConflictResultSchema = Schema.Union([
  mutableStruct({
    replicated: Schema.Literal(true),
    status: Schema.Literal("applied"),
    conflictId: Schema.String,
    inserted: Schema.NullOr(Schema.Boolean),
    matched: Schema.Boolean,
  }),
  mutableStruct({
    replicated: Schema.Literal(true),
    status: Schema.Literal("skipped"),
  }),
  mutableStruct({
    replicated: Schema.Literal(true),
    status: Schema.Literal("crashed"),
    committed: Schema.Boolean,
  }),
]);

const CollectionSchemaReasonSchema = mutableStruct({
  code: Schema.Literals(COLLECTION_SCHEMA_REASON_CODES),
  path: Schema.String,
});

const CollectionFieldDefinitionSchema = Schema.Union([
  mutableStruct({
    name: Schema.String,
    type: Schema.Literals(["text", "number", "checkbox", "date", "person", "url", "button"]),
  }),
  mutableStruct({
    name: Schema.String,
    type: Schema.Literals(["select", "multi-select"]),
    options: Schema.mutable(Schema.Array(Schema.String)),
    colors: Schema.optionalKey(
      Schema.Record(Schema.String, Schema.mutableKey(Schema.Literals(OPTION_COLORS))),
    ),
  }),
  mutableStruct({
    name: Schema.String,
    type: Schema.Literal("relation"),
    collection: Schema.String,
    many: Schema.Boolean,
  }),
]);

const CollectionSchemaSchema = mutableStruct({
  name: NullableString,
  description: NullableString,
  icon: Schema.optionalKey(Schema.String),
  fields: Schema.mutable(Schema.Array(CollectionFieldDefinitionSchema)),
  views: Schema.mutable(
    Schema.Array(
      mutableStruct({
        name: Schema.String,
        kind: Schema.Literals(["table", "board", "calendar"]),
        groupBy: NullableString,
        sort: Schema.mutable(
          Schema.Array(
            mutableStruct({
              field: Schema.String,
              direction: Schema.Literals(["asc", "desc"]),
            }),
          ),
        ),
        visibleFields: Schema.NullOr(Schema.mutable(Schema.Array(Schema.String))),
        dateField: NullableString,
      }),
    ),
  ),
});

const CollectionSummarySchema = mutableStruct({
  path: Schema.String,
  objectId: Schema.String,
  status: Schema.Literals(["valid", "degraded"]),
  reasons: Schema.mutable(Schema.Array(CollectionSchemaReasonSchema)),
  omittedReasons: Schema.optionalKey(Schema.Int),
});

const CollectionDetailsSchema = mutableStruct({
  path: Schema.String,
  objectId: Schema.String,
  status: Schema.Literals(["valid", "degraded"]),
  reasons: Schema.mutable(Schema.Array(CollectionSchemaReasonSchema)),
  schema: CollectionSchemaSchema,
  recordCount: Schema.Int,
});

const CollectionFieldValueReasonSchema = mutableStruct({
  code: Schema.Literals(FIELD_VALUE_REASON_CODES),
  path: Schema.String,
});

const CollectionIndexedValueValidationSchema = Schema.Union([
  mutableStruct({ status: Schema.Literal("valid") }),
  mutableStruct({
    status: Schema.Literal("flagged"),
    reason: CollectionFieldValueReasonSchema,
  }),
  mutableStruct({ status: Schema.Literal("untyped") }),
]);

const CollectionRecordSchema = mutableStruct({
  id: Schema.String,
  path: Schema.String,
  conflicted: Schema.Boolean,
  values: Schema.mutable(
    Schema.Array(
      mutableStruct({
        field: Schema.String,
        value: Schema.MutableJson,
        validation: CollectionIndexedValueValidationSchema,
        resolvedRelations: Schema.mutable(
          Schema.Array(
            mutableStruct({
              recordId: Schema.String,
              label: Schema.String,
            }),
          ),
        ),
      }),
    ),
  ),
});

const CollectionListPageSchema = mutableStruct({
  collections: Schema.mutable(Schema.Array(CollectionSummarySchema)),
  nextCursor: NullableString,
});

const CollectionQueryCursorSchema = mutableStruct({
  sortValues: Schema.mutable(
    Schema.Array(
      mutableStruct({
        present: Schema.Boolean,
        value: Schema.MutableJson,
      }),
    ),
  ),
  recordPath: Schema.String,
  recordId: Schema.String,
});

const CollectionPendingAdoptionCursorSchema = mutableStruct({
  filePath: Schema.String,
  recordId: Schema.String,
});

const CollectionPendingAdoptionsPageSchema = mutableStruct({
  adoptions: Schema.mutable(
    Schema.Array(
      mutableStruct({
        versionId: Schema.String,
        recordId: Schema.String,
        collectionPath: Schema.String,
        filePath: Schema.String,
        objectId: Schema.String,
      }),
    ),
  ),
  nextCursor: Schema.NullOr(CollectionPendingAdoptionCursorSchema),
});

const CollectionBlobResultSchema = mutableStruct({
  collectionJson: Schema.Null,
  blobSha256: Schema.String,
  byteLength: Schema.Int,
  inbandLimitBytes: Schema.Int,
});

const CollectionQueryResultSchema = mutableStruct({
  collection: CollectionSummarySchema,
  records: Schema.mutable(Schema.Array(CollectionRecordSchema)),
  groups: Schema.NullOr(
    Schema.mutable(
      Schema.Array(
        mutableStruct({
          value: Schema.MutableJson,
          records: Schema.mutable(Schema.Array(CollectionRecordSchema)),
        }),
      ),
    ),
  ),
  nextCursor: Schema.NullOr(CollectionQueryCursorSchema),
});

const CollectionGetRecordResultSchema = mutableStruct({
  collection: CollectionSummarySchema,
  record: CollectionRecordSchema,
  history: Schema.mutable(
    Schema.Array(
      mutableStruct({
        historyId: Schema.Int,
        field: Schema.String,
        previous: mutableStruct({
          present: Schema.Boolean,
          value: Schema.MutableJson,
        }),
        next: mutableStruct({
          present: Schema.Boolean,
          value: Schema.MutableJson,
        }),
        authorOriginId: NullableString,
        actorKind: Schema.NullOr(Schema.Literals(["human", "agent", "automation"])),
        onBehalfOf: NullableString,
        depth: Schema.NullOr(Schema.Int),
        recordedAtMs: Schema.Int,
        automationRun: Schema.NullOr(
          mutableStruct({
            claimId: Schema.String,
            automationName: Schema.String,
          }),
        ),
        linkAuthor: Schema.NullOr(
          mutableStruct({
            kind: Schema.Literal("link"),
            grantId: Schema.String,
            grantGeneration: Schema.Int,
            publicPrincipalId: Schema.String,
          }),
        ),
      }),
    ),
  ),
  nextBeforeHistoryId: NullableInt,
});

const SearchResultSchema = mutableStruct({
  surface: Schema.Literals(["file", "chat"]),
  path: Schema.String,
  title: Schema.String,
  line: Schema.Int,
  preview: Schema.String,
  matchStart: Schema.Int,
  matchEnd: Schema.Int,
  threadId: NullableString,
  objectId: NullableString,
});

const SearchQueryPageResultSchema = mutableStruct({
  results: Schema.mutable(Schema.Array(SearchResultSchema)),
  nextCursor: Schema.NullOr(Schema.NonEmptyString),
  versionId: Schema.NonEmptyString,
  restartRequired: Schema.Boolean,
});

const GranularChatMessageSearchResponseSchema = mutableStruct({
  results: Schema.mutable(
    Schema.Array(
      mutableStruct({
        threadId: Schema.NonEmptyString,
        messageId: Schema.NullOr(Schema.NonEmptyString),
        text: Schema.String,
      }),
    ),
  ),
  saturated: Schema.Boolean,
});

const CaptureFileHoldSchema = mutableStruct({
  workspaceId: Schema.NonEmptyString,
  sourceVersionId: Schema.NonEmptyString,
  objectId: Schema.NonEmptyString,
  path: Schema.NonEmptyString,
  observedSha256: Schema.NonEmptyString,
  observedSize: Schema.Int,
  reason: Schema.Literal("ydoc-resolution-not-representable"),
  observedAtMs: Schema.Int,
  attemptCount: Schema.Int,
  retryRequested: Schema.Boolean,
});

const NonNegativeIntSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

// Its bytes are in neither the note nor History. It ends when the file
// matches what dohc recorded again, when its copy is kept, or when the note
// stops being live.
const OutsideChangeSchema = mutableStruct({
  path: Schema.NonEmptyString,
  observedSha256: Schema.NonEmptyString,
  observedSize: NonNegativeIntSchema,
  firstObservedAtMs: Schema.Int,
  observedAtMs: Schema.Int,
});

const RetainedCopiesSummarySchema = mutableStruct({
  count: NonNegativeIntSchema,
  bytes: NonNegativeIntSchema,
});

const CaptureFlushResultSchema = mutableStruct({
  deferredWrites: Schema.mutable(Schema.Array(Schema.NonEmptyString)),
  heldFiles: Schema.mutable(Schema.Array(CaptureFileHoldSchema)),
  settled: Schema.Boolean,
  running: Schema.Boolean,
  degraded: Schema.Boolean,
});

const automationClaimFields = {
  /** The claim whose automation write triggered this run, when present. */
  parentClaimId: Schema.optionalKey(Schema.NonEmptyString),
  claimId: Schema.NonEmptyString,
  automationId: Schema.NonEmptyString,
  /**
   * The change that inserted the claim. A field change keys on its
   * replication coordinate or, on a never-synced lineage, on the
   * device-local history row id. An added or removed record keys on the
   * moment that moved its file into or out of the Collection. A message, a
   * press, and a due time key on text: "message:<message id>",
   * "press:<press id>", "schedule:<due ms>". Exactly one of the four shapes.
   */
  trigger: Schema.Union([
    mutableStruct({ originId: Schema.NonEmptyString, originSeq: Schema.Int }),
    mutableStruct({ historyId: Schema.Int }),
    mutableStruct({ momentOrder: Schema.Int }),
    mutableStruct({ key: Schema.NonEmptyString }),
  ]),
  /** The record the claim runs on; null for a message or a schedule. */
  recordId: Schema.NullOr(Schema.NonEmptyString),
  /**
   * The Collection the changed record was in. A claim that names its
   * automation, a press, a due time, a Run now, or a Group message, has none.
   */
  collectionPath: Schema.NullOr(Schema.NonEmptyString),
  depth: Schema.Int,
  state: Schema.Literals(["pending", "running", "done", "failed"]),
  /**
   * How many times claimNext served the claim, across every run. A retried
   * claim that crashes has no requeue left and fails as reclaim-exhausted.
   */
  attempts: Schema.Int,
  /**
   * 1, plus one per automations.retry; a crash requeue keeps it. Executors
   * key each write on "<claimId>/<run>/<write ordinal>", so a requeued run
   * repeats its writes under the same keys and a retried run writes anew.
   */
  run: Schema.Int,
  createdAtMs: Schema.Int,
  updatedAtMs: Schema.Int,
  error: Schema.optionalKey(Schema.String),
};

/**
 * A person the owner shared with, or an Edit share link, that the relay
 * accepted a live-shared record's change from. A link is its grant, never a
 * person's account.
 */
const SharedChangeAuthorSchema = Schema.Union([NamedAuthorSchema, LinkAuthorSchema]);
export type SharedChangeAuthor = typeof SharedChangeAuthorSchema.Type;

/**
 * The change a claim runs for and who made it, named as record history
 * names them. Each author field is null when the write did not declare it.
 * `sharedAuthor` names who the relay accepted a live-shared change from,
 * when that was a person the owner shared with or an Edit share link.
 */
const automationChangeFields = {
  kind: Schema.Literals(["added", "changed", "removed", "message", "button", "schedule"]),
  authorOriginId: NullableString,
  actorKind: Schema.NullOr(Schema.Literals(["human", "agent", "automation"])),
  /**
   * The person the change was made by or for: who pressed a button, who
   * wrote a message, or who made a record change or had an agent or
   * automation make it. For a live-shared change, the person the relay
   * accepted it from; an Edit share link names no one.
   */
  onBehalfOf: NullableString,
  sharedAuthor: Schema.NullOr(SharedChangeAuthorSchema),
  /** The relay's live journal cursor of the frame a live-shared change came in; null for any other change. */
  liveCursor: NullableInt,
};

/**
 * One side of a changed field, null where the field was absent. A present
 * value travels wrapped as { value }, so a field whose value is null, or an
 * object shaped like the truncation marker, stays distinct from both. A
 * value over 8 KiB of JSON, nested deeper than 16 levels, or past the
 * claim's 64 KiB budget travels as { truncated: true, bytes } instead; the
 * whole value is in the history row the fact names.
 */
const AutomationFactValueSchema = Schema.NullOr(
  Schema.Union([
    mutableStruct({ value: Schema.MutableJson }),
    mutableStruct({ truncated: Schema.Literal(true), bytes: Schema.Int }),
  ]),
);

const AutomationClaimSummarySchema = mutableStruct({
  ...automationClaimFields,
  change: mutableStruct(automationChangeFields),
});

const automationFactFields = {
  /**
   * The fields in field-name order. A changed record lists its changed
   * fields with the history row that recorded each. An added record lists
   * its values as next, a removed record its last values as previous;
   * neither has a history row.
   */
  fields: Schema.mutable(
    Schema.Array(
      mutableStruct({
        field: Schema.String,
        historyId: NullableInt,
        previous: AutomationFactValueSchema,
        next: AutomationFactValueSchema,
      }),
    ),
  ),
  /** Changed fields whose names alone did not fit; read the history. */
  fieldsOmitted: Schema.Int,
};

/**
 * The message a message claim runs for. Mirrors claim_message in
 * crates/dohc-engine-domain: the body travels whole, or as { truncated:
 * true, bytes } past the claim's budget, to read through chats.messages.get.
 * The parent, owner name, and user id are present only when set.
 */
const AutomationClaimMessageSchema = mutableStruct({
  id: Schema.NonEmptyString,
  threadId: Schema.NonEmptyString,
  groupId: Schema.NonEmptyString,
  lane: Schema.Literals(["posts", "chat"]),
  authorKind: Schema.Literals(["human", "agent", "automation"]),
  authorDisplayName: Schema.String,
  createdAtMs: Schema.Int,
  body: Schema.Union([
    Schema.String,
    mutableStruct({ truncated: Schema.Literal(true), bytes: Schema.Int }),
  ]),
  parentMessageId: Schema.optionalKey(Schema.NonEmptyString),
  authorOwnerDisplayName: Schema.optionalKey(Schema.String),
  authorUserId: Schema.optionalKey(Schema.NonEmptyString),
});

const AutomationClaimSchema = mutableStruct({
  ...automationClaimFields,
  change: Schema.Union([
    mutableStruct({
      ...automationChangeFields,
      kind: Schema.Literals(["added", "changed", "removed", "button", "schedule"]),
      ...automationFactFields,
    }),
    // A message claim always carries its message.
    mutableStruct({
      ...automationChangeFields,
      kind: Schema.Literal("message"),
      ...automationFactFields,
      message: AutomationClaimMessageSchema,
    }),
  ]),
});

/**
 * Mirrors automation_group_handover_json in crates/dohc-workspace-engine.
 * The desktop passes it through the relay to the next host unchanged.
 */
const AutomationGroupHandoverSchema = mutableStruct({
  floorMs: Schema.Int,
  automations: Schema.mutable(
    Schema.Array(
      mutableStruct({
        automationId: Schema.NonEmptyString,
        sinceMs: Schema.Int,
        decided: Schema.mutable(
          Schema.Array(
            mutableStruct({ messageId: Schema.NonEmptyString, createdAtMs: Schema.Int }),
          ),
        ),
      }),
    ),
  ),
});

const AutomationScheduleMarkSchema = mutableStruct({
  automationId: Schema.NonEmptyString,
  scheduleHash: Schema.NonEmptyString,
  /** Every due time at or before this was claimed or skipped. */
  throughMs: Schema.Int,
});

const WorkspaceResultSchemas = {
  [WORKSPACE_METHOD.replicaCut]: mutableStruct({
    workspaceId: Schema.String,
    revision: Schema.Int,
    logCursor: Schema.Int,
    journalCursor: Schema.Int,
    files: Schema.mutable(
      Schema.Array(
        mutableStruct({
          versionId: Schema.String,
          objectId: Schema.String,
          path: Schema.String,
          contentKind: Schema.Literals(["text", "binary"]),
          sha256: Schema.String,
          byteLength: Schema.Int,
          lineageClaimId: NullableString,
          restoreGeneration: NullableInt,
        }),
      ),
    ),
    texts: Schema.mutable(
      Schema.Array(mutableStruct({ sha256: Schema.String, text: Schema.String })),
    ),
    moved: Schema.Boolean,
    delta: Schema.Boolean,
    removed: Schema.mutable(
      Schema.Array(mutableStruct({ versionId: Schema.String, objectId: Schema.String })),
    ),
    nextCursor: Schema.NullOr(
      mutableStruct({
        path: Schema.String,
        objectId: Schema.String,
        versionId: Schema.String,
        removed: Schema.optional(Schema.Int),
      }),
    ),
    refusedFiles: Schema.mutable(
      Schema.Array(
        mutableStruct({
          path: Schema.String,
          objectId: Schema.String,
          versionId: Schema.String,
          sha256: Schema.String,
          reason: Schema.Literal("text-frame-limit"),
        }),
      ),
    ),
  }),
  // An open that writes says whether `.dohc/local` is ready for this
  // computer's state; a read-only open prepares nothing and leaves it out.
  [WORKSPACE_METHOD.open]: mutableStruct({
    workspace: Schema.String,
    localStateReady: Schema.optionalKey(Schema.Boolean),
  }),
  [WORKSPACE_METHOD.close]: mutableStruct({ closed: Schema.Boolean }),
  [WORKSPACE_METHOD.conflictsList]: mutableStruct({
    conflicts: Schema.mutable(Schema.Array(ConflictRecordSchema)),
    nextAfterConflictId: NullableString,
  }),
  [WORKSPACE_METHOD.conflictsOpen]: Schema.Union([
    mutableStruct({ inserted: Schema.Boolean }),
    ReplicatedConflictResultSchema,
  ]),
  [WORKSPACE_METHOD.conflictsResolve]: Schema.Union([
    mutableStruct({
      conflict: ConflictRecordSchema,
      placed: Schema.Boolean,
      write: Schema.NullOr(JsonObjectSchema),
      delete: Schema.NullOr(JsonObjectSchema),
    }),
    ReplicatedConflictResultSchema,
  ]),
  [WORKSPACE_METHOD.collectionsList]: CollectionListPageSchema,
  [WORKSPACE_METHOD.collectionsListPendingAdoptions]: CollectionPendingAdoptionsPageSchema,
  [WORKSPACE_METHOD.collectionsGet]: CollectionDetailsSchema,
  [WORKSPACE_METHOD.collectionsQuery]: CollectionQueryResultSchema,
  [WORKSPACE_METHOD.collectionsGetRecord]: CollectionGetRecordResultSchema,
  [WORKSPACE_METHOD.searchQueryPage]: SearchQueryPageResultSchema,
  [WORKSPACE_METHOD.searchQueryChatMessagesGranular]: GranularChatMessageSearchResponseSchema,
  [WORKSPACE_METHOD.watcherStatus]: mutableStruct({
    // Outside writes waiting for the open document to release its lease.
    deferredWrites: Schema.mutable(Schema.Array(Schema.NonEmptyString)),
    heldFiles: Schema.mutable(Schema.Array(CaptureFileHoldSchema)),
    outsideChanges: Schema.mutable(Schema.Array(OutsideChangeSchema)),
    // Files over the size History keeps, which still has an older version.
    outgrownFiles: Schema.mutable(Schema.Array(Schema.NonEmptyString)),
    // Files History has that this computer's folder can't hold, by reason.
    setAsideFiles: Schema.mutable(
      Schema.Array(
        mutableStruct({
          reason: Schema.Literals(["name", "rules", "storage", "waiting"]),
          count: NonNegativeIntSchema,
          paths: Schema.mutable(Schema.Array(Schema.NonEmptyString)),
        }),
      ),
    ),
    running: Schema.Boolean,
    degraded: Schema.Boolean,
    terminal: Schema.Boolean,
    phase: Schema.Literals(["starting", "importing", "ready", "degraded"]),
    // A write in this workspace found a filesystem with no rename that
    // refuses to replace (FAT, exFAT, some SMB and FUSE mounts). Writes still
    // happen, but a file another program changes at that moment can be lost.
    noAtomicPlacement: Schema.Boolean,
    recoveryUnavailable: Schema.Boolean,
    // False until capture has loaded the secret key, failed to, or finished
    // a clean pass since the engine opened the workspace.
    secretKeyChecked: Schema.Boolean,
    // Why protected files such as `.env` can't be captured, such as
    // `volume-shares-new-files` or `key-missing`. Absent while the key is fine.
    secretKeyUnavailable: Schema.optionalKey(Schema.NonEmptyString),
    keptFiles: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
    // Old versions of files kept on a drive that cannot tell dohc whether a
    // program still has one open. dohc never deletes them itself.
    retainedCopies: RetainedCopiesSummarySchema,
    captureRecoveries: Schema.mutable(
      Schema.Array(
        mutableStruct({
          momentId: Schema.NonEmptyString,
          versionId: Schema.NonEmptyString,
          objectId: Schema.NonEmptyString,
          path: Schema.NonEmptyString,
          captureMomentId: Schema.NonEmptyString,
          deleted: Schema.Boolean,
        }),
      ),
    ),
    // Text a merged change from elsewhere removed unseen, kept on this
    // computer until its notice is dismissed. Each carries the text's start and its
    // whole length; the History change holds all of it.
    mergeRemovals: Schema.mutable(
      Schema.Array(
        mutableStruct({
          momentId: Schema.NonEmptyString,
          versionId: Schema.NonEmptyString,
          objectId: Schema.NonEmptyString,
          path: Schema.NonEmptyString,
          quote: Schema.NonEmptyString,
          length: Schema.Int,
          authorKnown: Schema.Boolean,
        }),
      ),
    ),
  }),
  [WORKSPACE_METHOD.captureClearRecovery]: mutableStruct({ cleared: Schema.Boolean }),
  [WORKSPACE_METHOD.captureImportRecovery]: mutableStruct({
    committed: Schema.Literal(true),
    outcome: Schema.Literals(["replayed", "imported", "covered"]),
    momentId: Schema.NullOr(Schema.String),
  }),
  [WORKSPACE_METHOD.privateDraftBinding]: mutableStruct({ binding: Schema.NonEmptyString }),
  [WORKSPACE_METHOD.privateDrafts]: mutableStruct({
    drafts: Schema.mutable(
      Schema.Array(
        mutableStruct({
          id: Schema.NonEmptyString,
          path: Schema.NonEmptyString,
          keptAtMs: Schema.Int,
          bytes: Schema.Int,
        }),
      ),
    ),
    blocked: Schema.Boolean,
  }),
  [WORKSPACE_METHOD.preparePrivateDraft]: mutableStruct({ ticket: Schema.NonEmptyString }),
  [WORKSPACE_METHOD.finishPrivateDraft]: mutableStruct({ done: Schema.Literal(true) }),
  [WORKSPACE_METHOD.discardPrivateDraft]: mutableStruct({ done: Schema.Literal(true) }),
  [WORKSPACE_METHOD.keptCopiesList]: mutableStruct({
    keptCopies: Schema.mutable(
      Schema.Array(
        mutableStruct({
          id: Schema.Int,
          path: Schema.NonEmptyString,
          keptAtMs: Schema.Int,
        }),
      ),
    ),
    more: Schema.Boolean,
  }),
  [WORKSPACE_METHOD.keptCopiesSave]: Schema.Union([
    mutableStruct({ status: Schema.Literal("saved"), path: Schema.NonEmptyString }),
    mutableStruct({ status: Schema.Literal("gone") }),
    mutableStruct({ status: Schema.Literal("no-valid-name") }),
  ]),
  [WORKSPACE_METHOD.heldNoteChange]: mutableStruct({
    path: Schema.NonEmptyString,
    token: Schema.NonEmptyString,
    authors: Schema.mutable(Schema.Array(Schema.Unknown)),
    held: Schema.Boolean,
    historyMomentId: Schema.NullOr(Schema.String),
  }),
  [WORKSPACE_METHOD.retainedCopiesList]: mutableStruct({
    copies: Schema.mutable(Schema.Array(mutableStruct({ id: Schema.Int, revision: Schema.Int }))),
    more: Schema.Boolean,
    total: RetainedCopiesSummarySchema,
  }),
  [WORKSPACE_METHOD.retainedCopiesDelete]: mutableStruct({
    deleted: NonNegativeIntSchema,
    skipped: NonNegativeIntSchema,
    failed: NonNegativeIntSchema,
    remaining: RetainedCopiesSummarySchema,
  }),
  [WORKSPACE_METHOD.captureFlush]: CaptureFlushResultSchema,
  [WORKSPACE_METHOD.captureReconcile]: CaptureFlushResultSchema,
  [WORKSPACE_METHOD.captureRetry]: mutableStruct({
    ...CaptureFlushResultSchema.fields,
    restarted: Schema.Boolean,
  }),
  [WORKSPACE_METHOD.captureOutsideChanges]: mutableStruct({
    outsideChanges: Schema.mutable(Schema.Array(OutsideChangeSchema)),
  }),
  [WORKSPACE_METHOD.ydocTakeOutsideChange]: mutableStruct({
    status: Schema.Literals(["taken", "unchanged", "kept"]),
    fileSha256: Schema.NullOr(Schema.NonEmptyString),
  }),
  [WORKSPACE_METHOD.captureRetryHeld]: mutableStruct({
    ...CaptureFlushResultSchema.fields,
    retried: Schema.Boolean,
  }),
  [WORKSPACE_METHOD.captureSetAuthor]: mutableStruct({
    updated: Schema.Literal(true),
  }),
  /** The hold ends `leaseMs` after it started, or after its last renewal. */
  [WORKSPACE_METHOD.captureHold]: mutableStruct({ holdId: Schema.String, leaseMs: Schema.Int }),
  /** False when the hold had already ended; every write that names it refuses. */
  [WORKSPACE_METHOD.captureRenew]: mutableStruct({ renewed: Schema.Boolean }),
  /** False when the hold had already ended, as it does when the workspace closes or its lease ran out. */
  [WORKSPACE_METHOD.captureRelease]: mutableStruct({ released: Schema.Boolean }),
  /**
   * One rename that refuses to replace, under a hold. `moved: false` says
   * why the file stayed: the destination is taken, the source is gone, or
   * this filesystem has no such rename, and the caller moves it another way.
   */
  [WORKSPACE_METHOD.captureDuplicateFile]: mutableStruct({
    path: Schema.String,
    materialized: Schema.Boolean,
  }),
  [WORKSPACE_METHOD.captureMoveFile]: Schema.Union([
    mutableStruct({ moved: Schema.Literal(true) }),
    mutableStruct({
      moved: Schema.Literal(false),
      reason: Schema.Literals(["destination-exists", "source-missing", "no-replace-unsupported"]),
    }),
  ]),
  [WORKSPACE_METHOD.filesReplace]: mutableStruct({ replaced: Schema.Literal(true) }),
  [WORKSPACE_METHOD.filesObserveRename]: mutableStruct({ checked: Schema.Literal(true) }),
  [WORKSPACE_METHOD.secretsPlacePull]: mutableStruct({
    status: Schema.Literals(["done", "changed", "keep"]),
  }),
  [WORKSPACE_METHOD.filesMaterializeHeads]: Schema.Union([
    mutableStruct({
      materialized: Schema.Literal(true),
      skippedMoves: Schema.optional(Schema.Array(Schema.String)),
    }),
    VersionBlockedSchema,
  ]),
  /** Whether this workspace keeps files over 10 MB, and those in the version on disk. */
  [WORKSPACE_METHOD.filesLarge]: mutableStruct({
    enabled: Schema.Boolean,
    limitBytes: Schema.Number,
    paths: Schema.mutable(Schema.Array(Schema.String)),
  }),
  /**
   * Files waiting on a large upload (including a draft's starting copy), and the references
   * that name a file which never reached this computer.
   */
  [WORKSPACE_METHOD.filesLargeSync]: mutableStruct({
    unsent: Schema.mutable(
      Schema.Array(
        mutableStruct({
          path: Schema.String,
          objectId: Schema.String,
          versionId: Schema.String,
          sha256: Schema.String,
          byteLength: Schema.Number,
          requiredCopy: Schema.optionalKey(
            mutableStruct({
              versionId: Schema.String,
              sha256: Schema.String,
              byteLength: Schema.Number,
            }),
          ),
        }),
      ),
    ),
    missing: Schema.mutable(
      Schema.Array(
        mutableStruct({
          reference: Schema.String,
          objectId: Schema.String,
          versionId: Schema.String,
        }),
      ),
    ),
  }),
  [WORKSPACE_METHOD.filesTrackLarge]: mutableStruct({
    objectId: Schema.String,
    byteLength: Schema.Number,
  }),
  /** True when the call inserted the pair or replaced its filter. */
  [WORKSPACE_METHOD.automationsSubscribe]: mutableStruct({
    subscribed: Schema.Boolean,
  }),
  [WORKSPACE_METHOD.automationsUnsubscribe]: mutableStruct({
    unsubscribed: Schema.Boolean,
  }),
  /**
   * The handover, and the host generation this computer last watched at:
   * the relay keeps its own record when it is newer.
   */
  [WORKSPACE_METHOD.automationsReleaseGroups]: mutableStruct({
    watchedGeneration: Schema.Int,
    handover: AutomationGroupHandoverSchema,
  }),
  /** A new host generation without its handover changes nothing. */
  [WORKSPACE_METHOD.automationsWatchGroups]: mutableStruct({
    needsHandover: Schema.Boolean,
  }),
  [WORKSPACE_METHOD.automationsClaimNext]: Schema.NullOr(AutomationClaimSchema),
  /**
   * When Group messages last started nothing here, by this computer's clock:
   * dated more than an hour ahead of it, or arriving after the coverage
   * floor passed them. Null when that never happened.
   */
  [WORKSPACE_METHOD.automationsGroupSkips]: mutableStruct({
    aheadAtMs: Schema.NullOr(Schema.Int),
    lateAtMs: Schema.NullOr(Schema.Int),
  }),
  /**
   * One automation with at least one failed claim. Mirrors AutomationFailure
   * in crates/dohc-workspace-engine: the newest failed claim, its error and
   * time, plus a generation — every failure of the automation's claims,
   * counted even across a retry, so it only grows and an acknowledgment at
   * generation N hides the owner's notice exactly until a newer failure
   * passes N.
   */
  [WORKSPACE_METHOD.automationsFailures]: mutableStruct({
    failures: Schema.mutable(
      Schema.Array(
        mutableStruct({
          automationId: Schema.NonEmptyString,
          claimId: Schema.NonEmptyString,
          /** The newest failed claim is a chain stop, which no retry runs. */
          chainStopped: Schema.Boolean,
          error: Schema.String,
          updatedAtMs: Schema.Int,
          generation: Schema.Int,
        }),
      ),
    ),
  }),
  [WORKSPACE_METHOD.automationsListClaims]: mutableStruct({
    claims: Schema.mutable(Schema.Array(AutomationClaimSummarySchema)),
    next: Schema.NullOr(Schema.NonEmptyString),
  }),
  [WORKSPACE_METHOD.automationsGetClaim]: mutableStruct({
    claim: Schema.NullOr(AutomationClaimSummarySchema),
  }),
  [WORKSPACE_METHOD.automationsPruneHistory]: mutableStruct({
    pruned: Schema.Int,
    more: Schema.Boolean,
  }),
  [WORKSPACE_METHOD.automationsMakeDurable]: mutableStruct({}),
  [WORKSPACE_METHOD.automationsSettle]: AutomationClaimSummarySchema,
  [WORKSPACE_METHOD.automationsRetry]: AutomationClaimSummarySchema,
  [WORKSPACE_METHOD.automationsRelease]: AutomationClaimSummarySchema,
  [WORKSPACE_METHOD.automationsPress]: Schema.Union([
    mutableStruct({ busy: Schema.Literal(false), claim: AutomationClaimSummarySchema }),
    mutableStruct({ busy: Schema.Literal(true), claim: Schema.Null }),
  ]),
  [WORKSPACE_METHOD.automationsClaimSchedule]: mutableStruct({
    claims: Schema.mutable(Schema.Array(AutomationClaimSummarySchema)),
    mark: AutomationScheduleMarkSchema,
  }),
  [WORKSPACE_METHOD.automationsScheduleMarks]: mutableStruct({
    marks: Schema.mutable(Schema.Array(AutomationScheduleMarkSchema)),
  }),
  /**
   * How many changes that did not originate on this computer the engine has
   * applied to the workspace. Restoring a backup can lower the count.
   * Only unrelatedSince matching the requested start proves an interval
   * safe. With paths but no start, the engine checks the current count
   * for writes already counted but still waiting to apply.
   */
  [WORKSPACE_METHOD.syncRemoteChanges]: mutableStruct({
    applied: Schema.Int,
    unrelatedSince: Schema.optionalKey(Schema.Int),
  }),
  /** Collections updates wait for an ordinary pull to commit its last page. */
  [WORKSPACE_METHOD.syncCollectionsWaiting]: mutableStruct({
    waiting: Schema.Boolean,
  }),
  /**
   * The notes whose first file record waits only for an open editing session
   * to end. The server has no file for them until the note is left.
   */
  [WORKSPACE_METHOD.syncFirstExportsHeldOpen]: mutableStruct({
    paths: Schema.mutable(Schema.Array(Schema.String)),
  }),
  /**
   * One held save: `file` is the file's text on disk, and `held` what saving
   * the waiting change would write. Past the response cap only `tooLarge`.
   * `unavailable` names why the engine can't reproduce the save's text.
   */
  [WORKSPACE_METHOD.ydocHeldChange]: mutableStruct({
    change: Schema.NullOr(
      Schema.Union([
        mutableStruct({
          path: Schema.NonEmptyString,
          file: Schema.NullOr(Schema.String),
          held: Schema.String,
        }),
        mutableStruct({ path: Schema.NonEmptyString, tooLarge: Schema.Literal(true) }),
        mutableStruct({
          path: Schema.NonEmptyString,
          unavailable: Schema.Literals(["waitingForSync", "fileUnreadable", "unsupported"]),
        }),
      ]),
    ),
  }),
  [WORKSPACE_METHOD.automationsRunNow]: mutableStruct({
    claim: AutomationClaimSummarySchema,
  }),
} as const;

function decodeWorkspaceSchema<S extends Schema.ConstraintDecoder<unknown>>(
  schema: S,
  value: JsonValue,
  label: string,
  expectObject = true,
): S["Type"] {
  if (expectObject && (value === null || typeof value !== "object" || Array.isArray(value))) {
    throw new ProtocolShapeError(`${label} must be a JSON object.`);
  }
  const decoded = Schema.decodeUnknownResult(schema, {
    onExcessProperty: "error",
  })(value);
  if (Result.isFailure(decoded)) {
    throw new ProtocolShapeError(`${label}: ${decoded.failure.message}`);
  }
  return decoded.success;
}

export function decodeCollectionBlobResult(value: JsonValue): CollectionBlobResult {
  return decodeWorkspaceSchema(CollectionBlobResultSchema, value, "blob-backed collection result");
}

function decodeCollectionRecordValues(
  record: CollectionQueryResult["records"][number],
): CollectionQueryResult["records"][number] {
  return {
    ...record,
    values: record.values.map((field) => ({
      ...field,
      value: decodeCollectionValue(field.value as JsonValue),
    })),
  };
}

function decodeCollectionQueryResultValues(result: CollectionQueryResult): CollectionQueryResult {
  return {
    ...result,
    records: result.records.map(decodeCollectionRecordValues),
    groups:
      result.groups === null
        ? null
        : result.groups.map((group) => ({
            ...group,
            value: decodeCollectionValue(group.value as JsonValue),
            records: group.records.map(decodeCollectionRecordValues),
          })),
    nextCursor:
      result.nextCursor === null
        ? null
        : {
            ...result.nextCursor,
            sortValues: result.nextCursor.sortValues.map((value) => ({
              ...value,
              value: decodeCollectionValue(value.value as JsonValue),
            })),
          },
  };
}

function decodeCollectionGetRecordResultValues(
  result: CollectionGetRecordResult,
): CollectionGetRecordResult {
  return {
    ...result,
    record: decodeCollectionRecordValues(result.record),
    history: result.history.map((entry) => ({
      ...entry,
      previous: {
        ...entry.previous,
        value: decodeCollectionValue(entry.previous.value as JsonValue),
      },
      next: {
        ...entry.next,
        value: decodeCollectionValue(entry.next.value as JsonValue),
      },
    })),
  };
}

/** A Group handover as the relay carries it to the next host, checked as the engine answered it. */
export function decodeAutomationGroupHandover(value: JsonValue): AutomationGroupHandover {
  return decodeWorkspaceSchema(AutomationGroupHandoverSchema, value, "Group handover");
}

export function decodeWorkspaceResult<M extends WorkspaceMethod>(
  method: M,
  value: JsonValue,
): WorkspaceMethodResultMap[M] {
  const schema = WorkspaceResultSchemas[method];
  if (schema === undefined) {
    throw new ProtocolShapeError(`Unsupported workspace method: ${method}`);
  }
  const decoded = decodeWorkspaceSchema(
    schema,
    value,
    `${method} result`,
    // claimNext answers null when no pending claim remains.
    method !== WORKSPACE_METHOD.automationsClaimNext,
  ) as WorkspaceMethodResultMap[M];
  if (method === WORKSPACE_METHOD.collectionsQuery) {
    return decodeCollectionQueryResultValues(
      decoded as CollectionQueryResult,
    ) as WorkspaceMethodResultMap[M];
  }
  if (method === WORKSPACE_METHOD.collectionsGetRecord) {
    return decodeCollectionGetRecordResultValues(
      decoded as CollectionGetRecordResult,
    ) as WorkspaceMethodResultMap[M];
  }
  return decoded;
}
