import { MoveWidgets } from "@dohc/workspace-contracts/canvas";
import { z } from "zod";
import type { OperationTable } from "../operationTable";
import { EMAIL_STRING, OPAQUE_ID, PATH_STRING, WORKSPACE_ID, WorkspaceIdPayload } from "./fields";
import { WorkspaceSummary } from "./workspaces";

// ---- Shared channels ----
// A chat grant: a whole channel (threads + messages + reactions)
// shared to another relay account, read-write by default, read-only as the
// broadcast opt-in. Granted rows manage who a channel is shared with;
// received rows are invitations addressed to this account; joined rows are
// the ones pulled into a local workspace's chat store.

export const ChatShareAccess = z.enum(["read-write", "read-only"]);
export type ChatShareAccess = z.infer<typeof ChatShareAccess>;

const CHANNEL_WIRE_ID = z.string().min(1).max(256);

export const ShareChatChannelPayload = z.object({
  workspaceId: WORKSPACE_ID,
  channelId: OPAQUE_ID,
  recipientEmail: EMAIL_STRING,
  access: ChatShareAccess.optional(),
});
export type ShareChatChannelPayload = z.infer<typeof ShareChatChannelPayload>;

export const ShareChatChannelResult = z.object({
  shareId: OPAQUE_ID,
});
export type ShareChatChannelResult = z.infer<typeof ShareChatChannelResult>;

// How many rows the RELAY lanes may carry in one listing. It bounds a body
// dohc did not write and must parse in one go, and readRelayChatShareLanes
// applies it before this schema sees them: a relay-controlled body over the
// cap would otherwise fail the parse below, reject the IPC call, and clear
// every cached row on the sharing surface.
//
// It does not gate joining. The joined lane is answered per channel the
// caller names, so its response size does not depend on how many channels
// the account has ever joined, and nothing about the read needs a join to be
// refused. See scopeJoinedChannels.
export const MAX_CHAT_CHANNEL_SHARE_ROWS = 4096;

export const ChatChannelShareGrantRow = z.object({
  shareId: OPAQUE_ID,
  channelWireId: CHANNEL_WIRE_ID,
  access: ChatShareAccess,
  recipientEmail: EMAIL_STRING.nullable(),
  revokedAtMs: z.number().int().nonnegative().nullable(),
});
export type ChatChannelShareGrantRow = z.infer<typeof ChatChannelShareGrantRow>;

export const ChatChannelShareReceivedRow = z.object({
  subjectName: z.string().max(320).nullable().optional(),
  sharerName: z.string().max(320).nullable().optional(),
  shareId: OPAQUE_ID,
  channelWireId: CHANNEL_WIRE_ID,
  access: ChatShareAccess,
  granterEmail: EMAIL_STRING.nullable(),
});
export type ChatChannelShareReceivedRow = z.infer<typeof ChatChannelShareReceivedRow>;

export const JoinedSharedChannelRow = z.object({
  shareId: OPAQUE_ID,
  channelWireId: CHANNEL_WIRE_ID,
  access: ChatShareAccess,
  granterEmail: EMAIL_STRING.nullable(),
  ended: z.boolean(),
});
export type JoinedSharedChannelRow = z.infer<typeof JoinedSharedChannelRow>;

// The joined lane, answered one channel at a time.
//
// A caller names the channels it is showing and gets one answer per name:
// the registry row that gates that channel, or null when this workspace holds
// none. So the response is bounded by the caller's view, not by how many
// channels the account has ever joined — which is what lets tombstones be
// kept for as long as the write gate needs them, with no reaping and no
// compaction.
//
// A wire id the caller did not name is absent, and absent means UNKNOWN.
// Unknown locks the channel, exactly as an unresolved listing does: the
// renderer must never read a channel it has no gate row for as one it owns.
export const JoinedChannelAnswer = z.object({
  channelWireId: CHANNEL_WIRE_ID,
  joined: JoinedSharedChannelRow.nullable(),
});
export type JoinedChannelAnswer = z.infer<typeof JoinedChannelAnswer>;

