import { describe, expect, it } from "vitest";
import { LIVE_MARKDOWN_MAX_BYTES } from "@dohc/live-session-contract/limits";
import { MAX_PAGE_VERSIONS, readPageHistory } from "./pageVersionHistory";

type Files = Parameters<typeof readPageHistory>[0];
type Moment = Awaited<ReturnType<Files["listMoments"]>>["moments"][number];

const path = "notes/plan.md";

/** A page whose text is `now`, and its changes newest first. Each names the text it replaced. */
function history(now: string, changes: Partial<Moment>[], file: object = {}) {
  const moments = changes.map(
    (change, index) =>
      ({
        momentId: `m${index}`,
        momentOrder: 10_000 - index,
        recordedAtMs: 10_000 - index,
        operation: "write",
        path,
        beforePresent: true,
        beforeContentKind: "text",
        beforeByteLength: 5,
        afterContentKind: "text",
        afterByteLength: 5,
        metadataOrigin: "ydoc",
        syncRecordOnly: false,
        ...change,
      }) as Moment,
  );
  const files = {
    readTextFile: async () => ({
      objectId: "page",
      contentKind: "text",
      text: now,
      byteLength: 5,
      blobSha256: now,
      ...file,
    }),
    listMoments: async ({
      limit,
      beforeMomentOrder = Infinity,
    }: {
      limit: number;
      beforeMomentOrder?: number;
    }) => {
      const page = moments.filter((one) => one.momentOrder < beforeMomentOrder).slice(0, limit);
      const last = page.at(-1);
      return {
        moments: page,
        nextBeforeMomentOrder: last && last !== moments.at(-1) ? last.momentOrder : null,
      };
    },
  } as unknown as Files;
  return readPageHistory(files, {
    workspaceId: "home",
    path,
    objectId: "page",
    signal: new AbortController().signal,
  });
}
const listed = async (...args: Parameters<typeof history>) =>
  (await history(...args))?.versions.map((one) => [one.momentId, one.blobSha256, one.savedAtMs]);

describe("a page's earlier versions", () => {
  it("names each text by the change that replaced it, dated when it was saved", async () => {
    const changes = [
      { beforeBlobSha256: "b" },
      { beforeBlobSha256: "a" },
      { beforePresent: false, beforeBlobSha256: null },
    ];
    expect(await listed("c", changes)).toEqual([
      ["m0", "b", 9_999],
      ["m1", "a", 9_998],
    ]);
    expect((await history("c", changes))?.head).toEqual({ momentId: "m0", momentOrder: 10_000 });
  });

  it("leaves out the text it has now, repeats, and changes that never touched it", async () => {
    expect(
      await listed("c", [
        { beforeBlobSha256: "x", afterBlobSha256: "c", syncRecordOnly: true },
        { beforeBlobSha256: "b" },
        { beforeBlobSha256: "b" },
        { beforeBlobSha256: "c" },
        { beforeBlobSha256: "big", beforeByteLength: LIVE_MARKDOWN_MAX_BYTES + 1 },
        { beforeBlobSha256: "a" },
        { beforePresent: false, beforeBlobSha256: null },
      ]),
    ).toEqual([
      ["m1", "b", 9_998],
      ["m5", "a", 9_994],
    ]);
  });

  it("names typing the page never showed by its own record, once", async () => {
    const record = { beforeBlobSha256: "a", afterBlobSha256: "typed", syncRecordOnly: true };
    const changes = [
      { ...record, afterBlobSha256: "c" },
      record,
      record,
      { ...record, afterBlobSha256: "hidden", path: "private/plan.md" },
      { ...record, afterBlobSha256: "hidden", beforePath: "private/plan.md" },
      { ...record, afterBlobSha256: "big", afterByteLength: LIVE_MARKDOWN_MAX_BYTES + 1 },
      { ...record, afterBlobSha256: "capture", metadataOrigin: "capture-recovery" },
      { ...record, operation: "delete" as const, afterBlobSha256: null },
      { beforeBlobSha256: "b" },
      { ...record, afterBlobSha256: "b" },
      { beforeBlobSha256: "a" },
      { beforePresent: false, beforeBlobSha256: null },
    ];
    expect(await listed("c", changes)).toEqual([
      ["m1", "typed", 9_999],
      ["m8", "b", 9_990],
      ["m10", "a", 9_989],
    ]);
  });

  it("is unchanged since a restore while only the page's own text was recorded after it", async () => {
    const restore = { beforeBlobSha256: "b", afterBlobSha256: "c" };
    const record = { beforeBlobSha256: "c", afterBlobSha256: "c", syncRecordOnly: true };
    const since = async (...changes: Partial<Moment>[]) => [
      ...((await history("c", changes))?.unchangedSince ?? []),
    ];
    expect(await since(record, record, restore, restore)).toEqual(["m0", "m1", "m2"]);
    for (const newer of [
      { ...record, afterBlobSha256: "offline" },
      { ...record, beforeBlobSha256: "offline" },
      { ...record, path: "notes/other.md" },
      { ...record, beforePath: "notes/other.md" },
      { ...record, operation: "delete" as const },
      { ...record, syncRecordOnly: false },
    ])
      expect(await since(record, newer, restore)).toEqual(["m0", "m1"]);
  });

  it.each<[string, Partial<Moment>]>([
    ["a rename", { operation: "rename", beforePath: "private/plan.md" }],
    ["a write that moved it", { beforePath: "private/plan.md" }],
    ["a change at another path", { path: "private/plan.md" }],
    ["a delete", { operation: "delete" }],
    ["its creation", { beforePresent: false }],
  ])("stops at %s", async (_what, boundary) => {
    expect(
      await listed("c", [
        { beforeBlobSha256: "b" },
        { beforeBlobSha256: "hidden", ...boundary },
        { beforeBlobSha256: "older" },
      ]),
    ).toEqual([["m0", "b", 9_999]]);
  });

  it("reads past one page of history, up to its limit", async () => {
    const versions = await listed(
      "now",
      Array.from({ length: 2_000 }, (_, index) => ({ beforeBlobSha256: `text-${index}` })),
    );
    expect(versions).toHaveLength(MAX_PAGE_VERSIONS);
    expect(versions?.at(-1)?.[0]).toBe(`m${MAX_PAGE_VERSIONS - 1}`);
  });

  it("reports when repeated saves exhaust the scan even if no earlier text was found", async () => {
    const repeats = Array.from({ length: 1000 }, () => ({ beforeBlobSha256: "now" }));
    expect(await history("now", repeats)).toMatchObject({ scanLimited: false, versions: [] });
    expect(await history("now", [...repeats, { beforeBlobSha256: "older" }])).toMatchObject({
      scanLimited: true,
      versions: [],
    });
  });

  it("answers nothing for another object or a page too large to open", async () => {
    const changes = [{ beforeBlobSha256: "b" }, { beforePresent: false, beforeBlobSha256: null }];
    expect(await history("c", changes, { objectId: "other" })).toBeNull();
    expect(await history("c", changes, { text: null })).toBeNull();
  });
});
