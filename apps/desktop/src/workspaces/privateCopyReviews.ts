import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
  PrivateCopyChange,
  PrivateCopyMergeAnswer,
} from "@dohc/workspace-contracts/private-copy";
import {
  PRIVATE_COPY_REVIEW_FILES,
  type ListPrivateCopyReviewsResult,
  type ReadPrivateCopyReviewFileResult,
  type ReadPrivateCopyReviewResult,
  type SettlePrivateCopyReviewPayload,
} from "../ipc/privateCopyReviewOperations";
import { stepsTogether, type CopyStep, type FileContent } from "./privateCopyFiles";
import { errorMessage } from "./workspaceError";
import { WORKSPACE_TEXT_EDITOR_MAX_BYTES } from "./workspaceTextLimits";

// Merges of private copies that wait for a person. A window that shows the
// workspace lists them, shows each file, and sends the answer. Nothing else can
// answer, so an agent that asks can't approve its own work.

export interface WaitingMerge {
  copy: { id: string; name: string; rootPath: string };
  workspace: { workspaceId: string; name: string; rootPath: string };
  /** In the order the merge writes them. */
  steps: readonly CopyStep[];
  notMerged: readonly string[];
  askedAtMs: number;
  /** Keeps that dohc asked, in place of the last answer. */
  asked(): Promise<void>;
  /** Writes the files the person chose, once each is still what they saw. */
  merge(chosen: readonly CopyStep[]): Promise<PrivateCopyMergeAnswer>;
  /** Keeps what a person's answer came to, for whoever asks later. */
  answered(answer: PrivateCopyMergeAnswer): Promise<void>;
}

export interface PrivateCopyReviewsDependencies {
  /** The merges that wait for this workspace changed. */
  changed(workspaceId: string): void;
  /** Makes sure a window shows the workspace, so there is somewhere to answer. */
  show(workspaceId: string): Promise<void>;
  /** A person's answer couldn't be saved. The merge itself is done. */
  report(error: unknown): void;
}

/** A question for a person, as whoever asked follows it. */
export interface AskedMerge {
  /**
   * Resolves once dohc has a window for it: true while a person has yet to
   * answer, false when `answer` is there or on its way.
   */
  open: Promise<boolean>;
  /** Resolves after the merge. */
  answer: Promise<PrivateCopyMergeAnswer>;
}

interface Review extends WaitingMerge {
  id: string;
  /** For each step, the first of the steps it can only merge together with. */
  together: readonly number[];
  /** Until dohc saved that it asked, the last answer could pass for this one's, so nobody can answer. */
  saved: boolean;
  open: Promise<boolean>;
  /** The merge that writes the person's choice, once they made it. */
  settling?: Promise<PrivateCopyMergeAnswer>;
  answer: PromiseWithResolvers<PrivateCopyMergeAnswer>;
}

export const changeOf = (step: CopyStep): PrivateCopyChange => ({
  path: step.path,
  change: step.change,
  ...(step.change === "moved" && { from: step.from }),
  ...(step.change === "moved" &&
    step.before.sha256 !== step.after.sha256 && { edited: true as const }),
});

const CLOSED = "dohc closed before anyone answered, so nothing was merged.";
const declined = (reason: string): PrivateCopyMergeAnswer => ({
  ok: false,
  code: "declined",
  reason,
});

// What a person can read of one side, or why they can't.
async function sideOf(
  rootPath: string,
  path: string,
  { kind, sha256 }: FileContent,
): Promise<{ text: string } | "binary" | "large" | "changed"> {
  if (kind === "binary") return "binary";
  const absolute = join(rootPath, path);
  const size = await lstat(absolute).then(
    (found) => (found.isFile() ? found.size : null),
    () => null,
  );
  if (size === null) return "changed";
  if (size > WORKSPACE_TEXT_EDITOR_MAX_BYTES) return "large";
  const bytes = await readFile(absolute).catch(() => null);
  // Only what the merge would write is shown, never what the file became since.
  if (bytes === null || createHash("sha256").update(bytes).digest("hex") !== sha256)
    return "changed";
  return { text: bytes.toString("utf8") };
}

