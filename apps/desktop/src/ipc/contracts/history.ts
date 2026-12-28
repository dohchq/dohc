import { DatasetHistoryPage } from "@dohc/cli/dataset";
import { LIVE_UPDATE_IDENTIFIER_MAX_BYTES } from "@dohc/live-session-contract/live-update-admission";
import type { WorkspaceRefTarget } from "@dohc/workspace-contracts/workspace-ref";
import { z } from "zod";
import type { OperationTable } from "../operationTable";
import {
  ActorPresentation,
  engineStoredText,
  OPAQUE_ID,
  PATH_STRING,
  SAFE_RELATIVE_PATH,
  WORKSPACE_ID,
  WorkspaceIdPayload,
  WorkspacePolicyPath,
} from "./fields";

// Engine history: the timeline reads engine moments. Every handler is gated
// in main on the workspace's engine capture.

const MOMENT_TEXT = engineStoredText("moment body");

// An identifier the relay accepted a shared change under: a live document's
// collaborator or Edit link, or a direct write's. A live author snapshot's
// names have the same bound.
const SHARED_AUTHOR_ID = z
  .string()
  .min(1)
  .refine(
    (value) => new TextEncoder().encode(value).byteLength <= LIVE_UPDATE_IDENTIFIER_MAX_BYTES,
    "Shared author identifiers are at most 512 UTF-8 bytes.",
  );
export const AgentColorChangedEvent = z
  .object({
    workspaceId: WorkspaceIdPayload.shape.workspaceId,
    group: z.string(),
    hue: ActorPresentation.shape.hue,
  })
  .strict();
export type AgentColorChangedEvent = z.infer<typeof AgentColorChangedEvent>;
export const SetAgentColorPayload = AgentColorChangedEvent;

// A Collection automation's name or its Collection's, as History reads it.
export const AUTOMATION_AUTHOR_TEXT_MAX = 4096;
const AUTOMATION_AUTHOR_TEXT = z.string().min(1).max(AUTOMATION_AUTHOR_TEXT_MAX);

