import { z } from "zod";
import { WORKSPACE_ID } from "./contracts/fields";
import type { OperationTable } from "./operationTable";

const FOLDER = z.string().min(1).max(4096);
export const MAX_COPY_NAMES = 20;

/** How many, and the first few by path. */
export const CopyNames = z
  .object({
    count: z.number().int().nonnegative(),
    names: z.array(z.string()).max(MAX_COPY_NAMES),
  })
  .strict();
export type CopyNames = z.infer<typeof CopyNames>;

const LeftOut = z
  .object({
    secrets: CopyNames,
    untracked: CopyNames,
    ignoredFolders: CopyNames,
    links: CopyNames,
    folderRules: CopyNames,
    other: CopyNames,
  })
  .strict();
export type WorkspaceCopyLeftOut = z.infer<typeof LeftOut>;

const COLLECTION_NAME = z.string().min(1).max(4096);
export const CopiedCollection = z
  .object({
    name: COLLECTION_NAME,
    /** When this computer last brought its records up to date. */
    savedAtMs: z.number().int().nonnegative(),
    /** Known pending changes that stay in the original workspace. */
    unsent: z.number().int().nonnegative(),
    unsentIncomplete: z.literal(true).optional(),
  })
  .strict();
export type CopiedCollection = z.infer<typeof CopiedCollection>;

export const CollectionLeft = z
  .object({
    name: COLLECTION_NAME,
    reason: z.enum([
      "signed-out",
      "no-copy",
      "archived",
      "not-moved",
      "rules",
      "duplicate",
      "failed",
    ]),
  })
  .strict();
export type CollectionLeft = z.infer<typeof CollectionLeft>;

export const WorkspaceCopyPreview = z
  .object({
    /** An unused folder. Null when the person must choose one. */
    destination: FOLDER.nullable(),
    files: z.number().int().nonnegative(),
    canvases: z.number().int().nonnegative(),
    canvasesLeft: CopyNames,
    automations: z.number().int().nonnegative(),
    automationsLeft: CopyNames,
    collections: z.array(CopiedCollection),
    collectionsLeft: z.array(CollectionLeft),
    leftOut: LeftOut,
  })
  .strict();
export type WorkspaceCopyPreview = z.infer<typeof WorkspaceCopyPreview>;

export const WorkspaceCopyResult = z
  .object({
    workspaceId: WORKSPACE_ID,
    rootPath: FOLDER,
    files: z.number().int().nonnegative(),
    canvases: z.number().int().nonnegative(),
    collections: z.array(CopiedCollection),
    collectionsLeft: z.array(CollectionLeft),
    automationsOff: CopyNames,
    automationsLeft: CopyNames,
    canvasesLeft: CopyNames,
    widgetsLeft: z.number().int().nonnegative(),
    leftOut: LeftOut,
  })
  .strict();
export type WorkspaceCopyResult = z.infer<typeof WorkspaceCopyResult>;

const INACTIVE = "This window changed workspaces. Open the workspace again to copy it.";

export const workspaceCopyOperations = {
  previewWorkspaceCopy: {
    capabilityId: "workspace.copy.preview",
    scope: "workspace",
    channel: "desktop:preview-workspace-copy",
    payload: z.object({ workspaceId: WORKSPACE_ID }).strict(),
    result: WorkspaceCopyPreview,
    guard: "active-workspace",
    inactiveMessage: INACTIVE,
    reads: true,
  },
  copyWorkspace: {
    capabilityId: "workspace.copy.create",
    scope: "workspace",
    channel: "desktop:copy-workspace",
    payload: z.object({ workspaceId: WORKSPACE_ID, destination: FOLDER }).strict(),
    result: WorkspaceCopyResult,
    guard: "active-workspace",
    inactiveMessage: INACTIVE,
  },
} as const satisfies OperationTable;