// The wire ids a caller is showing. No cap, and it must not gain one: it is
// the caller's own channel list (ListChatChannelsResult carries no cap
// either), so a cap here could only reject a workspace for having channels.
const SHOWN_CHANNEL_WIRE_IDS = z.array(CHANNEL_WIRE_ID);

export const ListChatChannelSharesPayload = z.object({
  workspaceId: WORKSPACE_ID,
  // The channels the caller is showing. The answer covers these plus the
  // received invitations it returns — the caller cannot name those yet,
  // because this call is what tells it they exist.
  channelWireIds: SHOWN_CHANNEL_WIRE_IDS,
});
export type ListChatChannelSharesPayload = z.infer<typeof ListChatChannelSharesPayload>;

// The granted/received rows live on the relay; the joined rows are local.
// The relay side carries which of three different facts it learned, because
// each one means something different for cached rows:
//  - "answered": the relay's rows, authoritative (empty means no shares).
//  - "unreachable": the relay did not answer. Not an empty listing — the
//    caller keeps what it already knows.
//  - "signed-out": there is no valid session (signed out, expired, switched
//    account). Account-scoped rows do not exist for this caller, so cached
//    rows must clear — another account's invitations and recipient emails
//    must not survive a logout.
export const ListChatChannelSharesResult = z.object({
  // One answer per channel this listing covers: the caller's own
  // channelWireIds plus the received invitations below, because the sharing
  // surface shows those too and decides for each one whether this workspace
  // has already joined it.
  //
  // sharedChannelsIpc.test.ts checks requested local answers beyond the relay cap.
  // Do not add a cap. These are dohc's own registry rows and they are the
  // authority for channelIsLocked: a read that refuses them rejects the whole
  // IPC call, the renderer reads an unknown listing, and every channel goes
  // read-only. Nothing needs a cap here now — the caller's view bounds the size.
  joined: z.array(JoinedChannelAnswer),
  // The account the relay lanes are scoped to (server + stable user id), or
  // null when no session exists. Cached relay rows are preservable only
  // within the same session: an unreachable answer under a different account
  // must never preserve another account's rows.
  sessionKey: z.string().nullable(),
  relay: z.discriminatedUnion("state", [
    z.object({
      state: z.literal("answered"),
      granted: z.array(ChatChannelShareGrantRow).max(MAX_CHAT_CHANNEL_SHARE_ROWS),
      received: z.array(ChatChannelShareReceivedRow).max(MAX_CHAT_CHANNEL_SHARE_ROWS),
      // Share ids whose owner removed this account, as the relay confirms.
      // Only this lane may say "the owner removed your access".
      removed: z.array(OPAQUE_ID).max(1000).default([]),
    }),
    z.object({ state: z.literal("unreachable") }),
    // Over the per-lane cap. Not "unreachable": that word means dohc could not
    // read the answer, and a retry is the right next step for it. This answer
    // arrived and will arrive again identically, so a surface that shows it as
    // an outage offers a Try again that can never work and never says what is
    // wrong — the defect, reintroduced for the one condition dohc's own
    // cap creates. It carries what it observed and the configured limit so the
    // surface can name the constraint. Like "unreachable" it is not
    // authoritative: cached rows stand.
    z.object({
      state: z.literal("over-limit"),
      lanes: z
        .array(
          z.object({
            lane: z.enum(["granted", "received"]),
            rows: z.number().int().nonnegative(),
          }),
        )
        .min(1)
        .max(2),
      limit: z.number().int().positive(),
    }),
    z.object({ state: z.literal("signed-out") }),
  ]),
});
export type ListChatChannelSharesResult = z.infer<typeof ListChatChannelSharesResult>;