export const EngineMomentAuthor = z.union([
  z.object({ kind: z.literal("unattributed") }).strict(),
  z
    .object({
      kind: z.literal("agent"),
      agentId: z.string().min(1),
      agentName: SHARED_AUTHOR_ID.optional(),
      onBehalfOf: z.string().min(1).optional(),
      agentRunId: z.string().min(1).optional(),
      depth: z.number().int().positive().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("human"),
      humanId: z.string().min(1),
      relayConfirmed: z.literal(true).optional(),
      onBehalfOf: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("human"),
      humanId: SHARED_AUTHOR_ID,
      humanName: SHARED_AUTHOR_ID,
      relayConfirmed: z.literal(true).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("public"),
      principalId: z.string().min(1),
      grantId: z.string().min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal("named"),
      userId: z.string().min(1),
      grantId: z.string().min(1),
      grantGeneration: z.number().int().positive(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("link"),
      grantId: z.string().min(1),
      grantGeneration: z.number().int().positive(),
      principalId: z.string().min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal("link"),
      publicPrincipalId: SHARED_AUTHOR_ID,
      label: SHARED_AUTHOR_ID,
    })
    .strict(),
  z
    .object({
      kind: z.literal("automation"),
      automationId: z.string().min(1),
      onBehalfOf: z.string().min(1).optional(),
      depth: z.number().int().nonnegative(),
    })
    .strict(),
]);

const EngineMomentFields = z.object({
  objectId: OPAQUE_ID.optional(),
  fromOutsideFolder: z.literal(true).optional(),
  id: OPAQUE_ID,
  versionId: OPAQUE_ID,
  path: PATH_STRING,
  recordedAtMs: z.number(),
  operation: z.enum(["write", "rename", "delete"]),
  origin: z.enum([
    "api",
    "local-file",
    "restore",
    "sync",
    "unknown",
    "ydoc",
    "capture-recovery",
    "capture-recovery-cleared",
    "merge-removal",
    "merge-removal-cleared",
  ]),
  authors: z.array(EngineMomentAuthor).min(1).optional(),
  // How each author looks, in the order of `authors`: the same token chats use.
  authorPresentations: z.array(ActorPresentation).min(1).optional(),
  // Present only when a dohc-tracked agent run authored the moment; main
  // resolves the configured agent name for local runs. A live author
  // snapshot's agent reads as the name it declared.
  agentAuthorName: z.string().min(1).max(LIVE_UPDATE_IDENTIFIER_MAX_BYTES).optional(),
  // Present when this computer's person authored the moment: main names them
  // as the account settled here now, or this installation when signed out.
  personAuthorName: z.string().min(1).max(500).optional(),
  // Present when a live edit's relay-admitted author snapshot names its one
  // author: the account holder's name, or the link holder's label.
  liveAuthorName: z.string().min(1).max(4096).optional(),
  publicAuthor: z
    .object({
      kind: z.literal("public"),
      principalId: z.string().min(1).max(500),
      grantId: z.string().min(1).max(500),
    })
    .strict()
    .optional(),
  // Present when a Collection automation authored the moment: its name as
  // this computer's automations.yaml has it, and the Collection it belongs to.
  // `collection` is left out once this computer no longer has the automation's Collection.
  // `person` is who it ran for, such as whoever pressed its Button, unless that is the owner.
  automationAuthor: z
    .object({
      name: AUTOMATION_AUTHOR_TEXT,
      collection: AUTOMATION_AUTHOR_TEXT.optional(),
      person: AUTOMATION_AUTHOR_TEXT.optional(),
    })
    .strict()
    .optional(),
  // Present when a person the owner shared with wrote the moment directly
  // (ADR 0013): main names them from the owner's share roster. The user id
  // picks them for Stop and restore.
  namedAuthor: z
    .object({
      userId: SHARED_AUTHOR_ID,
      label: z.string().min(1).max(400),
    })
    .strict()
    .optional(),
  // Present when an Edit share link wrote the moment directly (ADR 0013).
  // The grant names the link, and the principal the browser session that
  // used it; neither names a person.
  linkAuthor: z
    .object({
      kind: z.literal("link"),
      grantId: SHARED_AUTHOR_ID,
      grantGeneration: z.number().int().positive(),
      principalId: SHARED_AUTHOR_ID,
    })
    .strict()
    .optional(),
  // Present when more than one author wrote the moment: how each reads, in
  // the order of `authors`. The singleton author fields stay absent then.
  // The longest reads as an automation's name in its Collection for a person.
  authorLabels: z
    .array(
      z
        .string()
        .min(1)
        .max(3 * AUTOMATION_AUTHOR_TEXT_MAX + " in ".length + " for ".length),
    )
    .min(2)
    .optional(),
  summary: z.string().max(500).optional(),
  correlationId: z.string().max(200).optional(),
  // Workspace-global recording order: the pagination cursor and a monotonic
  // refresh key. Real moments always have a nonnegative order.
  momentOrder: z.number().int().nonnegative(),
  // Secret-backed file moment: metadata-only by construction — the
  // row renders with a lock and its diff page shows "Contents are protected".
  protected: z.boolean().optional(),
  contentKind: z.enum(["text", "binary"]).optional(),
  byteLength: z.number().int().nonnegative().optional(),
});
const authorsPresented = (moment: {
  authors?: readonly unknown[];
  authorPresentations?: readonly unknown[];
}) => moment.authors?.length === moment.authorPresentations?.length;
const AUTHORS_PRESENTED = {
  path: ["authorPresentations"],
  message: "Every author needs one presentation.",
};
export const EngineMomentRecord = EngineMomentFields.refine(authorsPresented, AUTHORS_PRESENTED);
export type EngineMomentRecord = z.infer<typeof EngineMomentRecord>;

export const HistoryMomentPosition = z
  .object({ recordedAtMs: z.number().int(), momentOrder: z.number().int().nonnegative() })
  .strict();
export const HistoryCursor = z
  .object({
    format: z.literal(1),
    engineUuid: z.string().min(1),
    workspaceId: WORKSPACE_ID,
    versionId: OPAQUE_ID,
    operationId: OPAQUE_ID.nullable(),
    objectId: OPAQUE_ID.nullable(),
    pathPrefix: SAFE_RELATIVE_PATH.nullable(),
    textFence: z.number().int().min(-1),
    protectedFence: z.number().int().min(-1),
    markerFence: z.number().int().min(-1),
    text: HistoryMomentPosition.nullable(),
    protected: HistoryMomentPosition.nullable(),
    marker: z.object({ createdAtMs: z.number().int(), versionId: OPAQUE_ID }).strict().nullable(),
  })
  .strict();
export type HistoryCursor = z.infer<typeof HistoryCursor>;
export const HistoryVersionMarker = z
  .object({
    id: OPAQUE_ID,
    workspaceId: WORKSPACE_ID,
    kind: z.enum(["main", "named"]),
    name: z.string(),
    createdAtMs: z.number().int(),
    archivedAtMs: z.number().int().optional(),
    forkPoint: z
      .object({ versionId: OPAQUE_ID, momentId: OPAQUE_ID.optional() })
      .strict()
      .optional(),
  })
  .strict();
export const ListEngineMomentsPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    objectId: OPAQUE_ID.optional(),
    pathPrefix: SAFE_RELATIVE_PATH.optional(),
    limit: z.number().int().min(1).max(50).optional(),
    cursor: HistoryCursor.optional(),
  })
  .strict()
  .refine(
    (payload) => payload.objectId === undefined || payload.pathPrefix === undefined,
    "Pass either objectId or pathPrefix, not both.",
  );
