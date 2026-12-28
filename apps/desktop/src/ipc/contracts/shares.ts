import {
  isValidShareVersionId,
  MAX_CANVAS_SHARE_LISTS,
  shareAccessRank,
} from "@dohc/security-contract/share-selector";
import {
  RelayShareLinkAgent,
  ShareLinkAgentDisconnectInput,
  ShareLinkAgentsInput,
} from "@dohc/workspace-contracts/share-link-agents";
import { z } from "zod";
import {
  EMAIL_STRING,
  OPAQUE_ID,
  PATH_STRING,
  Sha256Hex,
  SHARE_ACCESS,
  WORKSPACE_ID,
} from "./fields";

// The relay's own rule, so this side reads no version id the relay would refuse.
const SHARE_VERSION_ID = z.string().refine(isValidShareVersionId);

export const RelayShareSelector = z.object({
  paths: z.array(PATH_STRING).max(100),
  versionId: SHARE_VERSION_ID.nullable(),
  // The folders of the Document Collections a canvas share includes.
  collections: z.array(PATH_STRING).max(MAX_CANVAS_SHARE_LISTS).optional(),
});

const RelayShareReadableState = z.object({
  selector: RelayShareSelector,
  access: SHARE_ACCESS,
  damaged: z.never().optional(),
});

const RelayShareDamagedState = z.object({
  selector: z.null(),
  // Damage reports carry the raw stored value so Settings can keep the
  // reverse path available without treating that value as authority.
  access: z.string().max(64),
  damaged: z.literal(true),
});

const RelayShareGrantedRowBase = z.object({
  subjectName: z.string().max(320).nullable().optional(),
  sharerName: z.string().max(320).nullable().optional(),
  shareId: OPAQUE_ID,
  // The workspace coordinate. This device need not have that workspace in
  // its local registry.
  workspaceId: z.string().min(1).max(256),
  // null for a pending email invite (an addressed email that has no dohc
  // account yet); the recipientEmail carries who it was shared with.
  recipientUserId: z.string().min(1).max(256).nullable(),
  recipientEmail: EMAIL_STRING.nullable(),
  grantId: OPAQUE_ID,
  generation: z.number().int().min(1),
  createdAtMs: z.number().int().nonnegative(),
  revokedAtMs: z.number().int().nonnegative().nullable(),
  shareCode: z.string().min(1).max(4096),
  browserInvitationUrl: z.string().url().max(4096).optional(),
});

export const RelayShareGrantedRow = z.union([
  RelayShareGrantedRowBase.extend(RelayShareReadableState.shape),
  RelayShareGrantedRowBase.extend(RelayShareDamagedState.shape),
]);
export type RelayShareGrantedRow = z.infer<typeof RelayShareGrantedRow>;

// A path/version share granted TO this account (the receive side). The
// relay deliberately omits the granter's workspace id; the selector and
// granter identity are all a recipient ever sees.
const RelayShareReceivedRowBase = z.object({
  subjectName: z.string().max(320).nullable().optional(),
  sharerName: z.string().max(320).nullable().optional(),
  shareId: OPAQUE_ID,
  granterEmail: EMAIL_STRING.nullable(),
  genericChatWritable: z.boolean(),
  // The share of the canvas's Room. Present only when the share is a canvas.
  roomShareId: OPAQUE_ID.optional(),
  grantId: OPAQUE_ID,
  generation: z.number().int().min(1),
  createdAtMs: z.number().int().nonnegative(),
  shareCode: z.string().min(1).max(4096),
});

export const RelayShareReceivedRow = z.union([
  RelayShareReceivedRowBase.extend(RelayShareReadableState.shape),
  RelayShareReceivedRowBase.extend(RelayShareDamagedState.shape),
]);
export type RelayShareReceivedRow = z.infer<typeof RelayShareReceivedRow>;

export const GetRelayReceivedSharePayload = z
  .object({
    shareId: OPAQUE_ID,
  })
  .strict();

export const GetRelayReceivedShareResult = z.union([
  z
    .object({
      found: z.literal(false),
      // Present when the authenticated exact lookup confirms owner removal.
      removed: z
        .object({
          message: z.string().min(1).max(500),
          removedAtMs: z.number().int().nonnegative().optional(),
        })
        .strict()
        .optional(),
    })
    .strict(),
  z
    .object({
      found: z.literal(true),
      share: RelayShareReceivedRow,
    })
    .strict(),
  // A Group or a direct message. It opens in Chats, where the person joins
  // it into a workspace of their own, rather than as a share of files.
  z
    .object({
      found: z.literal(true),
      chats: z.literal(true),
    })
    .strict(),
]);
export type GetRelayReceivedShareResult = z.infer<typeof GetRelayReceivedShareResult>;

