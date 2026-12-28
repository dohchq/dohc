import { MAX_SHARE_PROPOSAL_OPS } from "@dohc/security-contract/share-proposal-bound";
import { z } from "zod";
import type { OperationTable } from "../operationTable";
import {
  EMAIL_STRING,
  OPAQUE_ID,
  PATH_STRING,
  WORKSPACE_EDITOR_TEXT,
  WORKSPACE_ID,
} from "./fields";

// ---- Share changes ----
// An edit-level recipient edits its own share view and sends the result. The
// granter reads the changes and accepts or declines them; nothing lands in
// the granter's files without that act. The user-facing noun is `changes`
// throughout; `proposal` is code and storage only.

const SHARE_PROPOSAL_ID = z.string().min(1).max(128);

// A proposal carries at most what one submit carries, and that number is
// measured rather than borrowed from a paging bound
// (`@dohc/security-contract/share-proposal-bound`; the evidence is in
// the share-submit bound test in packages/security-contract). A body over the
// cap is relay damage, not a listing this surface should try to render.
//
// This surface can hold the number because it no longer renders content to do
// it: the rows carry paths, drift and sizes, and a file's text is fetched only
// when the granter opens that file.
// Rows a share-changes listing may carry, bounding a body dohc did not write
// and must parse in one go. Same class of thing and the same number as the
// chat-share lanes' own cap (MAX_CHAT_CHANNEL_SHARE_ROWS in sharedViews.ts):
// relay-supplied rows this surface renders. Nothing here measured a smaller
// healthy range, so nothing here may state one.
const MAX_SHARE_PROPOSAL_ROWS = 4096;

export const ShareProposalState = z.enum(["open", "accepted", "declined", "withdrawn"]);
export type ShareProposalState = z.infer<typeof ShareProposalState>;

// What one op does to one file, net. A rename is a write at the after path.
export const ShareProposalOperation = z.enum(["write", "delete"]);
export type ShareProposalOperation = z.infer<typeof ShareProposalOperation>;

const ShareProposalOpIndex = z
  .number()
  .int()
  .nonnegative()
  .max(MAX_SHARE_PROPOSAL_OPS - 1);
const ShareProposalFileRow = z.object({
  // Position in the submit, dense from 0, so the last valid index is one
  // below the number of files a submit may carry.
  opIndex: ShareProposalOpIndex,
  path: PATH_STRING,
  operation: ShareProposalOperation,
  // The granter's copy changed since the recipient sent this. Accepting still
  // works; it opens a conflict with a correct three-way base.
  drifted: z.boolean(),
  // How big the incoming side is. A row states this so the granter can judge a
  // file before opening it, and so the surface never has to fetch content to
  // describe it. null for a delete and for a size the relay did not state.
  afterByteLength: z.number().int().nonnegative().nullable(),
  // True when the op creates a new file (basedOnPath === null). Used to keep
  // a new Collection's files grouped when accepting individual files.
  isNew: z.boolean().optional(),
});
type ShareProposalFileRow = z.infer<typeof ShareProposalFileRow>;

export const ShareProposalRow = z.object({
  proposalId: SHARE_PROPOSAL_ID,
  shareId: OPAQUE_ID,
  // null when the relay could not state who sent the changes. The row stays
  // listed: reviewing them is still possible, and a missing email is damage
  // to state rather than a name to invent.
  proposedByEmail: EMAIL_STRING.nullable(),
  createdAtMs: z.number().int().nonnegative(),
  // How many files, not which ones. A timer polls this listing and renders a
  // sender and a count; carrying the rows made every tick cost the relay a
  // base resolution per file of every open proposal, to build rows no surface
  // read. `readShareProposalChanges` states the rows, for the one proposal a
  // granter opened.
  ops: z.number().int().nonnegative().max(MAX_SHARE_PROPOSAL_OPS),
});
export type ShareProposalRow = z.infer<typeof ShareProposalRow>;

export const ListShareProposalsResult = z.object({
  proposals: z.array(ShareProposalRow).max(MAX_SHARE_PROPOSAL_ROWS),
});
export type ListShareProposalsResult = z.infer<typeof ListShareProposalsResult>;

export const ReadShareProposalChangesPayload = z.object({
  workspaceId: WORKSPACE_ID,
  proposalId: SHARE_PROPOSAL_ID,
});
export type ReadShareProposalChangesPayload = z.infer<typeof ReadShareProposalChangesPayload>;