export type ListEngineMomentsPayload = z.infer<typeof ListEngineMomentsPayload>;
export const ListEngineMomentsResult = z
  .object({
    moments: z.array(EngineMomentRecord),
    nextCursor: HistoryCursor.nullable(),
    latestMomentOrder: z.number().int().min(-1),
    activeVersionId: OPAQUE_ID,
  })
  .strict();

// `history.page` can answer that its capture flush is still settling. Main
// classifies that typed daemon refusal before Electron serializes it into a
// generic rejected invoke, then sends this small progress result instead.
const ListEngineMomentsUpdatingResult = z.object({
  status: z.literal("updating"),
});
type ListEngineMomentsUpdatingResult = z.infer<typeof ListEngineMomentsUpdatingResult>;
// The two rules files, which a person can open to fix. Main maps each to its
// file in the workspace's own .dohc folder; no other path opens.
export const WorkspacePolicyFile = WorkspacePolicyPath.exclude([".dohc"]);
export type WorkspacePolicyFile = z.infer<typeof WorkspacePolicyFile>;

// History hides everything while those rules cannot be read. `unreadable`
// names what to fix; `policyErrors` say why, for Copy details only.
export const HistoryPolicyUnreadableResult = z.object({
  status: z.literal("policy-unreadable"),
  unreadable: z.array(WorkspacePolicyPath).min(1),
  policyErrors: z.array(z.string()).min(1),
});
export type HistoryPolicyUnreadableResult = z.infer<typeof HistoryPolicyUnreadableResult>;

export const ListEngineMomentsResponse = z.union([
  ListEngineMomentsResult,
  ListEngineMomentsUpdatingResult,
  HistoryPolicyUnreadableResult,
]);
export type ListEngineMomentsResponse = z.infer<typeof ListEngineMomentsResponse>;

export type HistoryObject = Extract<WorkspaceRefTarget, { kind: "file" | "dataset" }>;
export const HistoryObject: z.ZodType<HistoryObject> = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("file"), objectId: OPAQUE_ID }).strict(),
  z.object({ kind: z.literal("dataset"), datasetId: z.string().uuid() }).strict(),
]);
export const HISTORY_MAX_SOURCES = 128;
export const HISTORY_CURSOR_BYTES = 64 * 1024;
export const TimelineCollectionCursor = z
  .object({
    datasetId: z.string().uuid(),
    remote: z.boolean(),
    fenceRevision: z.number().int().nonnegative(),
    beforeRevision: z.number().int().positive().safe(),
    lineage: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
    head: z
      .object({
        revision: z.number().int().positive().safe(),
        sortAtMs: z.number().int().safe().nullable(),
      })
      .strict()
      .nullable(),
    timeHint: z.number().int().nullable(),
    done: z.boolean(),
    excluded: z.enum(["deadline", "unavailable"]).nullable(),
  })
  .strict();
export const TimelineCursor = z
  .object({
    format: z.literal(1),
    workspaceId: WORKSPACE_ID,
    versionId: OPAQUE_ID,
    object: HistoryObject.nullable(),
    engine: HistoryCursor.nullable(),
    engineDone: z.boolean(),
    collections: z.array(TimelineCollectionCursor).max(HISTORY_MAX_SOURCES),
    omittedSources: z.number().int().nonnegative().safe(),
  })
  .strict()
  .refine(
    (cursor) =>
      new Set(cursor.collections.map((source) => source.datasetId)).size ===
      cursor.collections.length,
    "Collection IDs must be unique.",
  )
  .refine(
    (cursor) =>
      !cursor.engine ||
      (cursor.engine.workspaceId === cursor.workspaceId &&
        cursor.engine.versionId === cursor.versionId),
    "History cursor engine scope differs.",
  )
  .refine(
    (cursor) =>
      (cursor.versionId === "main" &&
        cursor.object?.kind !== "file" &&
        !cursor.engine?.pathPrefix) ||
      (cursor.collections.length === 0 && cursor.omittedSources === 0),
    "Collections belong only to main workspace History.",
  )
  .refine(
    (cursor) => !(cursor.object && cursor.engine?.pathPrefix),
    "History cursor cannot combine object and pathPrefix.",
  )
  .refine((cursor) => {
    const object = cursor.object;
    return (
      object?.kind !== "dataset" ||
      cursor.collections.every((source) => source.datasetId === object.datasetId)
    );
  }, "Collection cursor object differs.")
  .refine(
    (cursor) => new TextEncoder().encode(JSON.stringify(cursor)).byteLength <= HISTORY_CURSOR_BYTES,
    "History cursor exceeds 64 KiB.",
  );
