import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { PRIVATE_COPY_REVIEW_FILES } from "../ipc/privateCopyReviewOperations";
import type { CopyStep, FileContent } from "./privateCopyFiles";
import { createPrivateCopyReviews, type WaitingMerge } from "./privateCopyReviews";
import { createTestScratch } from "./testTemp";

const text = (value: string): FileContent => ({
  kind: "text",
  sha256: createHash("sha256").update(value).digest("hex"),
});
const picture: FileContent = { kind: "binary", sha256: "0".repeat(64) };

const edited = (path: string, before: string, after: string): CopyStep => ({
  ...{ path, change: "edited", before: text(before), after: text(after) },
});

async function folderWith(files: Record<string, string>): Promise<string> {
  const root = await createTestScratch("dohc-review-");
  for (const [path, value] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), value);
  }
  return root;
}

async function asked(show = async (): Promise<void> => {}, more: CopyStep[] = []) {
  const workspaceRoot = await folderWith({
    "plan.md": "Train at nine\n",
    app: "old app\n",
    "Trip/Guests/collection.yaml": "name: Guests\n",
    "Trip/Guests/Mina.md": "Mina\n",
  });
  const copyRoot = await folderWith({
    "plan.md": "Train at ten\n",
    "app/index.ts": "new app\n",
    "Trip/Guests/Mina.md": "Mina, two seats\n",
  });
  const steps: CopyStep[] = [
    { path: "app", change: "deleted", before: text("old app\n") },
    edited("plan.md", "Train at nine\n", "Train at ten\n"),
    edited("Trip/Guests/Mina.md", "Mina\n", "Mina, two seats\n"),
    { path: "app/index.ts", change: "added", after: text("new app\n") },
    { path: "Trip/Guests/notes/seats.md", change: "added", after: picture },
    ...more,
  ];
  const merge = vi.fn<WaitingMerge["merge"]>(async () => ({
    ...{ ok: true, outcome: "merged", name: "work", workspace: "Trip" },
    ...{ changes: [], changesTotal: 0, notApproved: [], notApprovedTotal: 0, notMerged: [] },
  }));
  const answered = vi.fn<WaitingMerge["answered"]>(async () => {});
  const seen = vi.fn<WaitingMerge["asked"]>(async () => {});
  const report = vi.fn();
  const reviews = createPrivateCopyReviews({ changed: () => {}, show, report });
  const question: WaitingMerge = {
    copy: { id: "copy", name: "work", rootPath: copyRoot },
    workspace: { workspaceId: "trip", name: "Trip", rootPath: workspaceRoot },
    ...{ steps, notMerged: [".env"], askedAtMs: 1, asked: seen, merge, answered },
  };
  const { open, answer } = reviews.ask(question);
  return {
    ...{ reviews, question, open, answer, merge, answered, seen, report, steps, copyRoot },
    // As a window finds it, once a person can answer.
    listed: async () => {
      expect(await open).toBe(true);
      return reviews.list("trip").reviews[0]!.reviewId;
    },
  };
}

it("shows each file as the merge would write it, and writes only what a person keeps", async () => {
  const { reviews, listed, answer, merge, answered, steps, copyRoot } = await asked(undefined, [
    { path: "seats.md", change: "deleted", before: picture },
    edited("a.json", "{}\n", "{ a }\n"),
    { path: "b.json", change: "added", after: text("{}\n") },
  ]);
  const reviewId = await listed();
  // Another workspace's window can't see it.
  expect(reviews.list("other")).toEqual({ reviews: [] });
  await expect(reviews.read("other", reviewId)).rejects.toThrow("isn't waiting");

  const { files } = await reviews.read("trip", reviewId);
  expect(files.map(({ path, together, records }) => [path, together, records])).toEqual([
    ["app", 0, undefined],
    ["plan.md", 1, undefined],
    ["Trip/Guests/Mina.md", 2, "Trip/Guests"],
    // It needs a folder where a file is, so it goes with the delete.
    ["app/index.ts", 0, undefined],
    // Only the pages directly in the Collection's folder are its records.
    ["Trip/Guests/notes/seats.md", 4, undefined],
    // Its content went there, so merging only the delete would lose it.
    ["seats.md", 4, undefined],
    // An edit and a new file that only share some content stay apart.
    ["a.json", 6, undefined],
    ["b.json", 7, undefined],
  ]);
  const read = (file: number) => reviews.readFile("trip", reviewId, file);
  expect(await read(1)).toEqual({
    ...{ state: "text", before: "Train at nine\n", after: "Train at ten\n" },
  });
  expect(await read(3)).toEqual({ state: "text", before: null, after: "new app\n" });
  expect(await read(4)).toEqual({ state: "binary" });
  // What the file became since is never shown as what dohc asked about.
  await writeFile(join(copyRoot, "plan.md"), "Train at eleven\n");
  expect(await read(1)).toEqual({ state: "changed" });

  await reviews.settle({
    ...{ workspaceId: "trip", reviewId, decision: "merge", leaveOut: [3, 6] },
  });
  expect(merge).toHaveBeenCalledWith([steps[1], steps[2], steps[4], steps[5], steps[7]]);
  expect(await answer).toMatchObject({ ok: true });
  expect(answered).toHaveBeenCalledExactlyOnceWith(await answer);
  expect(reviews.waitingSince("copy")).toBeNull();
});

