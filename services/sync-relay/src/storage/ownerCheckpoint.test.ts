import { afterEach, expect, it, vi } from "vitest";
import {
  registered,
  cleanupLiveDeliveryFixtures,
} from "../../../../packages/ydoc-projection/src/liveCommittedDeliveryTestSupport";
import type { StorageContext } from "./context";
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
  const options = {
    ...coordinates,
    maxBytes: 1000000,
    maxEvents: 100,
    adoptionId: "adoption",
    expectedLocalSequence: 1,
  };
  store.acknowledgeOwnerAdoption(store.captureOwnerCut(options), {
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
  return { f, store, coordinates, options };
}

it("reconstructs a checkpoint segment only at the start of an ordered owner drain and adoption", () => {
  const { f, store, coordinates, options } = owner();
  const prepared = vi.spyOn((f.storage as StorageContext).db, "prepare");
  const scans = () =>
    prepared.mock.calls.filter(([sql]) => sql.includes("AS update_length")).length;
  try {
    let capture = store.openOwnerDelivery(coordinates);
    for (let i = 0; i < 4; i++) {
      if (i === 2) capture = store.openOwnerDelivery(coordinates, capture);
      const next = store.nextOwnerApplication(capture)!;
      expect(next.metadata.accepted.receipt.deliveryId).toBe("d-" + i);
      // An unrelated local write can commit while the host applies the row.
      f.storage.putBlob({
        workspaceId: "workspace",
        sha256: String(i).repeat(64),
        content: new Uint8Array([i]),
        createdAtMs: 2,
      });
      store.acknowledgeOwnerDeliveryApplication(capture, {
        ...next.metadata.accepted.receipt,
        localYDocSequence: i + 2,
        applicationReplayed: false,
      });
    }
    expect(store.nextOwnerApplication(capture)).toBeUndefined();
    expect(scans()).toBeLessThanOrEqual(2);
    prepared.mockClear();
    expect(store.captureOwnerCut(options).cut.events).toHaveLength(4);
    expect(scans()).toBeLessThanOrEqual(1);
  } finally {
    prepared.mockRestore();
    f.close();
  }
});

it.each([
  [
    "external",
    "current_path='other.md',selector_paths_json='[\"other.md\"]' WHERE delivery_id='d-0'",
  ],
  ["external", "restore_fence_generation=restore_fence_generation+1 WHERE delivery_id='d-0'"],
  ["local", "restore_fence_generation=restore_fence_generation+1 WHERE delivery_id='d-0'"],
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
      if (connection === "local") {
        const storage = f.storage as StorageContext;
        storage.quietTx(() => storage.db.exec(sql));
      } else f.write((db) => db.exec(sql));
      expect(() => store.acknowledgeOwnerDeliveryApplication(capture, ack)).toThrow(/damaged/);
      expect(store.ownerDeliveryProgress(capture).terminal?.deliveryId).toBe("d-0");
    } finally {
      f.close();
    }
  },
);

it.each([true, false])("checks author coverage before accepting a checkpoint, due=%s", (due) => {
  const { f, store, coordinates } = owner();
  try {
    const coverage = Array.from({ length: due ? 960 : 1 }, (_, index) => ({
      author: { kind: "human", humanId: "person-" + index, humanName: "Ana" },
      structRanges: [],
      deletionRanges: [],
    }));
    f.write((db) =>
      db
        .prepare(`UPDATE sync_relay_live_update_journal SET
    validation_checkpoint_bytes=update_bytes, validation_checkpoint_sha256=update_digest,
    checkpoint_coverage_json=? WHERE delivery_id='d-1'`)
        .run(JSON.stringify(coverage)),
    );
    const capture = store.openOwnerDelivery(coordinates);
    const first = store.nextOwnerApplication(capture)!;
    store.acknowledgeOwnerDeliveryApplication(capture, {
      ...first.metadata.accepted.receipt,
      localYDocSequence: 2,
      applicationReplayed: false,
    });
    const fresh = store.openOwnerDelivery(coordinates);
    for (const attempt of [capture, fresh]) {
      if (due)
        expect(store.nextOwnerApplication(attempt)?.metadata.accepted.receipt.deliveryId).toBe(
          "d-1",
        );
      else expect(() => store.nextOwnerApplication(attempt)).toThrow(/damaged/);
    }
  } finally {
    f.close();
  }
});