// The joined rows alone, read from the local registry. listChatChannelShares
// answers the same rows, but it asks the relay for the grant side first, so a
// caller that only needs to know what this machine joined would wait on the
// network for an answer the network does not hold.
export const ListJoinedSharedChannelsPayload = z.object({
  workspaceId: WORKSPACE_ID,
  // The channels the caller is showing. This read talks to nothing but the
  // registry, so it answers exactly these and nothing else.
  channelWireIds: SHOWN_CHANNEL_WIRE_IDS,
});
export type ListJoinedSharedChannelsPayload = z.infer<typeof ListJoinedSharedChannelsPayload>;

export const ListJoinedSharedChannelsResult = z.object({
  // One answer per named channel, and no row cap — see
  // ListChatChannelSharesResult.
  joined: z.array(JoinedChannelAnswer),
});
export type ListJoinedSharedChannelsResult = z.infer<typeof ListJoinedSharedChannelsResult>;

export const JoinSharedChannelPayload = z.object({
  workspaceId: WORKSPACE_ID,
  shareId: OPAQUE_ID,
});
export type JoinSharedChannelPayload = z.infer<typeof JoinSharedChannelPayload>;

export const JoinSharedChannelResult = z.object({
  joined: JoinedSharedChannelRow,
});
export type JoinSharedChannelResult = z.infer<typeof JoinSharedChannelResult>;

export const LeaveSharedChannelPayload = z.object({
  workspaceId: WORKSPACE_ID,
  shareId: OPAQUE_ID,
});
export type LeaveSharedChannelPayload = z.infer<typeof LeaveSharedChannelPayload>;

export const OpenSharedViewPayload = z.object({
  shareCode: z.string().min(1).max(4096),
  rootPath: PATH_STRING,
  // Answers with the copy this account already has instead of making another.
  reopen: z.literal(true).optional(),
});
export type OpenSharedViewPayload = z.infer<typeof OpenSharedViewPayload>;

export const OpenSharedViewResult = z.object({
  workspace: WorkspaceSummary,
});
export type OpenSharedViewResult = z.infer<typeof OpenSharedViewResult>;

// How many files a share view's pull has read so far, sent after each page
// that brought some. The open dialog names it while a first pull runs.
export const SharedViewPullProgressEvent = z.object({
  workspaceId: WORKSPACE_ID,
  shareId: OPAQUE_ID,
  files: z.number().int().nonnegative(),
});
export type SharedViewPullProgressEvent = z.infer<typeof SharedViewPullProgressEvent>;

export const RefreshSharedViewPayload = z.object({
  workspaceId: WORKSPACE_ID,
  // "held" is a background pull that waits at the relay for news. An open
  // shared view keeps one running in place of the 30 s poll.
  trigger: z.enum(["manual", "background", "press-burst", "held"]).optional(),
});
export type RefreshSharedViewPayload = z.infer<typeof RefreshSharedViewPayload>;

// Clearing a share's durable skip record. The content those ops carried is
// still missing — this says the user has seen the warning, which is the only
// honest recovery this surface can offer.
export const DismissShareSkipsPayload = z.object({
  workspaceId: WORKSPACE_ID,
  // Absent clears the workspace's own shared view; a shareId clears one
  // mounted share's record.
  shareId: OPAQUE_ID.optional(),
  // The generation the user saw. A refusal recorded after that render has a
  // higher generation, so it stays unacknowledged and speaks up again.
  generation: z.number().int().nonnegative(),
});
export type DismissShareSkipsPayload = z.infer<typeof DismissShareSkipsPayload>;

const UnjournalableSharePaths = z.array(
  z.object({
    path: z.string(),
    reason: z.enum([
      "oversized-text",
      "oversized-binary",
      "non-utf8",
      "non-file-replacement",
      "local-collision",
      "spelling-collision",
      "unreadable",
    ]),
    owner: z.string().optional(),
  }),
);

// The person's own newest version of a file, which the share's replaced. It
// is kept in History under this change. A file moved, deleted or no longer
// shared is `removed`. History can't show a `binary` file.
const KeptShareEdits = z.array(
  z.object({
    path: z.string(),
    momentId: z.string(),
    removed: z.literal(true).optional(),
    binary: z.literal(true).optional(),
  }),
);
export type KeptShareEdit = z.infer<typeof KeptShareEdits>[number];

