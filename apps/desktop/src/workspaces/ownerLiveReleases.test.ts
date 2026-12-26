import { readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { createUnwrittenReleases, keptEarlierRelease } from "./ownerLiveReleases";
import { createTestScratch } from "./testTemp";

const binding = (objectId: string, restoreFenceGeneration = 0) => ({
  workspaceId: "owner",
  mainVersionId: "main",
  objectId,
  lineageClaimId: "a".repeat(64),
  currentPath: `${objectId}.md`,
  selectorPaths: [`${objectId}.md`],
  restoreFenceGeneration,
});
const release = (
  objectId: string,
  headDeliveryId = `${objectId}-outbox:1:digest`,
  snapshot = "5".repeat(64),
) => ({
  workspaceId: "owner",
  objectId,
  path: `${objectId}.md`,
  reason: "invalid-update",
  binding: binding(objectId),
  headDeliveryId,
  snapshot,
  retry: true,
});
const asideFiles = async (file: string) =>
  (await readdir(dirname(file))).filter((name) =>
    name.startsWith("owner-live-releases.json.unreadable-"),
  );

it("keeps a damaged record without Try again, skips an unreadable one, and sets their file aside once", async () => {
  const file = join(await createTestScratch("dohc-unwritten-rows-"), "owner-live-releases.json");
  const { reason: _reason, ...unexplained } = release("unexplained");
  const raw = JSON.stringify([
    release("good"),
    { ...release("bad"), binding: { objectId: "bad" } },
    { nothing: "to save" },
    release("other"),
    { ...unexplained, binding: null },
  ]);
  await writeFile(file, raw);
  vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const releases = createUnwrittenReleases(() => file);
    // Three identifiers are enough to keep a record and its package. A damaged record names no edits, even when its snapshot survived.
    expect(await releases.list("owner")).toEqual([
      release("good"),
      { ...release("bad"), binding: null, snapshot: null, retry: false },
      release("other"),
      {
        ...release("unexplained"),
        reason: "unreadable-record",
        binding: null,
        snapshot: null,
        retry: false,
      },
    ]);
    await createUnwrittenReleases(() => file).list("owner");
    const aside = await asideFiles(file);
    expect(aside).toHaveLength(1);
    expect(await readFile(join(dirname(file), aside[0]!), "utf8")).toBe(raw);
    await releases.written("owner", "good", {
      binding: binding("good"),
      snapshot: release("good").snapshot,
    });
    expect(
      (await createUnwrittenReleases(() => file).list("owner")).map((row) => [
        row.objectId,
        row.retry,
      ]),
    ).toEqual([
      ["bad", false],
      ["other", true],
      ["unexplained", false],
    ]);
    expect(await asideFiles(file)).toHaveLength(1);
    // The damaged record ends only when its stored package has been saved.
    await releases.written("owner", "bad", {
      binding: binding("bad"),
      snapshot: release("bad").snapshot,
    });
    await releases.remove("owner", "bad", {
      binding: null,
      headDeliveryId: release("bad").headDeliveryId,
      snapshot: release("bad").snapshot,
    });
    expect(
      (await createUnwrittenReleases(() => file).list("owner")).map((row) => row.objectId),
    ).toEqual(["bad", "other", "unexplained"]);
    await releases.remove("owner", "bad", {
      binding: null,
      headDeliveryId: release("bad").headDeliveryId,
      snapshot: null,
    });
    expect(
      (await createUnwrittenReleases(() => file).list("owner")).map((row) => row.objectId),
    ).toEqual(["other", "unexplained"]);
  } finally {
    vi.restoreAllMocks();
  }
});

it("reuses a paused recovery package only for the same edits and never retries it as a release", async () => {
  const file = join(await createTestScratch("dohc-paused-edits-"), "owner-live-releases.json");
  const kept = { ...release("plan"), retry: false };
  expect(await createUnwrittenReleases(() => file).put(kept, "original")).toBe(true);
  const reopened = createUnwrittenReleases(() => file);
  expect(await reopened.put(kept, "later read")).toBe(false);
  await expect(
    reopened.put({ ...kept, snapshot: "e".repeat(64) }, "different edits"),
  ).rejects.toThrow("Save a recovery copy");
  await expect(reopened.put(release("plan"), "retry")).rejects.toThrow("Save a recovery copy");
  await reopened.written("owner", "plan", kept);
  expect(await reopened.recovery("owner", "plan")).toBe("original");
  expect(await reopened.list("owner")).toEqual([kept]);

  // Simulate a restart with only the record restored. The engine still has
  // the identical queue, so its bytes must be kept again before pausing.
  const restoredFile = join(
    await createTestScratch("dohc-restored-pause-"),
    "owner-live-releases.json",
  );
  await writeFile(restoredFile, await readFile(file));
  const restored = createUnwrittenReleases(() => restoredFile);
  expect(await restored.put(kept, "rebuilt")).toBe(false);
  expect(await restored.recovery("owner", "plan")).toBe("rebuilt");
});

it("refuses a package of other edits under the identical binding and head, and keeps the stored one", async () => {
  const file = join(
    await createTestScratch("dohc-unwritten-restored-"),
    "owner-live-releases.json",
  );
  const releases = createUnwrittenReleases(() => file);
  const both = release("plan", undefined, "e".repeat(64)),
    first = release("plan", undefined, "1".repeat(64));
  await releases.put(both, "package of E1 and E2");
  await expect(releases.put(first, "package of E1")).rejects.toThrow(
    "Save a recovery copy of plan.md first.",
  );
  expect(keptEarlierRelease(await releases.list("owner"), first)).toEqual(both);
  // Before its queue is read, the same queue's Stop is not yet refused.
  const { snapshot: _unread, ...unread } = first;
  expect(keptEarlierRelease(await releases.list("owner"), unread)).toBeUndefined();
  const reopened = createUnwrittenReleases(() => file);
  expect(await reopened.recovery("owner", "plan")).toBe("package of E1 and E2");
  expect(await reopened.list("owner")).toEqual([both]);
  await reopened.remove("owner", "plan", first);
  expect(await reopened.list("owner")).toEqual([both]);
  await reopened.remove("owner", "plan", both);
  expect(await reopened.list("owner")).toEqual([]);
});