export type TimelineCursor = z.infer<typeof TimelineCursor>;
export const TimelineEntry = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("file"), moment: EngineMomentRecord }).strict(),
  z.object({ kind: z.literal("version"), version: HistoryVersionMarker }).strict(),
  z
    .object({
      kind: z.literal("collection"),
      datasetId: z.string().uuid(),
      name: z.string(),
      sortAtMs: z.number().int().nullable(),
      change: DatasetHistoryPage.shape.entries.element.omit({ undo: true }),
    })
    .strict(),
]);
export type TimelineEntry = z.infer<typeof TimelineEntry>;
export const ListHistoryPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    versionId: OPAQUE_ID.optional(),
    object: HistoryObject.optional(),
    pathPrefix: SAFE_RELATIVE_PATH.optional(),
    limit: z.number().int().min(1).max(50).optional(),
    cursor: TimelineCursor.optional(),
  })
  .strict()
  .refine(
    (payload) => payload.object === undefined || payload.pathPrefix === undefined,
    "Pass either object or pathPrefix, not both.",
  );
export type ListHistoryPayload = z.infer<typeof ListHistoryPayload>;
export const ListHistoryPage = z
  .object({
    status: z.literal("ready"),
    workspaceId: WORKSPACE_ID,
    versionId: OPAQUE_ID,
    entries: z.array(TimelineEntry).max(50),
    nextCursor: TimelineCursor.nullable(),
    unavailableSources: z.array(
      z
        .object({ datasetId: z.string().uuid(), reason: z.enum(["deadline", "unavailable"]) })
        .strict(),
    ),
    omittedSources: z.number().int().nonnegative().safe(),
    completeness: z.enum(["complete", "partial"]),
  })
  .strict();
export const ListHistoryResult = z.union([
  ListHistoryPage,
  ListEngineMomentsUpdatingResult,
  HistoryPolicyUnreadableResult,
]);
export type ListHistoryResult = z.infer<typeof ListHistoryResult>;

export const historyOperations = {
  listHistory: {
    capabilityId: "history.list",
    channel: "desktop:list-history",
    reads: true,
    guard: "active-workspace",
    scope: "workspace",
    inactiveMessage: "History stopped loading because this window changed workspaces.",
    payload: ListHistoryPayload,
    result: ListHistoryResult,
  },
} as const satisfies OperationTable;

export const ReadEngineMomentPayload = z.object({
  workspaceId: WORKSPACE_ID,
  momentId: OPAQUE_ID,
});
export type ReadEngineMomentPayload = z.infer<typeof ReadEngineMomentPayload>;

// One payload side of a moment whose content is binary: presented as bytes
// (byteLength, plus the content hash when the store recorded one) — a binary
// side never serves text.
const ENGINE_MOMENT_BINARY_SIDE = z.object({
  byteLength: z.number().int().nonnegative(),
  sha256: z.string().min(1).max(128).optional(),
});

export const EngineMomentDetailRecord = EngineMomentFields.omit({
  momentOrder: true,
})
  .extend({
    // null before-text = the moment created the file OR the before side is
    // binary (then beforeBinary is set); delete moments carry the removed
    // content as beforeText and null afterText. Protected moments are
    // metadata-only: both sides are always null and the page renders
    // "Contents are protected" / "Binary contents" instead of a diff.
    beforeText: MOMENT_TEXT.nullable(),
    afterText: MOMENT_TEXT.nullable(),
    // Per-side content kinds: a text/binary transition moment has one
    // text side and one binary side; each side presents by its own kind.
    beforeBinary: ENGINE_MOMENT_BINARY_SIDE.optional(),
    afterBinary: ENGINE_MOMENT_BINARY_SIDE.optional(),
    syncRecordOnly: z.literal(true).optional(),
  })
  .refine(authorsPresented, AUTHORS_PRESENTED);
export type EngineMomentDetailRecord = z.infer<typeof EngineMomentDetailRecord>;

// `untracked`: the change is in History, but the current rules no longer
// track a file it touched, so its contents stay hidden.
export const ReadEngineMomentResult = z.union([
  HistoryPolicyUnreadableResult.extend({ moment: z.null() }),
  z.object({ status: z.literal("untracked"), moment: z.null() }),
  z.object({ moment: EngineMomentDetailRecord.nullable() }),
]);
export type ReadEngineMomentResult = z.infer<typeof ReadEngineMomentResult>;

export const RestoreEngineMomentFilePayload = ReadEngineMomentPayload;
export type RestoreEngineMomentFilePayload = z.infer<typeof RestoreEngineMomentFilePayload>;

export const RestoreEngineMomentFileResult = z.object({
  restored: z.enum(["text", "deleted"]),
  // The forward moment the restore recorded; undoing = restoring to before
  // this moment through the same channel.
  restoredMomentId: OPAQUE_ID,
  path: PATH_STRING,
});
export type RestoreEngineMomentFileResult = z.infer<typeof RestoreEngineMomentFileResult>;