const RefreshSharedViewSuccessResult = z.object({
  ok: z.literal(true),
  keptEdits: KeptShareEdits.optional(),
  probed: z.literal(true).optional(),
  // "ended" means the granter revoked the share: the local view stays
  // readable but stops refreshing, and the UI says so honestly.
  status: z.enum(["updated", "unchanged", "ended"]),
  changedPaths: z.number().int().nonnegative(),
  excludedPaths: z.array(z.string()),
  unjournalablePaths: UnjournalableSharePaths,
  collisionRecordQuarantined: z.boolean().optional(),
  // Ops the pull refused. It skips them and keeps going, so a view that
  // quietly stopped carrying part of the share is invisible without this.
  refusedOps: z.number().int().nonnegative(),
  // The first refusal's engine message, for the banner's title attribute and
  // the log. Null when nothing was refused.
  refusedDetail: z.string().nullable(),
  // A held pull that finished: the next one can start now.
  held: z.literal(true).optional(),
  // The canvas's Room could not be waited on, or can be again after that. The
  // renderer asks about the Room, which says why or recovers.
  askRoom: z.literal(true).optional(),
  // The relay ended the hold because this account's level changed. The
  // renderer checks access again.
  levelChanged: z.literal(true).optional(),
  // Every change is to a document open in a live session, which already
  // shows it. The renderer lists the files again without reopening editors.
  shownLive: z.literal(true).optional(),
});

export const SHARE_EDITING_NOT_READY_MESSAGE =
  "dohc could not turn on editing for this share. Choose Refresh, or return to this window, to try again.";

const RefreshSharedViewFailureResult = z.object({
  ok: z.literal(false),
  // Each page of a pull is saved as it arrives, so one that fails can still
  // have replaced some.
  keptEdits: KeptShareEdits.optional(),
  probed: z.literal(true).optional(),
  // "file-arriving": a large file is still downloading, and the next refresh
  // goes on with it.
  errorKind: z.enum(["unauthorized", "transient", "collision-record", "file-arriving"]).optional(),
  // Capture runs before the pull. A failed pull can still leave repaired
  // projection files that the renderer must repaint.
  changedPaths: z.number().int().nonnegative(),
  errorMessage: z.string(),
  // For a collision-record refusal: what kept dohc from reading or setting
  // aside the record, for Details.
  errorCause: z.string().optional(),
  // This refresh set the record aside before it failed, so the person hears
  // of it all the same.
  collisionRecordQuarantined: z.boolean().optional(),
  editingNotReady: z.literal(true).optional(),
});

export const RefreshSharedViewResult = z.discriminatedUnion("ok", [
  RefreshSharedViewSuccessResult,
  RefreshSharedViewFailureResult,
]);
export type RefreshSharedViewResult = z.infer<typeof RefreshSharedViewResult>;

export const CheckSharedViewAccessResult = z.object({
  status: z.enum(["current", "ended", "unverified", "needs-reopen"]),
  access: z.enum(["view", "comment", "edit"]).optional(),
  // Whether this check changed a membership's level.
  levelChanged: z.literal(true).optional(),
  relayStatesMore: z.literal(true).optional(),
});
export type CheckSharedViewAccessResult = z.infer<typeof CheckSharedViewAccessResult>;

// A received canvas's Room under its own chat grant: which Room, and what this
// person may do in it now. See workspaces/linkedRoom.ts.
export const SharedRoom = z.object({
  roomShareId: z.string().min(1),
  channelWireId: z.string().min(1),
  access: ChatShareAccess,
  recipientUserId: z.string().min(1),
});
export type SharedRoom = z.infer<typeof SharedRoom>;
export const SharedRoomResult = z.object({ room: SharedRoom.nullable() });
export type SharedRoomResult = z.infer<typeof SharedRoomResult>;