// A grant the owner removed from this account. The relay keeps the row apart
// from `received`, which stays active-only, and words the reason itself.
export const RelayShareRemovedRow = z.object({
  shareId: OPAQUE_ID,
  grantId: OPAQUE_ID,
  message: z.string().min(1).max(500),
  removedAtMs: z.number().int().nonnegative(),
});

export const ListRelaySharesResult = z.object({
  granted: z.array(RelayShareGrantedRow).max(1000),
  // Path/version shares and memberships addressed to this account (chat
  // grants are listed through listChatChannelShares).
  received: z.array(RelayShareReceivedRow).max(1000).default([]),
  removed: z.array(RelayShareRemovedRow).max(1000).default([]),
});

export const CreateRelaySharePayload = z.object({
  workspaceId: WORKSPACE_ID,
  recipientEmail: EMAIL_STRING,
  paths: z.array(PATH_STRING).min(1).max(100).optional(),
  versionId: SHARE_VERSION_ID.optional(),
  // Required. There is no default at either boundary: the relay
  // refuses a create that names no level, and so does this one. A caller that
  // sends nothing has not chosen `view`, it has failed to say what the share
  // grants.
  access: SHARE_ACCESS,
  // Sharing a canvas (ADR 0023): `paths` names its folder, and the relay adds
  // its Room and the lists the owner included, each with the operations chosen.
  canvas: z
    .object({
      channelWireId: z.string().min(1).max(256),
      subjectName: z.string().min(1).max(1000),
      lists: z
        .array(
          z
            .object({
              datasetId: OPAQUE_ID,
              operationIds: z.array(OPAQUE_ID).min(1).max(128),
              revision: z.number().int().positive(),
              revisionSha256: Sha256Hex,
            })
            .strict(),
        )
        .max(MAX_CANVAS_SHARE_LISTS),
      // The folders of the Document Collections it includes. Absent when none,
      // since an older server refuses a key it doesn't know.
      collections: z.array(PATH_STRING).min(1).max(MAX_CANVAS_SHARE_LISTS).optional(),
    })
    .strict()
    .optional(),
});
export type CreateRelaySharePayload = z.infer<typeof CreateRelaySharePayload>;

export const InvitationEmail = z.enum(["sent", "unavailable", "limit", "failed"]);
export const InvitationEmailLimit = z.object({
  limit: z.number().int().positive(),
  windowHours: z.number().int().positive(),
  sent: z.number().int().nonnegative(),
});

export const SharedDocumentLists = z
  .array(z.object({ path: PATH_STRING, records: z.number().int().nonnegative() }))
  .max(MAX_CANVAS_SHARE_LISTS);

export const CreateRelayShareResult = z.object({
  shareId: OPAQUE_ID,
  grantId: OPAQUE_ID,
  browserInvitationUrl: z.string().url().max(4096).optional(),
  canvasInvitationUrl: z.string().url().max(4096).optional(),
  shareCode: z.string().min(1).max(4096),
  recipientEmail: EMAIL_STRING,
  invitationEmail: InvitationEmail,
  invitationEmailLimit: InvitationEmailLimit.optional(),
  // The Document Collections that went along, with the records the server holds for each.
  collections: SharedDocumentLists.optional(),
});
export type CreateRelayShareResult = z.infer<typeof CreateRelayShareResult>;

export const RevokeRelaySharePayload = z.object({
  shareId: OPAQUE_ID,
});

export const LeaveRelaySharePayload = z.object({ shareId: OPAQUE_ID, ended: z.boolean() }).strict();

export const LeaveRelayShareResult = z.object({ left: z.boolean() }).strict();

export const RelayShareLeaveResponse = LeaveRelayShareResult.extend({
  ok: z.literal(true),
}).strict();

// The relay's receipt for a removal it can put back. It restores the grants
// the removal ended, as they were; it never makes a new grant or link. The
// relay forgets the receipt at `expiresAtMs`, 10 minutes after the removal.
export const RelayShareUndoReceipt = z
  .object({
    undoId: z.string().min(1).max(256),
    expiresAtMs: z.number().int().nonnegative(),
  })
  .strict();
