import { afterEach, expect, it } from "vitest";
import {
  appendLog,
  chatChannelCreate,
  chatThreadCreate,
  claimWorkspace,
  closeTestStorages,
  createShare,
  json,
  moment,
  putBlob,
  request,
  testHandler,
  testStorage,
} from "./testing";

afterEach(closeTestStorages);

const OTHER_WIRE = "channel_wire_other";

async function shareOfOneNoteBehind() {
  const storage = await testStorage();
  const h = testHandler(storage, { nowMs: () => 4242 });
  await claimWorkspace(h, "owner", "w");
  const content = "shared note";
  await putBlob(h, "owner", "w", content);
  await appendLog(
    h,
    "owner",
    "w",
    [{ originSeq: 0, ...chatChannelCreate(OTHER_WIRE, { kind: "channel" }), recordedAtMs: 1000 }],
    { originId: "origin-channel" },
  );
  for (let batch = 0; batch < 50; batch += 1) {
    await appendLog(
      h,
      "owner",
      "w",
      Array.from({ length: 200 }, (_, index) => ({
        originSeq: index,
        ...chatThreadCreate(`thread-${batch}-${index}`, OTHER_WIRE),
        recordedAtMs: 1000 + index,
      })),
      { originId: `origin-unrelated-${batch}` },
    );
  }
  const note = moment("docs/shared.md", content, {
    momentId: "m1",
    objectId: "o1",
    originSeq: 0,
    recordedAtMs: 3000,
  });
  await appendLog(h, "owner", "w", [note], { originId: "origin-note" });
  const shareId = await createShare(h, "owner", "w", {
    recipientUserId: "member",
    paths: ["docs/shared.md"],
  });
  const page = async (since: number) =>
    (await json(await h(request("member", `/sync/shares/${shareId}/log?since=${since}`)))) as {
      ops: { opKind: string }[];
      hasMore: boolean;
      nextCursor: number;
    };
  return { page };
}

it("stops a page at 10,000 rows, and the next page goes on from its cursor", async () => {
  const { page } = await shareOfOneNoteBehind();

  const first = await page(0);

  expect(first).toMatchObject({ ops: [], hasMore: true, nextCursor: 10_000 });
  const second = await page(first.nextCursor);
  expect(second.ops.map((op) => op.opKind)).toEqual(["moment.append"]);
  expect(second.hasMore).toBe(false);
}, 60_000);