export const MoveSharedWidgetsPayload = MoveWidgets.extend({ workspaceId: WORKSPACE_ID });
export type MoveSharedWidgetsPayload = z.infer<typeof MoveSharedWidgetsPayload>;
// False: a widget changed since the bounds the request named, so nothing moved.
export const MoveSharedWidgetsResult = z.object({ moved: z.boolean() });
export type MoveSharedWidgetsResult = z.infer<typeof MoveSharedWidgetsResult>;

export const sharedViewAccessOperations = {
  openSharedView: {
    capabilityId: "share.view.open",
    channel: "desktop:open-shared-view",
    scope: "device",
    guard: "trusted-sender",
    payload: OpenSharedViewPayload,
    result: OpenSharedViewResult,
  },
  refreshSharedView: {
    capabilityId: "share.view.refresh",
    scope: "workspace",
    handlerCheck: {
      check: "sharedViewsIpc.currentRendererSession/withRendererWorkspaceOperation",
      reason:
        "An unchanged probe checks the active session without opening the store. Full refreshes hold the workspace operation.",
    },
    channel: "desktop:refresh-shared-view",
    payload: RefreshSharedViewPayload,
    result: RefreshSharedViewResult,
    guard: "trusted-sender",
  },
  // Ends the wait of this window's held pull, so what asked next runs now.
  endSharedViewWait: {
    capabilityId: "share.view.refresh",
    scope: "workspace",
    handlerCheck: {
      check: "sharedViewsIpc.endSharedViewWait",
      reason: "The handler ends only a wait this window started for this workspace.",
    },
    channel: "desktop:end-shared-view-wait",
    payload: WorkspaceIdPayload,
    guard: "trusted-sender",
  },
  // Try again on Updating access. After a restart that panel shows with no
  // workspace open in its window, so no session names it. This starts only
  // the rebuild the copy's record names.
  retryShareViewRebuild: {
    capabilityId: "share.view.refresh",
    scope: "workspace",
    handlerCheck: {
      check: "sharedViewsIpc.retryShareViewRebuild",
      reason:
        "A closed copy has no session. The handler starts only the rebuild its record names, for a membership that has not ended.",
    },
    channel: "desktop:retry-share-view-rebuild",
    payload: WorkspaceIdPayload,
    guard: "trusted-sender",
  },
  dismissShareCaptureNotice: {
    capabilityId: "share.capture.notice.dismiss",
    scope: "workspace",
    channel: "desktop:dismiss-share-capture-notice",
    payload: z.object({ workspaceId: WORKSPACE_ID, shareId: OPAQUE_ID, key: z.string() }),
    guard: "active-workspace",
    inactiveMessage: "This share's Notice is no longer open in this window.",
  },
  // Forgets the recovery folder an update of access saved into, so its Notice
  // stops coming back. The folder stays on disk.
  dismissAccessSavedNotice: {
    capabilityId: "share.access.saved.dismiss",
    scope: "workspace",
    channel: "desktop:dismiss-access-saved-notice",
    payload: z.object({ workspaceId: WORKSPACE_ID, folder: z.string() }),
    guard: "active-workspace",
    inactiveMessage: "This workspace's Notice is no longer open in this window.",
  },
  checkSharedViewAccess: {
    capabilityId: "share.access.read",
    scope: "workspace",
    handlerCheck: {
      check: "sharedViewsIpc.withRendererWorkspaceOperation",
      reason: "The handler owns the workspace operation so stale checks reply unverified.",
    },
    channel: "desktop:check-shared-view-access",
    payload: WorkspaceIdPayload,
    result: CheckSharedViewAccessResult,
    guard: "trusted-sender",
  },
  // Brings the Room in first, so the panel opens on its history.
  sharedRoom: {
    capabilityId: "share.access.read",
    scope: "workspace",
    channel: "desktop:shared-room",
    payload: WorkspaceIdPayload,
    result: SharedRoomResult,
    guard: "active-workspace",
    inactiveMessage: "This shared canvas is no longer open in this window.",
  },
  // Sends this person's waiting and not-sent posts in a received canvas's Room.
  sendSharedRoomPosts: {
    capabilityId: "chat.reply",
    scope: "workspace",
    channel: "desktop:send-shared-room-posts",
    payload: WorkspaceIdPayload,
    guard: "active-workspace",
    inactiveMessage: "This shared canvas is no longer open in this window.",
  },
  // Moves widgets on the owner's canvas. The server checks each one.
  moveSharedWidgets: {
    capabilityId: "canvas.widget.update",
    scope: "workspace",
    channel: "desktop:move-shared-widgets",
    payload: MoveSharedWidgetsPayload,
    result: MoveSharedWidgetsResult,
    guard: "active-workspace",
    inactiveMessage: "This shared canvas is no longer open in this window.",
  },
} satisfies OperationTable;

