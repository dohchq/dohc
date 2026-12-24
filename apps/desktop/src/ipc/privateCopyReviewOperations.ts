import { PrivateCopyChange, PrivateCopyMergeResult } from "@dohc/workspace-contracts/private-copy";
import { z } from "zod";
import type { OperationTable } from "./operationTable";

// The merges of private copies that wait for a person. Only a window can list,
// read or answer them: an agent that could would approve its own work.

/** The most files one review lists. It counts the others. */
export const PRIVATE_COPY_REVIEW_FILES = 2500;

const workspace = { workspaceId: z.string().min(1).max(256) };
const review = { ...workspace, reviewId: z.uuid() };
const fileIndex = z.number().int().nonnegative();
const total = z.number().int().nonnegative();

const ListPrivateCopyReviewsResult = z.object({
  reviews: z.array(
    z.object({ reviewId: z.uuid(), name: z.string(), files: total, askedAtMs: total }).strict(),
  ),
});
export type ListPrivateCopyReviewsResult = z.infer<typeof ListPrivateCopyReviewsResult>;

const ReadPrivateCopyReviewResult = z
  .object({
    name: z.string(),
    workspace: z.string(),
    workspaceFolder: z.string(),
    folder: z.string(),
    files: z
      .array(
        PrivateCopyChange.extend({
          // Files with the same number merge together or not at all.
          together: fileIndex,
          // The folder of the Document Collection whose record this page is.
          records: z.string().optional(),
        }).strict(),
      )
      .max(PRIVATE_COPY_REVIEW_FILES),
    // What each file that isn't listed merges together with.
    unlisted: z.array(fileIndex),
    notMerged: z.array(z.string()).max(PRIVATE_COPY_REVIEW_FILES),
    notMergedTotal: total,
  })
  .strict();
export type ReadPrivateCopyReviewResult = z.infer<typeof ReadPrivateCopyReviewResult>;

const ReadPrivateCopyReviewFileResult = z.discriminatedUnion("state", [
  // Null where that side has no file.
  z
    .object({
      state: z.literal("text"),
      before: z.string().nullable(),
      after: z.string().nullable(),
    })
    .strict(),
  // "changed": it no longer is what dohc asked about, so merging would refuse.
  z.object({ state: z.enum(["binary", "large", "changed"]) }).strict(),
]);
export type ReadPrivateCopyReviewFileResult = z.infer<typeof ReadPrivateCopyReviewFileResult>;

const SettlePrivateCopyReviewPayload = z
  .object({
    ...review,
    decision: z.enum(["merge", "decline"]),
    // The files to leave in the copy, each by what it merges together with.
    leaveOut: z.array(fileIndex).optional(),
  })
  .strict();
export type SettlePrivateCopyReviewPayload = z.infer<typeof SettlePrivateCopyReviewPayload>;

const inWindow = {
  scope: "workspace",
  guard: "active-workspace",
  inactiveMessage:
    "dohc stopped this because the window changed workspaces. The merge still waits.",
} as const;

export const privateCopyReviewOperations = {
  listPrivateCopyReviews: {
    ...inWindow,
    capabilityId: "device.private.copy.reviews.list",
    channel: "desktop:list-private-copy-reviews",
    reads: true,
    payload: z.object(workspace).strict(),
    result: ListPrivateCopyReviewsResult,
  },
  readPrivateCopyReview: {
    ...inWindow,
    capabilityId: "device.private.copy.review.read",
    channel: "desktop:read-private-copy-review",
    reads: true,
    payload: z.object(review).strict(),
    result: ReadPrivateCopyReviewResult,
  },
  readPrivateCopyReviewFile: {
    ...inWindow,
    capabilityId: "device.private.copy.review.file.read",
    channel: "desktop:read-private-copy-review-file",
    reads: true,
    payload: z.object({ ...review, file: fileIndex }).strict(),
    result: ReadPrivateCopyReviewFileResult,
  },
  showPrivateCopyFolder: {
    ...inWindow,
    capabilityId: "device.private.copy.folder.show",
    channel: "desktop:show-private-copy-folder",
    payload: z.object(review).strict(),
    result: z.void(),
  },
  settlePrivateCopyReview: {
    ...inWindow,
    capabilityId: "device.private.copy.review.settle",
    channel: "desktop:settle-private-copy-review",
    payload: SettlePrivateCopyReviewPayload,
    result: PrivateCopyMergeResult,
  },
} satisfies OperationTable;
