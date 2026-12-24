import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathCollisionKey } from "@dohc/workspace-contracts/path-floor";
import type {
  PrivateCopyChange,
  PrivateCopyMergeResult,
} from "@dohc/workspace-contracts/private-copy";
import {
  PRIVATE_COPY_REVIEW_FILES,
  type ListPrivateCopyReviewsResult,
  type ReadPrivateCopyReviewFileResult,
  type ReadPrivateCopyReviewResult,
  type SettlePrivateCopyReviewPayload,
} from "../ipc/privateCopyReviewOperations";
import type { CopyStep, FileContent } from "./privateCopyFiles";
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
  /** Writes the files the person chose, once each is still what they saw. */
  merge(chosen: readonly CopyStep[]): Promise<PrivateCopyMergeResult>;
}

export interface PrivateCopyReviewsDependencies {
  /** The merges that wait for this workspace changed. */
  changed(workspaceId: string): void;
  /** Makes sure a window shows the workspace, so there is somewhere to answer. */
  show(workspaceId: string): Promise<void>;
  now(): number;
}

interface Review extends WaitingMerge {
  id: string;
  askedAtMs: number;
  /** For each step, the first of the steps it can only merge together with. */
  together: readonly number[];
  /** The merge that writes the person's choice, once they made it. */
  settling?: Promise<PrivateCopyMergeResult>;
  answer: PromiseWithResolvers<PrivateCopyMergeResult>;
}

export const changeOf = (step: CopyStep): PrivateCopyChange => ({
  path: step.path,
  change: step.change,
  ...(step.change === "moved" && { from: step.from }),
  ...(step.change === "moved" &&
    step.before.sha256 !== step.after.sha256 && { edited: true as const }),
});

const declined = (reason: string): PrivateCopyMergeResult => ({
  ok: false,
  code: "declined",
  reason,
});

// A step that frees a name goes with the one that takes it, or that needs a
// folder there. Merging only one of them would always fail.
function stepsTogether(steps: readonly CopyStep[]): number[] {
  const first = steps.map((_, index) => index);
  const root = (index: number): number =>
    first[index] === index ? index : (first[index] = root(first[index]!));
  const join = (a: number, b: number) => {
    const [low, high] = [root(a), root(b)].sort((x, y) => x - y);
    first[high!] = low!;
  };
  const named = new Map<string, number>();
  const names = steps.map((step) =>
    [step.path, ...(step.change === "moved" ? [step.from] : [])].map(pathCollisionKey),
  );
  names.forEach((keys, index) => {
    for (const key of keys) {
      const other = named.get(key);
      if (other === undefined) named.set(key, index);
      else join(other, index);
    }
  });
  names.forEach((keys, index) => {
    for (const key of keys)
      for (let at = key.lastIndexOf("/"); at > 0; at = key.lastIndexOf("/", at - 1)) {
        const above = named.get(key.slice(0, at));
        if (above !== undefined) join(above, index);
      }
  });
  return steps.map((_, index) => root(index));
}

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

  function find(workspaceId: string, reviewId: string): Review {
    const review = waiting.get(reviewId);
    if (review?.workspace.workspaceId !== workspaceId)
      throw new Error("This merge isn't waiting for an answer any more.");
    return review;
  }
  function end(review: Review, answer: PrivateCopyMergeResult): PrivateCopyMergeResult {
    waiting.delete(review.id);
    review.answer.resolve(answer);
    dependencies.changed(review.workspace.workspaceId);
    return answer;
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
    isWaiting: (copyId: string): boolean =>
      [...waiting.values()].some(({ copy }) => copy.id === copyId),

    /** Asks a person, who can take their time. The answer comes after the merge. */
    ask(merge: WaitingMerge): Promise<PrivateCopyMergeResult> {
      const review: Review = {
        ...merge,
        id: randomUUID(),
        askedAtMs: dependencies.now(),
        together: stepsTogether(merge.steps),
        answer: Promise.withResolvers(),
      };
      waiting.set(review.id, review);
      const { workspaceId, name } = merge.workspace;
      dependencies.changed(workspaceId);
      dependencies.show(workspaceId).catch(() => {
        if (!waiting.has(review.id) || review.settling) return;
        end(review, {
          ok: false,
          code: "failed",
          reason: `dohc could not open a window to ask. Open ${name} in dohc, then merge again.`,
        });
      });
      return review.answer.promise;
    },

    list: (workspaceId: string): ListPrivateCopyReviewsResult => ({
      reviews: [...waiting.values()]
        .filter(({ workspace }) => workspace.workspaceId === workspaceId)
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
    }: SettlePrivateCopyReviewPayload): Promise<PrivateCopyMergeResult> {
      const review = find(workspaceId, reviewId);
      if (review.settling) throw new Error("dohc is already merging this copy.");
      if (decision === "decline")
        return end(review, declined("The merge wasn't approved, so nothing was merged."));
      const { steps, together } = review;
      const out = new Set(leaveOut.map((file) => together[file]));
      const chosen = steps.filter((_, index) => !out.has(together[index]));
      if (chosen.length === 0) throw new Error("Choose at least one file to merge.");
      review.settling = review.merge(chosen).catch((error: unknown): PrivateCopyMergeResult => ({
        ok: false,
        code: "failed",
        reason: `The merge failed: ${error instanceof Error ? error.message : String(error)}`,
      }));
      return end(review, await review.settling);
    },

    /** A workspace that left dohc's list has no window to answer in. */
    forget: (workspaceId: string): void =>
      endUnanswered(
        "The workspace was removed from dohc's list before anyone answered, so nothing was merged.",
        workspaceId,
      ),

    /** Before dohc quits. Resolves once the merges people approved are written. */
    async close(): Promise<void> {
      endUnanswered("dohc closed before anyone answered, so nothing was merged.");
      await Promise.all(
        [...waiting.values()].flatMap(({ settling }) => (settling ? [settling] : [])),
      );
    },
  };
}
