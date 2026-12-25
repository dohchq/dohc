import { z } from "zod";

// A private copy: a folder with one workspace's files, where a person or an
// agent works without changing the workspace. Its changes reach the workspace
// only through a merge a person approves in dohc.

// The most paths one answer lists. The totals count them all.
export const PRIVATE_COPY_LISTED_FILES = 1000;

// The CLI socket keeps `workspaceId` for the workspace a command runs from, so
// a copy goes by its name. Inside the copy's folder the name can be left out.
const CopyName = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[^\p{Cc}\p{Zl}\p{Zp}]*$/u, "Use a name on one line.");

export const PrivateCopyCreateInput = z
  .object({
    name: CopyName,
    // Leave the records in the workspace. Its Collections start empty here.
    empty: z.boolean().optional(),
  })
  .strict();
export type PrivateCopyCreateInput = z.infer<typeof PrivateCopyCreateInput>;

export const PrivateCopyListInput = z.object({}).strict();

export const PrivateCopyInput = z.object({ name: CopyName.optional() }).strict();
/** An MCP server runs in a workspace, never in a copy, so its tools need the name. */
export const NamedPrivateCopy = z.object({ name: CopyName }).strict();
export type PrivateCopyInput = z.infer<typeof PrivateCopyInput>;

export const PrivateCopyResolveInput = PrivateCopyInput.extend({
  // As update lists it, from the top of the copy.
  file: z.string().min(1).max(4096),
  // The copy's file as it is now, or the workspace's.
  keep: z.enum(["copy", "workspace"]),
}).strict();
export type PrivateCopyResolveInput = z.infer<typeof PrivateCopyResolveInput>;

export const PrivateCopyFinishInput = PrivateCopyInput.extend({
  discard: z.boolean().optional(),
}).strict();
export type PrivateCopyFinishInput = z.infer<typeof PrivateCopyFinishInput>;

const Paths = z.array(z.string()).max(PRIVATE_COPY_LISTED_FILES);
const Total = z.number().int().nonnegative();

export const PrivateCopyChange = z
  .object({
    path: z.string().min(1),
    change: z.enum(["added", "edited", "deleted", "moved"]),
    // Where a moved file was, and whether its content changed as well.
    from: z.string().min(1).optional(),
    edited: z.literal(true).optional(),
  })
  .strict();
export type PrivateCopyChange = z.infer<typeof PrivateCopyChange>;

export const PrivateCopyRefusal = z
  .object({
    ok: z.literal(false),
    code: z.enum([
      // No copy by that name, or none in this folder.
      "not-found",
      "name-taken",
      // The workspace can't be copied, or isn't open.
      "workspace",
      // Files changed in both places and nobody has chosen yet.
      "conflicts",
      // Finishing would throw changes away.
      "unmerged",
      // A person chose Don't merge, or nobody could answer.
      "declined",
      // A file changed after someone looked at it. Nothing was written.
      "changed",
      "busy",
      // The merge wrote some files, then failed.
      "stopped",
      "failed",
    ]),
    reason: z.string().min(1),
    paths: Paths.optional(),
  })
  .strict();
export type PrivateCopyRefusal = z.infer<typeof PrivateCopyRefusal>;

const answer = <Shape extends z.ZodRawShape>(shape: Shape) =>
  z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), ...shape }).strict(),
    PrivateCopyRefusal,
  ]);

const records = {
  // What each Collection held when the copy last took its records, as an
  // ordinary SQLite database. Nothing carries them back to the workspace.
  records: z
    .array(
      z
        .object({
          name: z.string().min(1),
          file: z.string().min(1),
          savedAtMs: z.number().int().nonnegative(),
        })
        .strict(),
    )
    .max(PRIVATE_COPY_LISTED_FILES),
  // Collections whose records didn't come now. The copy keeps any it had.
  recordsLeftOut: z
    .array(z.object({ name: z.string().min(1), reason: z.string().min(1) }).strict())
    .max(PRIVATE_COPY_LISTED_FILES),
};
const PrivateCopyRecords = z.object(records);
export type PrivateCopyRecords = z.infer<typeof PrivateCopyRecords>;

export const PrivateCopyCreateResult = answer({
  name: z.string().min(1),
  workspace: z.string().min(1),
  folder: z.string().min(1),
  files: Total,
  // In the workspace but not in the copy, or in the copy but never merged.
  leftOut: Paths,
  leftOutTotal: Total,
  ...records,
});
export type PrivateCopyCreateResult = z.infer<typeof PrivateCopyCreateResult>;