// ---- Share mounts ----
// The receive side of a relay share materialized inside a host workspace as
// shared-with-me/<label>/ — ordinary read-only files (agent-readable through
// normal tools) that live-follow the share. Mounting/refreshing/unmounting
// are host-workspace operations; every path and label is re-validated in
// main before any disk effect.

export const MountSharePayload = z.object({
  workspaceId: WORKSPACE_ID,
  shareCode: z.string().min(1).max(4096),
});
export type MountSharePayload = z.infer<typeof MountSharePayload>;

export const ShareMountStatusRow = z.object({
  shareId: OPAQUE_ID,
  label: z.string().min(1).max(64),
  // "damaged": this mount's stored pin cannot be read, so it will never
  // refresh again. Permanent, like an ended share, and reported per ROW so
  // one damaged record cannot stop the other mounts refreshing — which it
  // could not do at all until this schema carried the word.
  // "failed": this refresh stopped for this mount. The next one tries again.
  // "arriving": a large file is still downloading, and the next one goes on.
  status: z.enum(["updated", "unchanged", "ended", "damaged", "failed", "arriving"]),
  changedPaths: z.number().int().nonnegative(),
  // With "failed": dohc could not read this share's record of the person's
  // files with the same path as a shared file, so it changed nothing.
  errorKind: z.literal("collision-record").optional(),
  // dohc set that record aside because it could not read it.
  collisionRecordQuarantined: z.literal(true).optional(),
  unjournalablePaths: UnjournalableSharePaths.optional(),
});
export type ShareMountStatusRow = z.infer<typeof ShareMountStatusRow>;

export const MountShareResult = z.object({
  workspace: WorkspaceSummary,
  mount: ShareMountStatusRow,
  alreadyAdded: z.literal(true).optional(),
});
export type MountShareResult = z.infer<typeof MountShareResult>;

export const RefreshShareMountsPayload = WorkspaceIdPayload;
export type RefreshShareMountsPayload = z.infer<typeof RefreshShareMountsPayload>;

export const RefreshShareMountsResult = z.object({
  results: z.array(ShareMountStatusRow).max(200),
  // Why the refresh stopped before every share refreshed, such as an expired
  // session. The rows say what it did up to then.
  abortMessage: z.string().min(1).max(500).optional(),
});
export type RefreshShareMountsResult = z.infer<typeof RefreshShareMountsResult>;

export const UnmountSharePayload = z.object({
  workspaceId: WORKSPACE_ID,
  shareId: OPAQUE_ID,
});
export type UnmountSharePayload = z.infer<typeof UnmountSharePayload>;

export const UnmountShareResult = z.object({
  workspace: WorkspaceSummary,
  // The registry record was removed but its folder was left on disk, because
  // the record's label is not one this app would ever materialize through.
  // Removing a folder named by an unusable label is exactly what the label
  // validator exists to prevent, so the record is cleaned up and the folder
  // is reported instead of touched.
  folderLeft: z.literal(true).optional(),
});
export type UnmountShareResult = z.infer<typeof UnmountShareResult>;

// How a refresh of a joined copy answers while its access is being updated:
// it starts the update, and how that ends arrives as the view's state.
export const UPDATING_ACCESS_MESSAGE =
  "dohc could not refresh this workspace while its access is being updated.";
