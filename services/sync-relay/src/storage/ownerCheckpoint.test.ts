import { afterEach, expect, it } from "vitest";
import {
  registered,
  cleanupLiveDeliveryFixtures,
} from "../../../../packages/ydoc-projection/src/liveCommittedDeliveryTestSupport";
import { createLiveJournalHistoryAuthority } from "./liveJournalHistory";

afterEach(cleanupLiveDeliveryFixtures);

function owner() {
  const f = registered();
  const store = f.storage.createLiveCommittedDeliveryStore(
    createLiveJournalHistoryAuthority({
      namespace: "owner-test",
      reconciled: true,
    }),
  );
  const coordinates = { host: f.input.host, document: f.input.evidence.document, actor: f.actor };
  const cut = store.captureOwnerCut({
    ...coordinates,
    maxBytes: 1000000,
    maxEvents: 100,
    adoptionId: "adoption",
    expectedLocalSequence: 1,
  });
  store.acknowledgeOwnerAdoption(cut, {
    adoptionId: "adoption",
    localYDocSequence: 1,
    terminalCursor: 0,
    adoptionReplayed: false,
  });
  for (let i = 0; i < 4; i++) {
    const input = f.capture(f.update("title", "update-" + i), "d-" + i, f.actor);
    const result = f.storage.commitLiveUpdateJournal({
      ...input,
      trustedAccount: { accountId: "owner", name: "Owner" },
    });
    expect(result.result.kind).toBe("accepted");
  }
  return { f, store, coordinates };
}

it.each([
  ["external", "restore_fence_generation=restore_fence_generation+1 WHERE delivery_id='d-0'"],
  ["local", "update_bytes=x'00' WHERE delivery_id='d-1'"],
])(
  "rechecks the journal before acknowledging a row after a %s change to %s",
  (connection, change) => {
    const { f, store, coordinates } = owner();
    try {
      const capture = store.openOwnerDelivery(coordinates);
      const nextAck = (localYDocSequence: number) => ({
        ...store.nextOwnerApplication(capture)!.metadata.accepted.receipt,
        localYDocSequence,
        applicationReplayed: false,
      });
      store.acknowledgeOwnerDeliveryApplication(capture, nextAck(2));
      const ack = nextAck(3);
      const sql = "UPDATE sync_relay_live_update_journal SET " + change;
      if (connection === "local") f.write((db) => db.exec(sql));
      else f.raw.exec(sql);
      expect(() => store.acknowledgeOwnerDeliveryApplication(capture, ack)).toThrow(/damaged/);
      expect(store.ownerDeliveryProgress(capture).terminal?.deliveryId).toBe("d-0");
    } finally {
      f.close();
    }
  },
);