export type PrivateCopyReviews = ReturnType<typeof createPrivateCopyReviews>;

export function createPrivateCopyReviews(dependencies: PrivateCopyReviewsDependencies) {
  const waiting = new Map<string, Review>();
  let closed = false;

  const about = (copyId: string) => [...waiting.values()].find(({ copy }) => copy.id === copyId);
  const isOpen = (review: Review) => waiting.has(review.id) && !review.settling;

  function find(workspaceId: string, reviewId: string): Review {
    const review = waiting.get(reviewId);
    if (!review?.saved || review.workspace.workspaceId !== workspaceId)
      throw new Error("This merge isn't waiting for an answer any more.");
    return review;
  }
  function end(review: Review, answer: PrivateCopyMergeAnswer): PrivateCopyMergeAnswer {
    waiting.delete(review.id);
    review.answer.resolve(answer);
    dependencies.changed(review.workspace.workspaceId);
    return answer;
  }
  function fail(review: Review, reason: string): void {
    if (isOpen(review)) end(review, { ok: false, code: "failed", reason });
  }
  async function show(review: Review): Promise<boolean> {
    const { workspaceId, name } = review.workspace;
    if (!isOpen(review)) return false;
    try {
      await dependencies.show(workspaceId);
    } catch {
      fail(review, `dohc could not open a window to ask. Open ${name} in dohc, then merge again.`);
    }
    return isOpen(review);
  }
  async function start(review: Review): Promise<boolean> {
    if (!(await show(review))) return false;
    try {
      await review.asked();
    } catch (error) {
      fail(
        review,
        `dohc could not save its question, so nothing was merged: ${errorMessage(error)}`,
      );
    }
    if (!isOpen(review)) return false;
    review.saved = true;
    dependencies.changed(review.workspace.workspaceId);
    return true;
  }
  function endUnanswered(reason: string, workspaceId?: string): void {
    for (const review of waiting.values())
      if (
        !review.settling &&
        (workspaceId === undefined || review.workspace.workspaceId === workspaceId)
      )
        end(review, declined(reason));
  }

  return {
    /** When dohc asked about a copy, until the answer is settled. Null when it isn't asking. */
    waitingSince: (copyId: string): number | null => about(copyId)?.askedAtMs ?? null,

    /** Shows a copy's question again. Null when it has none. */
    remind(copyId: string): (Pick<WaitingMerge, "steps" | "notMerged"> & AskedMerge) | null {
      const review = about(copyId);
      if (!review) return null;
      const { steps, notMerged, answer } = review;
      const open = review.open.then(() => show(review));
      return { steps, notMerged, open, answer: answer.promise };
    },

    /** Asks a person, who can take their time. */
    ask(merge: WaitingMerge): AskedMerge {
      if (closed)
        return { open: Promise.resolve(false), answer: Promise.resolve(declined(CLOSED)) };
      const review: Review = {
        ...merge,
        id: randomUUID(),
        together: stepsTogether(merge.steps),
        saved: false,
        open: Promise.resolve(false),
        answer: Promise.withResolvers(),
      };
      waiting.set(review.id, review);
      review.open = start(review);
      return { open: review.open, answer: review.answer.promise };
    },

    /** The ones a person can still answer. */
    list: (workspaceId: string): ListPrivateCopyReviewsResult => ({
      reviews: [...waiting.values()]
        .filter((review) => review.workspace.workspaceId === workspaceId)
        .filter(({ saved, settling }) => saved && !settling)
        .map(({ id, copy, steps, askedAtMs }) => ({
          reviewId: id,
          name: copy.name,
          files: steps.length,
          askedAtMs,
        })),
    }),

    async read(workspaceId: string, reviewId: string): Promise<ReadPrivateCopyReviewResult> {
      const { copy, workspace, steps, notMerged, together } = find(workspaceId, reviewId);
      const collections = new Map<string, Promise<boolean>>();
      const isCollection = (folder: string) => {
        const known =
          collections.get(folder) ??
          Promise.all(
            [copy.rootPath, workspace.rootPath].map((rootPath) =>
              stat(join(rootPath, folder, "collection.yaml")).then(
                (found) => found.isFile(),
                () => false,
              ),
            ),
          ).then((found) => found.includes(true));
        collections.set(folder, known);
        return known;
      };
      // A Document Collection's records are the pages directly in its folder.
      const collectionOf = async (path: string) => {
        const folder = dirname(path);
        const record = folder !== "." && path.toLowerCase().endsWith(".md");
        return record && (await isCollection(folder)) ? folder : null;
      };
      return {
        name: copy.name,
        workspace: workspace.name,
        workspaceFolder: workspace.rootPath,
        folder: copy.rootPath,
        files: await Promise.all(
          steps.slice(0, PRIVATE_COPY_REVIEW_FILES).map(async (step, index) => {
            const collection = await collectionOf(step.path);
            return {
              ...changeOf(step),
              together: together[index]!,
              ...(collection !== null && { records: collection }),
            };
          }),
        ),
        unlisted: together.slice(PRIVATE_COPY_REVIEW_FILES),
        notMerged: notMerged.slice(0, PRIVATE_COPY_REVIEW_FILES),
        notMergedTotal: notMerged.length,
      };
    },

    async readFile(
      workspaceId: string,
      reviewId: string,
      file: number,
    ): Promise<ReadPrivateCopyReviewFileResult> {
      const { copy, workspace, steps } = find(workspaceId, reviewId);
      const step = steps[file];
      if (!step) throw new Error("This merge has no such file.");
      const [before, after] = await Promise.all([
        step.change === "added"
          ? null
          : sideOf(
              workspace.rootPath,
              step.change === "moved" ? step.from : step.path,
              step.before,
            ),
        step.change === "deleted" ? null : sideOf(copy.rootPath, step.path, step.after),
      ]);
      for (const state of ["changed", "large", "binary"] as const)
        if (before === state || after === state) return { state };
      const text = (side: typeof before) =>
        side !== null && typeof side === "object" ? side.text : null;
      return { state: "text", before: text(before), after: text(after) };
    },

    folder: (workspaceId: string, reviewId: string): string =>
      find(workspaceId, reviewId).copy.rootPath,

    async settle({
      workspaceId,
      reviewId,
      decision,
      leaveOut = [],
    }: SettlePrivateCopyReviewPayload): Promise<PrivateCopyMergeAnswer> {
      const review = find(workspaceId, reviewId);
      if (review.settling) throw new Error("dohc is already merging this copy.");
      const { steps, together } = review;
      const out = new Set(leaveOut.map((file) => together[file]));
      const chosen = steps.filter((_, index) => !out.has(together[index]));
      if (decision === "merge" && chosen.length === 0)
        throw new Error("Choose at least one file to merge.");
      const answer =
        decision === "decline"
          ? Promise.resolve(declined("The merge wasn't approved, so nothing was merged."))
          : review.merge(chosen).catch((error: unknown): PrivateCopyMergeAnswer => ({
              ok: false,
              code: "failed",
              reason: `The merge failed: ${errorMessage(error)}`,
            }));
      review.settling = answer.then(async (settled) => {
        await review.answered(settled).catch(dependencies.report);
        return settled;
      });
      dependencies.changed(workspaceId);
      return end(review, await review.settling);
    },

    /** A workspace that left dohc's list has no window to answer in. */
    forget: (workspaceId: string): void =>
      endUnanswered(
        "The workspace was removed from dohc's list before anyone answered, so nothing was merged.",
        workspaceId,
      ),

    /**
     * Before dohc quits. Resolves once the merges people approved are written.
     * dohc quits without one that takes too long, and merging again finishes it.
     */
    async close(): Promise<void> {
      closed = true;
      endUnanswered(CLOSED);
      await Promise.all(
        [...waiting.values()].flatMap(({ settling }) => (settling ? [settling] : [])),
      );
    },
  };
}
