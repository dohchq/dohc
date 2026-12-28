import { isNormalizedRelativePath } from "@dohc/workspace-contracts/collection-values";
import { z } from "zod";
import type { OperationTable } from "../operationTable";
import { OPAQUE_ID, PATH_STRING, WORKSPACE_ID, WorkspaceIdPayload } from "./fields";

export const LiveDraftRecoveryRecord = z
  .object({
    recordId: z.string().regex(/^[a-f0-9]{64}$/),
    path: PATH_STRING.refine(isNormalizedRelativePath),
    objectId: z.string().min(1).max(512),
    text: z.string(),
    updateBase64: z.string(),
    // The text of a file deleted outside dohc.
    reason: z.literal("deleted").optional(),
  })
  .strict();
export type LiveDraftRecoveryRecord = z.infer<typeof LiveDraftRecoveryRecord>;
export const LiveDraftRecoveryChangedEvent = z
  // `kept` names a page whose unsaved text a version change just set aside.
  .object({ workspaceId: WORKSPACE_ID, kept: PATH_STRING.optional() })
  .strict();
export type LiveDraftRecoveryChangedEvent = z.infer<typeof LiveDraftRecoveryChangedEvent>;
const SET_ASIDE_DRAFT_KEY = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
export const SetAsideDraftFile = z.object({ key: SET_ASIDE_DRAFT_KEY, raw: z.string() }).strict();
export type SetAsideDraftFile = z.infer<typeof SetAsideDraftFile>;
export const SetAsideDraftChange = z
  .object({
    key: SET_ASIDE_DRAFT_KEY,
    raw: z.string().nullable(),
    // The person removed its workspace from dohc and agreed to lose the draft.
    workspaceRemoved: z.boolean().optional(),
  })
  .strict();
export type SetAsideDraftChange = z.infer<typeof SetAsideDraftChange>;
export const setAsideDraftOperations = {
  listSetAsideDrafts: {
    capabilityId: "document.aside.list",
    scope: "device",
    channel: "desktop:list-set-aside-drafts",
    payload: z.object({}).strict(),
    result: z.array(SetAsideDraftFile),
    guard: "trusted-sender",
  },
  writeSetAsideDraft: {
    capabilityId: "document.aside.write",
    scope: "device",
    channel: "desktop:write-set-aside-draft",
    payload: z
      .object({ key: SET_ASIDE_DRAFT_KEY, raw: z.string(), ifCurrent: z.string().nullable() })
      .strict(),
    result: z.boolean(),
    guard: "trusted-sender",
  },
  removeSetAsideDraft: {
    capabilityId: "document.aside.remove",
    scope: "device",
    channel: "desktop:remove-set-aside-draft",
    payload: z.object({ key: SET_ASIDE_DRAFT_KEY, ifCurrent: z.string() }).strict(),
    result: z.boolean(),
    guard: "trusted-sender",
  },
  moveSetAsideDrafts: {
    capabilityId: "document.aside.move",
    scope: "device",
    channel: "desktop:move-set-aside-drafts",
    payload: z
      .object({
        workspaceId: WORKSPACE_ID,
        changes: z.array(
          z.union([
            z
              .object({
                id: z.string(),
                kind: z.enum(["file", "folder"]),
                fromPath: PATH_STRING,
                toPath: PATH_STRING,
              })
              .strict(),
            z
              .object({
                id: z.string(),
                kind: z.enum(["create-file", "create-folder", "delete-file", "delete-folder"]),
                path: PATH_STRING,
              })
              .strict(),
          ]),
        ),
      })
      .strict(),
    result: z.null(),
    guard: "trusted-sender",
  },
} as const satisfies OperationTable;
export const DiscardLiveDraftRecoveryPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    path: PATH_STRING.refine(isNormalizedRelativePath),
    objectId: z.string().min(1).max(512),
    snapshotSha256: z.string().regex(/^[a-f0-9]{64}$/),
    discardedAtMs: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    recordId: LiveDraftRecoveryRecord.shape.recordId.optional(),
  })
  .strict();
export const TypingRecoveryFailureSchema = z
  .object({
    kind: z.enum(["checkpoint", "import"]),
    path: z.string(),
    detail: z.string(),
    checkpointId: z.string().min(1).optional(),
    reason: z.enum(["author-refused", "invalid-author", "history-missing"]).optional(),
  })
  .strict();
export const liveDraftRecoveryOperations = {
  typingRecovery: {
    capabilityId: "document.typing.recovery",
    channel: "desktop:typing-recovery",
    payload: z.discriminatedUnion("action", [
      z.object({ workspaceId: WORKSPACE_ID, action: z.enum(["read", "flush", "retry"]) }).strict(),
      z
        .object({
          workspaceId: WORKSPACE_ID,
          action: z.enum(["copy", "discard", "dismiss"]),
          checkpointId: z.string().min(1).max(512),
        })
        .strict(),
    ]),
    result: z.union([
      z
        .object({
          failures: z.array(TypingRecoveryFailureSchema),
          outcome: z.enum(["copied", "discarded", "missing"]).optional(),
        })
        .strict(),
      z
        .object({
          failures: z.array(TypingRecoveryFailureSchema),
          outcome: z.enum(["replayed", "covered"]),
          momentId: z.null(),
        })
        .strict(),
      z
        .object({
          failures: z.array(TypingRecoveryFailureSchema),
          outcome: z.literal("imported"),
          momentId: OPAQUE_ID,
        })
        .strict(),
    ]),
    guard: "active-workspace",
    scope: "workspace",
    inactiveMessage: "This window changed workspaces.",
  },
  listLiveDraftRecovery: {
    capabilityId: "document.draft.list",
    channel: "desktop:list-live-draft-recovery",
    reads: true,
    payload: WorkspaceIdPayload.strict(),
    result: z.array(LiveDraftRecoveryRecord),
    guard: "active-workspace",
    scope: "workspace",
    inactiveMessage: "This window changed workspaces.",
  },
  discardLiveDraftRecovery: {
    capabilityId: "document.draft.discard",
    channel: "desktop:discard-live-draft-recovery",
    payload: DiscardLiveDraftRecoveryPayload,
    result: z.array(LiveDraftRecoveryRecord),
    guard: "active-workspace",
    scope: "workspace",
    inactiveMessage: "This window changed workspaces.",
  },
} satisfies OperationTable;