// The last time dohc asked a person about a merge. Absent when it never did.
const lastMerge = z
  .object({
    askedAtMs: z.number().int().nonnegative(),
    // "declined": a person chose Don't merge. "changed": they approved, but a file
    // was no longer what they saw. "stopped": only some files merged. "failed":
    // nothing merged for another cause. reason says why for each.
    // "unknown": the question ended without an answer dohc could keep, as when
    // it closed.
    state: z.enum(["waiting", "merged", "declined", "changed", "stopped", "failed", "unknown"]),
    files: Total.optional(),
    // Files the person left out of the merge.
    leftOut: Total.optional(),
    reason: z.string().min(1).optional(),
  })
  .strict()
  .optional();
export type PrivateCopyLastMerge = NonNullable<z.infer<typeof lastMerge>>;

export const PrivateCopyListResult = answer({
  copies: z.array(
    z
      .object({
        name: z.string().min(1),
        workspace: z.string().min(1),
        folder: z.string().min(1),
        createdAtMs: z.number().int().nonnegative(),
        // "incomplete": dohc stopped while making it. "missing": its folder is gone.
        state: z.enum(["ready", "incomplete", "missing"]),
        mergeStopped: z.boolean(),
        lastMerge,
      })
      .strict(),
  ),
});
export type PrivateCopyListResult = z.infer<typeof PrivateCopyListResult>;

export const PrivateCopyUpdateResult = answer({
  name: z.string().min(1),
  // Files the workspace changed since the last update.
  updated: Total,
  conflicts: Paths,
  // Files the workspace still has but the copy can't take now, such as one that
  // grew over History's limit. The copy keeps what it had.
  notUpdated: Paths,
  ...records,
});
export type PrivateCopyUpdateResult = z.infer<typeof PrivateCopyUpdateResult>;

export const PrivateCopyReviewResult = answer({
  name: z.string().min(1),
  workspace: z.string().min(1),
  folder: z.string().min(1),
  workspaceFolder: z.string().min(1),
  changes: z.array(PrivateCopyChange).max(PRIVATE_COPY_LISTED_FILES),
  changesTotal: Total,
  conflicts: Paths,
  // What a merge leaves behind: files that never leave the copy, and changes the
  // workspace can't take.
  notMerged: Paths,
  // A merge stopped partway, so the workspace has only some of its files.
  mergeStopped: z.boolean(),
  lastMerge,
});
export type PrivateCopyReviewResult = z.infer<typeof PrivateCopyReviewResult>;

export const PrivateCopyResolveResult = answer({
  name: z.string().min(1),
  path: z.string().min(1),
  conflicts: Paths,
});
export type PrivateCopyResolveResult = z.infer<typeof PrivateCopyResolveResult>;

const PrivateCopyMerged = z
  .object({
    ok: z.literal(true),
    outcome: z.literal("merged"),
    name: z.string().min(1),
    workspace: z.string().min(1),
    changes: z.array(PrivateCopyChange).max(PRIVATE_COPY_LISTED_FILES),
    changesTotal: Total,
    // The person left these out, so they stay in the copy.
    notApproved: Paths,
    notApprovedTotal: Total,
    // As review lists it.
    notMerged: Paths,
  })
  .strict();
// The workspace already has it all, so dohc asked nobody.
const PrivateCopyNothingToMerge = z
  .object({
    ok: z.literal(true),
    outcome: z.literal("nothing"),
    name: z.string().min(1),
    workspace: z.string().min(1),
    notMerged: Paths,
  })
  .strict();
// An agent dohc started has a time limit, and a person takes the time they
// need, so its merge answers once dohc has asked.
const PrivateCopyMergeAsked = z
  .object({
    ok: z.literal(true),
    outcome: z.literal("asked"),
    message: z.string().min(1),
    name: z.string().min(1),
    workspace: z.string().min(1),
    asked: z.array(PrivateCopyChange).max(PRIVATE_COPY_LISTED_FILES),
    askedTotal: Total,
    notMerged: Paths,
  })
  .strict();
/** What a person's answer came to. */
export const PrivateCopyMergeAnswer = z.discriminatedUnion("ok", [
  PrivateCopyMerged,
  PrivateCopyRefusal,
]);
export type PrivateCopyMergeAnswer = z.infer<typeof PrivateCopyMergeAnswer>;
export const PrivateCopyMergeResult = z.discriminatedUnion("ok", [
  z.discriminatedUnion("outcome", [
    PrivateCopyMerged,
    PrivateCopyNothingToMerge,
    PrivateCopyMergeAsked,
  ]),
  PrivateCopyRefusal,
]);
export type PrivateCopyMergeResult = z.infer<typeof PrivateCopyMergeResult>;

export const PrivateCopyFinishResult = answer({
  name: z.string().min(1),
  folder: z.string().min(1),
  // False when the folder was gone, or isn't the one dohc made.
  trashed: z.boolean(),
});
export type PrivateCopyFinishResult = z.infer<typeof PrivateCopyFinishResult>;