export type RelayShareUndoReceipt = z.infer<typeof RelayShareUndoReceipt>;

export const RevokeRelayShareResult = z.object({ undo: RelayShareUndoReceipt.optional() }).strict();

export const RelayShareRevokeResponse = z.object({
  ok: z.literal(true),
  undo: RelayShareUndoReceipt.optional(),
});

export const UndoRelaySharePayload = z
  .object({
    // The workspace the removal came from.
    workspaceId: WORKSPACE_ID,
    shareId: OPAQUE_ID,
    undoId: RelayShareUndoReceipt.shape.undoId,
  })
  .strict();

export const UndoRelayShareResult = z.object({ shareId: OPAQUE_ID }).strict();

export const RelayShareUndoResponse = z.object({
  ok: z.literal(true),
  shareId: OPAQUE_ID,
});

// The main process creates the share and its first link together. The
// renderer must name the exact public level; there is no default at this
// boundary once Comment exists.
export const CreateRelayShareLinkPayload = z.union([
  z
    .object({
      workspaceId: WORKSPACE_ID,
      paths: z.array(PATH_STRING).min(1).max(100),
      versionId: z.never().optional(),
      access: SHARE_ACCESS,
    })
    .strict(),
  z
    .object({
      workspaceId: WORKSPACE_ID,
      paths: z.never().optional(),
      versionId: SHARE_VERSION_ID,
      access: z.enum(["view", "comment"]),
    })
    .strict(),
]);
export type CreateRelayShareLinkPayload = z.infer<typeof CreateRelayShareLinkPayload>;

const RELAY_SHARE_LINK_URL = z.url().max(4096);

export const CreateRelayShareLinkResult = z.object({
  shareId: OPAQUE_ID,
  grantId: OPAQUE_ID,
  url: RELAY_SHARE_LINK_URL,
});

export const AddRelayShareLinkPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    shareId: OPAQUE_ID,
    access: SHARE_ACCESS,
  })
  .strict();

export const AddRelayShareLinkResult = CreateRelayShareLinkResult;

const RELAY_SHARE_LINK_CURSOR = z.string().min(1).max(1024);

export const ListRelayShareLinksPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    cursor: RELAY_SHARE_LINK_CURSOR.optional(),
    independentGrantCursor: RELAY_SHARE_LINK_CURSOR.optional(),
  })
  .strict();

export const RelayShareLinkDependent = z.object({
  grantId: OPAQUE_ID,
  recipientUserId: z.string().min(1).max(256).nullable(),
  recipientEmail: EMAIL_STRING.nullable(),
  access: SHARE_ACCESS,
  generation: z.number().int().min(1),
  createdAtMs: z.number().int().nonnegative(),
});
export type RelayShareLinkDependent = z.infer<typeof RelayShareLinkDependent>;

const RelayShareLinkRowBase = z.object({
  subjectName: z.string().nullable().optional(),
  url: z.string().url().max(4096).nullable(),
  shareId: OPAQUE_ID,
  grantId: OPAQUE_ID,
  generation: z.number().int().min(1),
  status: z.enum(["active", "revoked"]),
  createdAtMs: z.number().int().nonnegative(),
  revokedAtMs: z.number().int().nonnegative().nullable(),
  lastUsedAtMs: z.number().int().nonnegative().nullable(),
  urlIssuedAtMs: z.number().int().nonnegative().nullable(),
  dependents: z.array(RelayShareLinkDependent).max(1000),
});

export const RelayShareLinkRow = z.union([
  RelayShareLinkRowBase.extend(RelayShareReadableState.shape),
  RelayShareLinkRowBase.extend(RelayShareDamagedState.shape),
]);
export type RelayShareLinkRow = z.infer<typeof RelayShareLinkRow>;

export const RelayShareLinkIndependentGrant = z.object({
  shareId: OPAQUE_ID,
  grantId: OPAQUE_ID,
  recipientUserId: z.string().min(1).max(256).nullable(),
  recipientEmail: EMAIL_STRING.nullable(),
  access: SHARE_ACCESS,
});
export type RelayShareLinkIndependentGrant = z.infer<typeof RelayShareLinkIndependentGrant>;