export const ReadShareProposalChangesResult = z.object({
  proposedByEmail: EMAIL_STRING.nullable(),
  files: z.array(ShareProposalFileRow).max(MAX_SHARE_PROPOSAL_OPS),
  // New app folders, each with the lists its app.publish.json asks for, by the name this workspace
  // knows them. A null list isn't set up here. Null lists: dohc didn't read what the app asks for.
  // `more` means it asks for something besides lists, such as an outside service.
  apps: z
    .array(
      z.object({
        folder: PATH_STRING,
        lists: z.array(z.string().min(1).nullable()).nullable(),
        more: z.literal(true).optional(),
      }),
    )
    .max(MAX_SHARE_PROPOSAL_OPS)
    .optional(),
});
export type ReadShareProposalChangesResult = z.infer<typeof ReadShareProposalChangesResult>;

// One file's two sides, fetched when the granter opens that file.
export const ReadShareProposalFileContentPayload = z.object({
  workspaceId: WORKSPACE_ID,
  proposalId: SHARE_PROPOSAL_ID,
  // Which file, by its position in the submit. The renderer never names a
  // path: a path from the renderer is a path this process would then read, and
  // the granter's own files are what it would read them from.
  opIndex: ShareProposalOpIndex,
});
export type ReadShareProposalFileContentPayload = z.infer<
  typeof ReadShareProposalFileContentPayload
>;

export const ReadShareProposalFileContentResult = z.object({
  // The GRANTER's content now. null when the granter does not have the file,
  // or when it is not text this surface can show.
  currentText: WORKSPACE_EDITOR_TEXT.nullable(),
  // The proposal's after content. null for a delete, for binary content, for
  // content over the editor's text bound, and for content the relay would not
  // serve — every one of which the review states as "no preview" rather than
  // failing, because the granter can still decline what it cannot read.
  incomingText: WORKSPACE_EDITOR_TEXT.nullable(),
});
export type ReadShareProposalFileContentResult = z.infer<typeof ReadShareProposalFileContentResult>;

export const SettleShareProposalPayload = z.object({
  workspaceId: WORKSPACE_ID,
  proposalId: SHARE_PROPOSAL_ID,
  decision: z.enum(["accept", "decline"]),
  // Optional subset of op indices to accept. Omitted means all remaining open
  // files (accept) or declining the remaining open proposal (decline).
  opIndices: z.array(ShareProposalOpIndex).min(1).max(MAX_SHARE_PROPOSAL_OPS).optional(),
});
export type SettleShareProposalPayload = z.infer<typeof SettleShareProposalPayload>;

export const SettleShareProposalResult = z.object({
  state: z.enum(["open", "accepted", "declined"]),
});
export type SettleShareProposalResult = z.infer<typeof SettleShareProposalResult>;

// What a successful submit did. The new proposal's id is not among these
// facts: the surface re-reads its own sent changes right after, and an id that
// arrived by two routes would be two answers to one question.
const SubmitShareChangesSuccessResult = z.object({
  ok: z.literal(true),
  submitted: z.number().int().nonnegative(),
  // Local changes the submit's capture pass journaled or repaired. Repairs can
  // change the projection, so the renderer uses this count to repaint files.
  capturedLocalChanges: z.number().int().nonnegative(),
  // Files this submit did not offer because they are not part of this share.
  // The count does not distinguish a file that left the shared paths from one
  // that was never in them — both are the same fact to the person who pressed
  // send. Silently dropping them is the failure this states: some of their
  // work is not sent, and nothing says so.
  skippedOutsideShare: z.number().int().nonnegative().max(MAX_SHARE_PROPOSAL_OPS),
  // More changes are waiting than one submit carries. A flag rather than a
  // count: the scan stops AT the bound, so it never measures the remainder.
  morePending: z.boolean(),
});

// Capture happens before the relay submit. A relay failure can therefore
// leave local repair or materialization changes that the renderer still has
// to repaint. Electron does not preserve custom Error properties across
// ipcMain.handle/ipcRenderer.invoke, so the failure is an ordinary result.
const SubmitShareChangesFailureResult = z.object({
  ok: z.literal(false),
  capturedLocalChanges: z.number().int().nonnegative(),
  errorMessage: z.string(),
});

export const SubmitShareChangesResult = z.discriminatedUnion("ok", [
  SubmitShareChangesSuccessResult,
  SubmitShareChangesFailureResult,
]);
export type SubmitShareChangesResult = z.infer<typeof SubmitShareChangesResult>;

export async function resolveSubmitShareChangesResult(
  capturedLocalChanges: number,
  submit: () => Promise<{
    submitted: number;
    skippedOutsideShare: number;
    morePending: boolean;
  }>,
): Promise<SubmitShareChangesResult> {
  try {
    return SubmitShareChangesResult.parse({
      ok: true,
      ...(await submit()),
      capturedLocalChanges,
    });
  } catch (error) {
    return SubmitShareChangesResult.parse({
      ok: false,
      capturedLocalChanges,
      errorMessage: error instanceof Error ? error.message : String(error),
    });
  }
}

// A new Collection's batch is the largest write: its schema, an automations
// file, and 500 records.
const DirectWritePaths = z.array(z.string().min(1)).min(1).max(502);

