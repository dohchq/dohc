import { z } from "zod";
import { WorkReference } from "@dohc/workspace-contracts/links";
import type { OperationTable } from "./operationTable";

const workspaceId = z.string().min(1).max(256);
const path = z.string().min(1).max(4096);
const inactiveMessage = "This workspace is no longer open in this window.";

/** Why a file with a widget on a canvas doesn't move into or out of the canvas's folder. */
export const CanvasFileStay = z.enum([
  "another-persons",
  "kept-out",
  "part-of",
  "other-sketch",
  "too-large",
  "name-taken",
  "was-list",
  "rules",
  "not-main",
  "changed",
  "unsaved",
  "canvas-linked",
  "canvas-group",
  "people-changed",
  "shared",
  "shared-there",
  "unchecked",
  "stopped",
]);
export type CanvasFileStay = z.infer<typeof CanvasFileStay>;

// Two accounts can show one address, so `id` tells people apart.
const CanvasPerson = z.object({ id: z.string(), name: z.string() });
export type CanvasPerson = z.infer<typeof CanvasPerson>;

/**
 * One file as the Share dialog showed it: its widget's reference, which names the file itself, and
 * its path. `backTo` is the path it came from, for a move out of the canvas's folder again.
 */
export const CanvasFile = z
  .object({ reference: WorkReference, path, backTo: path.optional() })
  .strict();
export type CanvasFile = z.infer<typeof CanvasFile>;

/** Main asks each window on a workspace whether an editor holds unsaved text for a file. */
export const EditorDraftsAskedEvent = z.object({
  workspaceId,
  askId: z.uuid(),
  path,
  /** Save it first. */
  save: z.boolean(),
});
export type EditorDraftsAskedEvent = z.infer<typeof EditorDraftsAskedEvent>;

export const canvasFileMoveOperations = {
  // Answers for each file, in order: null when it can move now.
  checkCanvasFileMoves: {
    capabilityId: "file.move",
    channel: "desktop:check-canvas-file-moves",
    reads: true,
    scope: "workspace",
    guard: "active-workspace",
    inactiveMessage,
    payload: z.object({ workspaceId, canvasId: z.uuid(), files: z.array(CanvasFile) }),
    // `people`: who can open each file in the canvas's folder, when it can move.
    result: z.object({
      stays: z.array(CanvasFileStay.nullable()),
      people: z.array(z.array(CanvasPerson)),
    }),
  },
  moveCanvasFile: {
    capabilityId: "file.move",
    channel: "desktop:move-canvas-file",
    scope: "workspace",
    guard: "trusted-sender",
    handlerCheck: {
      check:
        "workspaceFileMutationOwner.runAdmittedMutation + moveWorkspacePathByHand/withExclusiveWorkspaceOperation",
      reason:
        "The mutation owner retains renderer admission, writable/share checks, and its mutation lease.",
    },
    // `people`: the `id` of each person the dialog named for this file. Anyone else, and it stays.
    payload: z.object({
      workspaceId,
      canvasId: z.uuid(),
      moveId: z.uuid(),
      file: CanvasFile,
      people: z.array(z.string()),
    }),
    result: z.union([z.object({ path }).strict(), z.object({ stays: CanvasFileStay }).strict()]),
  },
  // The dialog that asked for the move closed. A move already on disk stays.
  stopCanvasFileMove: {
    capabilityId: "file.move",
    channel: "desktop:stop-canvas-file-move",
    scope: "workspace",
    guard: "active-workspace",
    inactiveMessage,
    payload: z.object({ workspaceId, moveId: z.uuid() }),
  },
  answerEditorDrafts: {
    capabilityId: "file.move",
    channel: "desktop:answer-editor-drafts",
    scope: "workspace",
    guard: "active-workspace",
    inactiveMessage,
    payload: z.object({ workspaceId, askId: z.uuid(), unsaved: z.boolean() }),
  },
} satisfies OperationTable;