export const ListRelayShareLinksResult = z.object({
  supportedLinkAccess: z.union([
    z.tuple([z.literal("view"), z.literal("comment")]),
    z.tuple([z.literal("view"), z.literal("comment"), z.literal("edit")]),
  ]),
  preservesUrlOnWiden: z.boolean().optional(),
  links: z.array(RelayShareLinkRow).max(1000),
  independentGrants: z.array(RelayShareLinkIndependentGrant).max(1000),
  nextCursor: RELAY_SHARE_LINK_CURSOR.optional(),
  nextIndependentGrantCursor: RELAY_SHARE_LINK_CURSOR.optional(),
});
export type ListRelayShareLinksResult = z.infer<typeof ListRelayShareLinksResult>;

const RelayShareLinkMutationPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    shareId: OPAQUE_ID,
    grantId: OPAQUE_ID,
    expectedDependentGrantIds: z.array(OPAQUE_ID).max(1000),
  })
  .strict();

export const RotateRelayShareLinkPayload = RelayShareLinkMutationPayload;

export const RevokeRelayShareLinkPayload = RelayShareLinkMutationPayload;

export const RetuneRelayShareLinkPayload = RelayShareLinkMutationPayload.extend({
  access: SHARE_ACCESS,
  preserveUrl: z.boolean().optional(),
});

export const RelayShareLinkDependentConflict = z.object({
  ok: z.literal(false),
  code: z.literal("dependents_changed"),
  dependents: z.array(RelayShareLinkDependent).max(1000),
});

export const RelayShareLinkCreateResponse = CreateRelayShareLinkResult.extend({
  ok: z.literal(true),
});

export const RelayShareLinkListResponse = ListRelayShareLinksResult.extend({
  ok: z.literal(true),
});

export const RelayShareLinkRotateResponse = z.object({
  ok: z.literal(true),
  url: RELAY_SHARE_LINK_URL,
});

export const RelayShareLinkRetuneWidenResponse = z
  .object({
    ok: z.literal(true),
    access: SHARE_ACCESS.refine((access) => shareAccessRank(access) > shareAccessRank("view")),
    url: RELAY_SHARE_LINK_URL.optional(),
    direction: z.literal("widened").optional(),
  })
  .refine((value) => value.url !== undefined || value.direction === "widened");

export const RelayShareLinkRetuneNarrowResponse = z.object({
  ok: z.literal(true),
  access: SHARE_ACCESS,
  url: z.never().optional(),
  direction: z.literal("narrowed").optional(),
});

export const RelayShareLinkEndResponse = z.object({
  ok: z.literal(true),
  undo: RelayShareUndoReceipt,
});

const RelayShareLinkDependentsChangedOutcome = z
  .object({
    outcome: z.literal("dependents-changed"),
    dependents: z.array(RelayShareLinkDependent).max(1000),
  })
  .strict();

export const RotateRelayShareLinkResult = z.discriminatedUnion("outcome", [
  z
    .object({
      outcome: z.literal("rotated"),
      url: RELAY_SHARE_LINK_URL,
    })
    .strict(),
  RelayShareLinkDependentsChangedOutcome,
]);
export type RotateRelayShareLinkResult = z.infer<typeof RotateRelayShareLinkResult>;

export const RetuneRelayShareLinkResult = z.discriminatedUnion("outcome", [
  z
    .object({
      outcome: z.literal("widened"),
      url: RELAY_SHARE_LINK_URL.optional(),
    })
    .strict(),
  z.object({ outcome: z.literal("narrowed") }).strict(),
  RelayShareLinkDependentsChangedOutcome,
]);
export type RetuneRelayShareLinkResult = z.infer<typeof RetuneRelayShareLinkResult>;

export const RevokeRelayShareLinkResult = z.discriminatedUnion("outcome", [
  z.object({ outcome: z.literal("ended"), undo: RelayShareUndoReceipt }).strict(),
  RelayShareLinkDependentsChangedOutcome,
]);
export type RevokeRelayShareLinkResult = z.infer<typeof RevokeRelayShareLinkResult>;

// The window, the CLI, and MCP share these contracts. The window's payload
// also names its workspace, which main checks against the window.
export const ListRelayShareLinkAgentsPayload = ShareLinkAgentsInput.extend({
  workspaceId: WORKSPACE_ID,
}).strict();
export type ListRelayShareLinkAgentsPayload = z.infer<typeof ListRelayShareLinkAgentsPayload>;

export const RelayShareLinkAgentsResponse = z.object({
  ok: z.literal(true),
  agents: z.array(RelayShareLinkAgent.extend({ status: z.literal("active") })).max(50),
  nextCursor: RELAY_SHARE_LINK_CURSOR.nullable(),
});

