import { z } from "zod";

// A copy of a share, or of a joined workspace, on this computer after the
// share or the membership ended. A person can move the whole copy to the
// trash, or keep its files as their own. The window and the CLI send the same
// requests and get the same answers.

// The most file names one preview lists. `unsentTotal` counts them all.
export const ENDED_COPY_LISTED_FILES = 100;

// `copyId` is the copy's workspace id. The CLI socket keeps `workspaceId` for
// the workspace a command runs from.
export const EndedCopyInput = z.object({ copyId: z.string().min(1).max(500) }).strict();
export type EndedCopyInput = z.infer<typeof EndedCopyInput>;

export const EndedCopyActionInput = EndedCopyInput.extend({
  // From the preview. It works once, for the copy as the preview found it.
  previewToken: z.string().min(1).max(100),
}).strict();
export type EndedCopyActionInput = z.infer<typeof EndedCopyActionInput>;

const EndedCopyRefusal = z
  .object({
    ok: z.literal(false),
    code: z.enum([
      // Not a copy whose share this computer recorded as ended.
      "not-ended",
      // The server says the share is open.
      "still-shared",
      // The server gave no answer about this share for this account.
      "unverified",
      // The folder is not the copy dohc made, or not one dohc may move.
      "folder",
      // Something else is using or changing the copy.
      "busy",
      // The copy or its share changed since the preview, or the preview is old.
      "preview-changed",
      // The step failed. The files stay where they were.
      "failed",
    ]),
    reason: z.string().min(1),
  })
  .strict();
export type EndedCopyRefusal = z.infer<typeof EndedCopyRefusal>;

export const EndedCopyPreview = z
  .object({
    ok: z.literal(true),
    copyId: z.string().min(1),
    name: z.string().min(1),
    // The folder on disk, after every link.
    folder: z.string().min(1),
    membership: z.boolean(),
    // Files on this computer that differ from what the share last sent, or that
    // the server never confirmed it received.
    unsent: z.array(z.string()).max(ENDED_COPY_LISTED_FILES),
    unsentTotal: z.number().int().nonnegative(),
    // False when dohc could not compare every file.
    unsentComplete: z.boolean(),
    // Copies dohc set aside inside the folder when it replaced a file, and the
    // folders they are in. They may hold edits the owner never got, and both
    // actions move them to the trash.
    recoveryCopies: z.number().int().nonnegative(),
    recoveryFolders: z.array(z.string()),
    // Typing that never reached a file. It stays in Notices.
    typing: z.boolean(),
    // Secrets saved for this copy on this computer. Both actions delete them.
    secrets: z.boolean(),
    previewToken: z.string().min(1),
  })
  .strict();
export type EndedCopyPreview = z.infer<typeof EndedCopyPreview>;

export const EndedCopyPreviewResult = z.discriminatedUnion("ok", [
  EndedCopyPreview,
  EndedCopyRefusal,
]);
export type EndedCopyPreviewResult = z.infer<typeof EndedCopyPreviewResult>;

export const EndedCopyActionResult = z.discriminatedUnion("ok", [
  z
    .object({
      ok: z.literal(true),
      name: z.string().min(1),
      folder: z.string().min(1),
      // Set when a last step failed after the files were safe where they belong.
      warning: z.string().min(1).optional(),
    })
    .strict(),
  EndedCopyRefusal,
]);
export type EndedCopyActionResult = z.infer<typeof EndedCopyActionResult>;