it("answers whoever asked when no window can, or when dohc closes", async () => {
  const window = Promise.withResolvers<void>();
  const unseen = await asked(() => window.promise);
  // Someone who asks meanwhile hears that too, not that a person was asked.
  const again = unseen.reviews.remind("copy")!;
  window.reject(new Error("no window"));
  expect(await Promise.all([unseen.open, again.open])).toEqual([false, false]);
  expect(await unseen.answer).toMatchObject({ ok: false, code: "failed" });
  expect(await again.answer).toBe(await unseen.answer);
  // The copy keeps what a person said before.
  expect(unseen.seen).not.toHaveBeenCalled();
  // Until dohc saved that it asked, that answer could pass for this question's. So
  // nobody can answer, whoever asks again waits, and a failed save ends it.
  const [shown, saved] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const unsaved = await asked(() => shown.promise);
  unsaved.seen.mockReturnValue(saved.promise);
  shown.resolve();
  const early = vi.fn();
  const retry = unsaved.reviews.remind("copy")!.open.then(early);
  await vi.waitFor(() => expect(unsaved.seen).toHaveBeenCalledOnce());
  await new Promise((resolve) => setImmediate(resolve));
  expect(unsaved.reviews.list("trip")).toEqual({ reviews: [] });
  expect(early).not.toHaveBeenCalled();
  saved.reject(new Error("The disk is full."));
  await retry;
  expect(early).toHaveBeenCalledWith(false);
  expect(await unsaved.open).toBe(false);
  expect(await unsaved.answer).toMatchObject({
    code: "failed",
    reason: expect.stringContaining("The disk is full."),
  });
  const open = await asked();
  await open.reviews.close();
  expect(await open.answer).toMatchObject({
    code: "declined",
    reason: expect.stringContaining("dohc closed"),
  });
  expect(open.merge).not.toHaveBeenCalled();
  // Nobody answered, so there is no answer to keep.
  expect(open.answered).not.toHaveBeenCalled();
  // An agent can still ask while dohc closes.
  expect(await open.reviews.ask(open.question).answer).toMatchObject({ code: "declined" });
  const removed = await asked();
  removed.reviews.forget("other");
  expect(removed.reviews.waitingSince("copy")).toBe(1);
  removed.reviews.forget("trip");
  expect(await removed.answer).toMatchObject({ code: "declined" });
});

it("finishes a merge a person approved before dohc closes", async () => {
  const show = vi.fn(async () => {});
  const { reviews, listed, answer, merge, answered, seen, report } = await asked(show);
  const reviewId = await listed();
  expect(seen).toHaveBeenCalledOnce();
  // Asking again shows the question again.
  expect(await reviews.remind("copy")!.open).toBe(true);
  expect(show).toHaveBeenCalledTimes(2);
  const written = Promise.withResolvers<never>();
  merge.mockReturnValue(written.promise);
  const settled = reviews.settle({ workspaceId: "trip", reviewId, decision: "merge" });
  // Nobody can answer it twice, and its copy stays busy.
  expect(reviews.list("trip")).toEqual({ reviews: [] });
  // Whoever asks now waits for the answer a person already gave.
  const late = reviews.remind("copy")!;
  expect(await late.open).toBe(false);
  expect(show).toHaveBeenCalledTimes(2);
  answered.mockRejectedValue(new Error("no room"));
  let closed = false;
  const closing = reviews.close().then(() => (closed = true));
  await new Promise((resolve) => setImmediate(resolve));
  expect(closed).toBe(false);
  written.reject(new Error("The disk is full."));
  await closing;
  expect(await settled).toMatchObject({
    code: "failed",
    reason: "The merge failed: The disk is full.",
  });
  expect(await late.answer).toBe(await answer);
  expect(report).toHaveBeenCalledWith(new Error("no room"));
});

it("lets a person leave out files past the ones it lists", async () => {
  const many = Array.from({ length: PRIVATE_COPY_REVIEW_FILES }, (_, i): CopyStep => ({
    ...{ path: i === 0 ? "app/last.ts" : `${i}.png`, change: "added", after: picture },
  })).reverse();
  const { reviews, listed, merge, steps } = await asked(undefined, many);
  const reviewId = await listed();
  const { files, unlisted } = await reviews.read("trip", reviewId);
  expect(files).toHaveLength(PRIVATE_COPY_REVIEW_FILES);
  // The last one goes with the file in its folder's place.
  expect(unlisted).toEqual([...steps.keys()].slice(files.length, -1).concat(0));
  await reviews.settle({ workspaceId: "trip", reviewId, decision: "merge", leaveOut: unlisted });
  const kept = new Set(merge.mock.calls[0]![0]);
  expect(steps.filter((step) => !kept.has(step)).map(({ path }) => path)).toEqual([
    ...["app", "app/index.ts", "4.png", "3.png", "2.png", "1.png", "app/last.ts"],
  ]);
});
