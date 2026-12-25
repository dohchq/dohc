import { afterEach, expect, it } from "vitest";
import {
  cleanupLiveDeliveryFixtures,
  registered,
  host,
} from "./liveCommittedDeliveryTestSupport.js";
import { createLiveJournalHistoryAuthority } from "../../../services/sync-relay/src/storage/liveJournalHistory.js";
import { liveDeliveryBookkeepingBytes } from "./liveDeliveryQuotaTestSupport.js";

afterEach(cleanupLiveDeliveryFixtures);

it("records owner origin and ACK progress with exact quota transfer and restart replay", () => {
  const f = registered();
  try {
    const history = createLiveJournalHistoryAuthority({
        namespace: "owner-history",
        reconciled: true,
      }),
      store = f.storage.createLiveCommittedDeliveryStore(history);
    const first = f.storage.commitLiveUpdateJournal(f.capture(f.update("one", "first"), "first"));
    expect(first.result.kind).toBe("accepted");
    const input = {
      host,
      document: f.input.evidence.document,
      actor: f.actor,
      adoptionId: "origin",
      expectedLocalSequence: 1,
      maxBytes: 1_000_000,
      maxEvents: 10,
    };
    const capture = store.captureOwnerCut(input),
      cursor = capture.cut.terminalReceipt!.journalCursor;
    const delta = Number(f.journalRows().usage) - liveDeliveryBookkeepingBytes(f.raw);
    const ack = {
      adoptionId: "origin",
      localYDocSequence: 1,
      terminalCursor: cursor,
      adoptionReplayed: false,
    };
    store.acknowledgeOwnerAdoption(capture, ack);
    expect(Number(f.journalRows().usage) - liveDeliveryBookkeepingBytes(f.raw)).toBe(delta);
    expect(
      f.raw.prepare("SELECT COUNT(*) AS count FROM sync_relay_live_delivery_bootstraps").get()!
        .count,
    ).toBe(0);
    const usage = f.journalRows().usage;
    store.acknowledgeOwnerAdoption(capture, { ...ack, adoptionReplayed: true });
    expect(f.journalRows().usage).toBe(usage);
    expect(
      f.storage.commitLiveUpdateJournal(f.capture(f.update("two", "second"), "second")).result.kind,
    ).toBe("accepted");
    const replay = store.captureOwnerCut({ ...input, throughCursor: cursor });
    expect(replay.cut.events).toHaveLength(1);
    store.acknowledgeOwnerAdoption(replay, { ...ack, adoptionReplayed: true });
    const actor = { kind: "owner" as const, userId: "owner" };
    const latest = store.openOwnerDelivery({ host, document: input.document, actor }),
      receipt = store.nextOwnerApplication(latest)!.metadata.accepted.receipt;
    const before = Number(f.journalRows().usage) - liveDeliveryBookkeepingBytes(f.raw);
    const updateAck = { ...receipt, localYDocSequence: 2, applicationReplayed: false };
    store.acknowledgeOwnerDeliveryApplication(latest, updateAck);
    expect(store.ownerDeliveryProgress(latest)).toEqual({
      adoptionId: "origin",
      adoptionSequence: 1,
      adoptionTerminal: capture.cut.terminalReceipt,
      terminal: receipt,
      sequence: 2,
    });
    expect(Number(f.journalRows().usage) - liveDeliveryBookkeepingBytes(f.raw)).toBe(before);
    expect(() =>
      store.acknowledgeOwnerDeliveryApplication(latest, {
        ...updateAck,
        applicationReplayed: true,
      }),
    ).toThrow();
    expect(
      f.storage.commitLiveUpdateJournal(f.capture(f.update("three", "third"), "third")).result.kind,
    ).toBe("accepted");
    const historical = store.openOwnerDelivery({ host, document: input.document, actor }),
      third = store.nextOwnerApplication(historical)!.metadata.accepted.receipt;
    expect(() =>
      store.acknowledgeOwnerDeliveryApplication(historical, {
        ...updateAck,
        journalCursor: third.journalCursor,
      }),
    ).toThrow();
    store.acknowledgeOwnerDeliveryApplication(historical, {
      ...third,
      localYDocSequence: 1,
      applicationReplayed: false,
    });
    expect(store.ownerDeliveryProgress(historical)).toEqual({
      adoptionId: "origin",
      adoptionSequence: 1,
      adoptionTerminal: capture.cut.terminalReceipt,
      terminal: third,
      sequence: 2,
    });
    expect(
      f.raw.prepare("SELECT COUNT(*) AS count FROM sync_relay_live_delivery_reservations").get()!
        .count,
    ).toBe(0);
  } finally {
    f.close();
  }
});