// How one direct write to a Collection's own files ended (ADR 0013). A stale
// or refused write stays for Send changes.
export const DirectWriteRow = z.discriminatedUnion("result", [
  z.object({ result: z.literal("written"), paths: DirectWritePaths }),
  z.object({
    result: z.literal("stale"),
    paths: DirectWritePaths,
    stalePath: z.string().min(1),
    recoveredDraftPath: z.string().min(1).nullable(),
  }),
  z.object({ result: z.literal("refused"), paths: DirectWritePaths, reason: z.string() }),
]);
export type DirectWriteRow = z.infer<typeof DirectWriteRow>;

// One push's answer carries at most this many rows, over all its passes.
export const MAX_DIRECT_WRITE_ROWS = MAX_SHARE_PROPOSAL_OPS;
const DirectWriteRows = z.array(DirectWriteRow).max(MAX_DIRECT_WRITE_ROWS);

// What one push did. A failure is an ordinary result, for the reason a failed
// submit is one: Electron does not carry custom Error properties across IPC.
// `unavailable`: the relay knows no Edit grant of this person's on the share,
// because the owner ended the share or stopped them. `failed` keeps the writes answered before it;
// `lasting` says trying again will not help, as when the grant is not Edit.
// `pagesWaiting` counts the unsent writes when every one is a new page, so the
// Notice can say pages; otherwise null.
export const PushShareDirectWritesResult = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pushed"), writes: DirectWriteRows }),
  z.object({ status: z.literal("unavailable") }),
  z.object({
    status: z.literal("failed"),
    writes: DirectWriteRows,
    errorMessage: z.string(),
    lasting: z.boolean(),
    pagesWaiting: z.number().int().positive().nullable(),
  }),
]);
export type PushShareDirectWritesResult = z.infer<typeof PushShareDirectWritesResult>;

// A direct push main ran after a save in this share view finished.
export const ShareDirectWritesPushedEvent = z.object({
  answerId: z.uuid(),
  workspaceId: WORKSPACE_ID,
  result: PushShareDirectWritesResult,
});
export type ShareDirectWritesPushedEvent = z.infer<typeof ShareDirectWritesPushedEvent>;

const ShareDirectWriteListener = z.object({
  workspaceId: WORKSPACE_ID,
  rendererDocumentId: z.uuid(),
  subscriptionId: z.uuid(),
});
export const ShareDirectWriteDeliveryPayload = z.discriminatedUnion("action", [
  ShareDirectWriteListener.extend({ action: z.literal("listen"), listening: z.boolean() }),
  ShareDirectWriteListener.extend({
    action: z.enum(["claim", "acknowledge", "release"]),
    answerId: z.uuid(),
  }),
]);
export type ShareDirectWriteDeliveryPayload = z.infer<typeof ShareDirectWriteDeliveryPayload>;
export const shareDirectWriteDeliveryOperations = {
  updateShareDirectWriteDelivery: {
    capabilityId: "share.direct.writes.feedback",
    channel: "desktop:update-share-direct-write-delivery",
    scope: "workspace",
    guard: "trusted-sender",
    payload: ShareDirectWriteDeliveryPayload,
    result: z.boolean(),
    handlerCheck: {
      check: "shareDirectWriteDelivery.sessionWorkspaceAndDocumentMatch",
      reason:
        "Listen and claim match main's session workspace and renderer document. Acknowledgment and cleanup require that sender's exact issued subscription and claim.",
    },
  },
} satisfies OperationTable;

export interface ShareDirectWriteAnswerDelivery {
  claim(): Promise<boolean>;
  acknowledge(): Promise<boolean>;
  release(): Promise<boolean>;
}

export const MyShareChangeRow = z.object({
  proposalId: SHARE_PROPOSAL_ID,
  state: ShareProposalState,
  createdAtMs: z.number().int().nonnegative(),
  files: z.number().int().nonnegative().max(MAX_SHARE_PROPOSAL_OPS),
  accepted: z.number().int().nonnegative().max(MAX_SHARE_PROPOSAL_OPS).optional(),
});
export type MyShareChangeRow = z.infer<typeof MyShareChangeRow>;

export const ListMyShareChangesResult = z.object({
  proposals: z.array(MyShareChangeRow).max(MAX_SHARE_PROPOSAL_ROWS),
});
export type ListMyShareChangesResult = z.infer<typeof ListMyShareChangesResult>;

export const WithdrawShareChangesPayload = z.object({
  workspaceId: WORKSPACE_ID,
  proposalId: SHARE_PROPOSAL_ID,
});
export type WithdrawShareChangesPayload = z.infer<typeof WithdrawShareChangesPayload>;

export const WithdrawShareChangesResult = z.object({
  state: z.literal("withdrawn"),
});
export type WithdrawShareChangesResult = z.infer<typeof WithdrawShareChangesResult>;