export const DisconnectRelayShareLinkAgentPayload = ShareLinkAgentDisconnectInput.extend({
  workspaceId: WORKSPACE_ID,
}).strict();
export type DisconnectRelayShareLinkAgentPayload = z.infer<
  typeof DisconnectRelayShareLinkAgentPayload
>;

// Disconnect is idempotent while the link is active: a connection already
// disconnected, or retired by Reset link or by widening the link, answers with
// its row. Once End link has ended the link, the relay answers 404, as for
// any link this owner does not hold, and End has already retired its agents.
export const RelayShareLinkAgentDisconnectResponse = z.object({
  ok: z.literal(true),
  agent: RelayShareLinkAgent.extend({ status: z.enum(["disconnected", "retired"]) }),
});

export const PromoteRelayShareGrantPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    shareId: OPAQUE_ID,
    grantId: OPAQUE_ID,
    expectedParentGrantId: OPAQUE_ID,
    expectedParentGeneration: z.number().int().min(1),
  })
  .strict();
export type PromoteRelayShareGrantPayload = z.infer<typeof PromoteRelayShareGrantPayload>;

export const RevokeRelayShareGrantPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    shareId: OPAQUE_ID,
    grantId: OPAQUE_ID,
  })
  .strict();
export type RevokeRelayShareGrantPayload = z.infer<typeof RevokeRelayShareGrantPayload>;

export const RetuneRelayShareGrantPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    shareId: OPAQUE_ID,
    grantId: OPAQUE_ID,
    access: SHARE_ACCESS,
  })
  .strict();
export type RetuneRelayShareGrantPayload = z.infer<typeof RetuneRelayShareGrantPayload>;

export const RetuneRelayShareGrantResult = z
  .object({
    grantId: OPAQUE_ID,
    access: SHARE_ACCESS,
    generation: z.number().int().min(1),
    status: z.literal("active"),
    revokedAtMs: z.null(),
    parentGrantId: OPAQUE_ID.nullable(),
  })
  .strict();
export type RetuneRelayShareGrantResult = z.infer<typeof RetuneRelayShareGrantResult>;

export const RelayShareGrantRetuneResponse = RetuneRelayShareGrantResult.extend({
  ok: z.literal(true),
}).strict();

export const ResendRelayShareInvitationPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    shareId: OPAQUE_ID,
    grantId: OPAQUE_ID,
  })
  .strict();
export type ResendRelayShareInvitationPayload = z.infer<typeof ResendRelayShareInvitationPayload>;

export const ResendRelayShareInvitationResult = z.union([
  z.object({ invitationEmail: z.enum(["sent", "unavailable", "recent", "failed"]) }).strict(),
  z
    .object({
      invitationEmail: z.literal("limit"),
      invitationEmailLimit: InvitationEmailLimit.strict(),
    })
    .strict(),
]);
export type ResendRelayShareInvitationResult = z.infer<typeof ResendRelayShareInvitationResult>;

export const RelayShareInvitationResendResponse = z
  .object({ ok: z.literal(true) })
  .passthrough()
  .transform(({ ok: _ok, ...answer }) => answer)
  .pipe(ResendRelayShareInvitationResult);

const RelayShareNamedGrantTransitionBase = {
  grantId: OPAQUE_ID,
  access: SHARE_ACCESS,
  generation: z.number().int().min(1),
  parentGrantId: z.null(),
};

export const PromoteRelayShareGrantResult = z
  .object({
    ...RelayShareNamedGrantTransitionBase,
    status: z.literal("active"),
    revokedAtMs: z.null(),
  })
  .strict();
export type PromoteRelayShareGrantResult = z.infer<typeof PromoteRelayShareGrantResult>;

export const RevokeRelayShareGrantResult = z
  .object({
    ...RelayShareNamedGrantTransitionBase,
    parentGrantId: OPAQUE_ID.nullable(),
    status: z.literal("revoked"),
    revokedAtMs: z.number().int().nonnegative(),
    undo: RelayShareUndoReceipt,
  })
  .strict();
export type RevokeRelayShareGrantResult = z.infer<typeof RevokeRelayShareGrantResult>;

export const RelayShareGrantPromotionResponse = PromoteRelayShareGrantResult.extend({
  ok: z.literal(true),
}).strict();

export const RelayShareGrantRevokeResponse = RevokeRelayShareGrantResult.extend({
  ok: z.literal(true),
}).strict();
