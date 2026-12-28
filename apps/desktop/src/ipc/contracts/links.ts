import { WorkRecordId, WorkReference } from "@dohc/workspace-contracts/links";
import { z } from "zod";
import type { OperationTable } from "../operationTable";
import { OPAQUE_ID, PATH_STRING, SAFE_RELATIVE_PATH, USAGE_COUNT, WORKSPACE_ID } from "./fields";
import { WorkspaceActivatedMessage } from "./workspaces";

// Work links: <server origin>/l/<work reference>. The renderer names only the
// message; main finds the workspace's server and mints the reference. A
// workspace that does not sync has no server and gives no link.
export const MakeMessageLinkPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    messageId: OPAQUE_ID,
  })
  .strict();
export type MakeMessageLinkPayload = z.infer<typeof MakeMessageLinkPayload>;
export const MakeMessageLinkResult = z
  .object({ url: z.string().min(1).max(2_048) })
  .strict()
  .nullable();
export type MakeMessageLinkResult = z.infer<typeof MakeMessageLinkResult>;
// Only the window's open workspace may ask. Main tries it first, then the
// other workspaces on the link's server, because main owns which workspace a
// window switches to.
export const ResolveWorkLinkPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    url: z.string().min(1).max(2_048),
  })
  .strict();
export type ResolveWorkLinkPayload = z.infer<typeof ResolveWorkLinkPayload>;
// The message a work link names, in a workspace on this computer. Null when no
// workspace on this computer that syncs with the link's server holds it.
export const WorkLinkPlace = WorkspaceActivatedMessage.extend({
  workspaceId: WORKSPACE_ID,
}).strict();
export type WorkLinkPlace = z.infer<typeof WorkLinkPlace>;
export function encodeTransactionalRecordKey(recordId: unknown): string | undefined {
  const id = WorkRecordId.safeParse(recordId);
  return id.success ? JSON.stringify(id.data) : undefined;
}

export const CurrentWorkTarget = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("file"),
      path: SAFE_RELATIVE_PATH,
      expectedObjectId: OPAQUE_ID.optional(),
    })
    .strict(),
  z.object({ kind: z.literal("app"), path: SAFE_RELATIVE_PATH }).strict(),
  z
    .object({
      kind: z.literal("data"),
      datasetPath: SAFE_RELATIVE_PATH,
      expectedDatasetId: OPAQUE_ID,
      tableId: OPAQUE_ID,
      recordId: WorkRecordId.optional(),
    })
    .strict(),
]);
export type CurrentWorkTarget = z.infer<typeof CurrentWorkTarget>;
const RequiredCopy = z.enum(["starting-copy", "other-version"]).optional();
/** Where a file that needs a large transfer is on its way between computers. */
export const LargeFileSync = z.discriminatedUnion("state", [
  z.object({ state: z.literal("local") }).strict(),
  z.object({ state: z.literal("paused") }).strict(),
  z.object({ state: z.literal("unknown") }).strict(),
  // The relay has no upload for this file yet.
  z.object({ state: z.literal("waiting") }).strict(),
  z
    .object({
      state: z.literal("moving"),
      percent: z.number().int().min(0).max(100),
      requiredCopy: RequiredCopy,
    })
    .strict(),
  // The server has it, and this computer doesn't yet.
  z.object({ state: z.literal("sent") }).strict(),
  z.object({ state: z.literal("unsupported"), requiredCopy: RequiredCopy }).strict(),
  z
    .object({
      state: z.literal("no-room"),
      byteLength: USAGE_COUNT,
      requiredCopy: RequiredCopy,
      usage: z.object({ usedBytes: USAGE_COUNT, limitBytes: USAGE_COUNT }).strict(),
    })
    .strict(),
  z.object({ state: z.literal("refused"), requiredCopy: RequiredCopy }).strict(),
]);
export type LargeFileSync = z.infer<typeof LargeFileSync>;
export const MAX_MISSING_WIDGETS = 512;
export const LargeFileSyncResult = z
  .object({
    files: z.array(z.object({ path: PATH_STRING, sync: LargeFileSync }).strict()),
    missing: z.array(z.object({ reference: WorkReference, sync: LargeFileSync }).strict()),
  })
  .strict();
export type LargeFileSyncResult = z.infer<typeof LargeFileSyncResult>;

export const workLinkOperations = {
  makeMessageLink: {
    capabilityId: "chat.message.link",
    scope: "workspace",
    channel: "desktop:make-message-link",
    payload: MakeMessageLinkPayload,
    result: MakeMessageLinkResult,
    guard: "active-workspace",
    inactiveMessage: "Chats stopped because this window changed workspaces.",
  },
  resolveWorkLink: {
    capabilityId: "work.link.resolve",
    scope: "workspace",
    channel: "desktop:resolve-work-link",
    payload: ResolveWorkLinkPayload,
    result: WorkLinkPlace.nullable(),
    guard: "active-workspace",
    inactiveMessage: "This window changed workspaces.",
  },
  makeWorkReference: {
    capabilityId: "work.reference.make",
    scope: "workspace",
    channel: "desktop:make-work-reference",
    payload: z.object({ workspaceId: WORKSPACE_ID, target: CurrentWorkTarget }).strict(),
    result: WorkReference,
    guard: "active-workspace",
    inactiveMessage: "This window changed workspaces.",
  },
  // The files over 10 MB that aren't on every computer yet. `references` are the widgets
  // that found no file, and those still waiting for one from another computer come back.
  listLargeFiles: {
    capabilityId: "file.list",
    reads: true,
    scope: "workspace",
    channel: "desktop:list-large-files",
    payload: z
      .object({
        workspaceId: WORKSPACE_ID,
        versionId: z.string().min(1).max(512),
        paths: z.array(PATH_STRING).max(MAX_MISSING_WIDGETS),
        references: z.array(WorkReference).max(MAX_MISSING_WIDGETS),
      })
      .strict(),
    result: LargeFileSyncResult,
    guard: "active-workspace",
    inactiveMessage: "This window changed workspaces.",
  },
} as const satisfies OperationTable;
