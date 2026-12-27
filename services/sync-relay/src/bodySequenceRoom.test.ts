import { expect, it } from "vitest";
import * as Y from "yjs";
import {
  changeMadeBy,
  seededNote,
} from "../../../packages/ydoc-projection/src/bodySequenceChecksTestSupport.js";
import { policy } from "../../../packages/ydoc-projection/src/liveCommittedDeliveryTestSupport.js";
import { ana, editor, liveRoomFixture, rowBytes } from "./liveRoom.test-helper.js";
import type { StorageContext } from "./storage/context.js";
import { liveRoomPaused } from "./storage/liveRoomPauses.js";

const { note, rooms } = liveRoomFixture();

// Proves #4478: each change fits the save on its own, and the 14th is the one their saves can't hold.
it("takes 13 changes of 9,000 values, refuses a 14th its save would refuse, and saves the 13 without a pause", async () => {
  const baseline = seededNote();
  const f = note(baseline);
  const room = rooms(f, { policy: { ...policy, maxValueNodeVisits: 500_000 } });
  const author = editor(f, room, ana);
  await author.open();
  const keys = Array.from({ length: 14 }, (_, index) => `X${index}.title`);
  let state = baseline;
  for (const key of keys) {
    const change = changeMadeBy(state, 77, ({ records }) =>
      records.set(
        key,
        Array.from({ length: 9_000 }, () => null),
      ),
    )!;
    const answer = await author.submit(change);
    if (key === keys.at(-1)) {
      expect(answer).toEqual({ result: "refused", reason: "capacity-refused" });
      break;
    }
    expect(answer).toMatchObject({ result: "success" });
    state = Y.mergeUpdates([state, change]);
  }
  author.session.close();
  author.doc.destroy();
  await room.close();
  expect(liveRoomPaused(f.storage as StorageContext, f.input.evidence.document)).toBe(false);
  const saved = new Y.Doc({ gc: false });
  for (const bytes of [baseline, ...f.journalRows().journal.map(rowBytes)])
    Y.applyUpdate(saved, bytes);
  for (const key of keys.slice(0, -1))
    expect(saved.getMap("containers").get(key)).toHaveLength(9_000);
  expect(saved.getMap("containers").has(keys.at(-1)!)).toBe(false);
  saved.destroy();
});
