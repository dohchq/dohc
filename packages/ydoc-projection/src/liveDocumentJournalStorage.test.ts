import { createRequire } from "node:module";
import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  journalMetadataBytes,
  liveDeliveryBookkeepingBytes,
} from "./liveDeliveryQuotaTestSupport.js";
import { liveBaselineStoredBytes } from "./liveBaselineQuotaTestSupport.js";
import { openSyncRelayStorage } from "../../../services/sync-relay/src/storage.js";
import type { StorageContext } from "../../../services/sync-relay/src/storage/context.js";
import {
  attachLiveJournalHistory,
  createLiveJournalHistoryAuthority,
} from "../../../services/sync-relay/src/storage/liveJournalHistory.js";

import {
  registered as registeredFixture,
  cleanupLiveDeliveryFixtures,
  DatabaseSync,
  host,
} from "./liveCommittedDeliveryTestSupport.js";

function registered() {
  const f = registeredFixture();
  withJournalHistory(f.storage);
  return f;
}

function openJournalStorage(...args: Parameters<typeof openSyncRelayStorage>) {
  return withJournalHistory(openSyncRelayStorage(...args));
}
function withJournalHistory(storage: ReturnType<typeof openSyncRelayStorage>) {
  attachLiveJournalHistory(
    storage as StorageContext,
    createLiveJournalHistoryAuthority({ namespace: "journal-test", reconciled: true }),
  );
  return storage;
}

afterEach(() => {
  vi.restoreAllMocks();
  cleanupLiveDeliveryFixtures();
});

it("commits real named journal evidence, original bytes and immutable replay", () => {
  const f = registered();
  try {
    const actor = { kind: "named", userId: "reader", grantId: "grant" } as const;
    const input = f.capture(f.update(), "delivery", actor);
    expect(input.validation.kind).toBe("accepted");
    if (input.validation.kind !== "accepted") throw new Error("validation refused");
    expect(Array.from(input.updateBytes)).not.toEqual(Array.from(Y.encodeStateAsUpdate(f.doc)));
    const accepted = f.storage.commitLiveUpdateJournal(input);
    expect(accepted.result).toMatchObject({
      kind: "accepted",
      replayed: false,
      receipt: { deliveryId: "delivery", journalCursor: 1, acceptingHostEpoch: 1 },
    });
    expect(accepted.admitted?.updateBytes).toEqual(input.updateBytes);
    expect(accepted.admitted?.metadata.firstSeen).toEqual(
      input.validation.evidence.candidate.ranges,
    );
    const before = f.journalRows();
    expect(before.journal[0]!.validation_checkpoint_bytes).toBeNull();
    expect(before.usage).toBe(
      liveBaselineStoredBytes(f.raw) +
        input.updateBytes.byteLength +
        journalMetadataBytes(f.raw) +
        liveDeliveryBookkeepingBytes(f.raw),
    );
    for (const reopen of [false, true]) {
      const storage = reopen ? openJournalStorage(f.path) : f.storage;
      try {
        const replay = storage.commitLiveUpdateJournal({
          ...input,
          receivedAtMs: 99,
          validation: { kind: "refused", source: "candidate", reason: "capacity-refused" },
        });
        expect(replay).toEqual({ ...accepted, result: { ...accepted.result, replayed: true } });
        expect(
          storage.readCommittedLiveUpdate({
            host,
            document: input.cutToken.document,
            journalCursor: 1,
          }),
        ).toEqual({ kind: "committed", admitted: accepted.admitted });
        expect(f.journalRows()).toEqual(before);
      } finally {
        if (reopen) storage.close();
      }
    }
  } finally {
    f.close();
  }
});

it("rolls back every retained byte when the usage update fails", () => {
  const f = registered();
  try {
    const input = f.capture(f.update()),
      before = f.journalRows();
    f.raw.exec(
      "CREATE TRIGGER fail_journal BEFORE UPDATE ON sync_relay_workspace_usage BEGIN SELECT RAISE(ABORT,'journal injected'); END",
    );
    expect(() => f.storage.commitLiveUpdateJournal(input)).toThrow("journal injected");
    expect(f.journalRows()).toEqual(before);
    f.raw.exec("DROP TRIGGER fail_journal");
    expect(f.storage.commitLiveUpdateJournal(input).result).toMatchObject({
      kind: "accepted",
      receipt: { journalCursor: 1 },
    });
  } finally {
    f.close();
  }
});

it.each(["generation", "grant", "fence"] as const)(
  "checks current %s before exact replay",
  (guard) => {
    const f = registered();
    try {
      const input = f.capture(f.update(), "delivery", {
        kind: "named",
        userId: "reader",
        grantId: "grant",
      });
      expect(f.storage.commitLiveUpdateJournal(input).result.kind).toBe("accepted");
      const sql = {
        generation: "UPDATE sync_relay_share_grants SET generation=5 WHERE grant_id='grant'",
        grant:
          "UPDATE sync_relay_share_grants SET status='revoked',revoked_at_ms=40 WHERE grant_id='grant'",
        fence: "UPDATE sync_relay_live_documents SET restore_fence_generation=2",
      }[guard];
      f.raw.exec(sql);
      const before = f.journalRows();
      if (guard === "fence")
        expect(f.storage.commitLiveUpdateJournal(input).result).toEqual({
          kind: "refused",
          reason: "restore-fenced",
        });
      else expect(f.storage.commitLiveUpdateJournal(input).result.kind).not.toBe("accepted");
      expect(f.journalRows()).toEqual(before);
    } finally {
      f.close();
    }
  },
);

it("does not reinterpret post-write COMMIT busy as a retry or expose an accepted event", () => {
  const f = registered();
  let reopened: ReturnType<typeof openSyncRelayStorage> | undefined;
  let fixtureClosed = false;
  try {
    const input = f.capture(f.update()),
      before = f.journalRows(),
      original = DatabaseSync.prototype.exec;
    const fault = Object.assign(new Error("commit locked"), {
      code: "ERR_SQLITE_ERROR",
      errcode: 5,
    });
    const spy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
      this: InstanceType<typeof DatabaseSync>,
      sql: string,
    ) {
      if (sql === "COMMIT") throw fault;
      return Reflect.apply(original, this, [sql]);
    });
    expect(() => f.storage.commitLiveUpdateJournal(input)).toThrow(fault);
    spy.mockRestore();
    expect(f.journalRows()).toEqual(before);
    expect(f.storage.unavailable.aborted).toBe(true);
    expect(() => f.storage.commitLiveUpdateJournal(input)).toThrow("unavailable");
    f.close();
    fixtureClosed = true;
    reopened = openJournalStorage(f.path);
    expect(reopened.commitLiveUpdateJournal(input).result).toMatchObject({
      kind: "accepted",
      receipt: { journalCursor: 1 },
    });
  } finally {
    reopened?.close();
    if (!fixtureClosed) f.close();
  }
});

it("retains committed recovery after authority, share and object removal, then cascades workspace deletion without cursor reuse", () => {
  const f = registered();
  try {
    const input = f.capture(f.update()),
      committed = f.storage.commitLiveUpdateJournal(input);
    if (!committed.admitted) throw new Error("commit refused");
    f.raw.exec(
      "DELETE FROM sync_relay_live_documents; DELETE FROM sync_relay_share_grants; DELETE FROM sync_relay_shares; DELETE FROM sync_relay_object_moments",
    );
    const reopened = openJournalStorage(f.path);
    try {
      expect(
        reopened.readCommittedLiveUpdate({
          host,
          document: f.input.evidence.document,
          journalCursor: 1,
        }),
      ).toEqual({ kind: "committed", admitted: committed.admitted });
      expect(
        reopened.readCommittedLiveUpdate({
          host,
          document: { ...f.input.evidence.document, objectId: "other" },
          journalCursor: 1,
        }),
      ).toEqual({ kind: "missing" });
    } finally {
      reopened.close();
    }
    f.raw.exec("DELETE FROM sync_relay_workspaces WHERE workspace_id='workspace'");
    expect(f.raw.prepare("SELECT COUNT(*) AS n FROM sync_relay_live_update_journal").get()!.n).toBe(
      0,
    );
    expect(
      f.raw.prepare("SELECT COUNT(*) AS n FROM sync_relay_live_update_struct_provenance").get()!.n,
    ).toBe(0);
    expect(
      f.raw
        .prepare("SELECT seq FROM sqlite_sequence WHERE name='sync_relay_live_update_journal'")
        .get()!.seq,
    ).toBe(1);
    f.raw
      .prepare(
        "INSERT INTO sync_relay_workspaces(workspace_id,owner_user_id,created_at_ms) VALUES (?,?,?)",
      )
      .run("workspace", "owner", 0);
    f.moment(f.input, 2);
    expect(f.storage.registerLiveDocumentBaseline(f.input).kind).toBe("registered");
    f.raw
      .prepare(
        "INSERT INTO sync_relay_shares(share_id,workspace_id,granter_user_id,selector_json,created_at_ms) VALUES ('share','workspace','owner',?,0)",
      )
      .run(JSON.stringify({ paths: ["docs"], versionId: null }));
    expect(
      f.storage.commitLiveUpdateJournal(f.capture(input.updateBytes, "new")).result,
    ).toMatchObject({ kind: "accepted", receipt: { journalCursor: 2 } });
  } finally {
    f.close();
  }
});

function gcCandidate(clientId: number, startClock: number, length: number): Uint8Array {
  const { writeVarUint } = createRequire(import.meta.url)(
    "lib0/encoding",
  ) as typeof import("lib0/encoding");
  const encoder = new Y.UpdateEncoderV1();
  writeVarUint(encoder.restEncoder, 1);
  writeVarUint(encoder.restEncoder, 1);
  encoder.writeClient(clientId);
  writeVarUint(encoder.restEncoder, startClock);
  new Y.GC(Y.createID(clientId, startClock), length).write(encoder, 0);
  writeVarUint(encoder.restEncoder, 1);
  writeVarUint(encoder.restEncoder, clientId);
  writeVarUint(encoder.restEncoder, 1);
  encoder.writeDsClock(startClock);
  encoder.writeDsLen(length);
  return encoder.toUint8Array();
}

it("subtracts prior GC coverage, retaining adjacent first authors and separate clients", () => {
  const f = registered();
  try {
    const admitted = (bytes: Uint8Array, delivery: string) => {
      const input = f.capture(bytes, delivery);
      expect(input.validation.kind).toBe("accepted");
      const result = f.storage.commitLiveUpdateJournal(input);
      if (!result.admitted) throw new Error(JSON.stringify(result));
      return result.admitted.metadata.firstSeen;
    };
    expect(admitted(gcCandidate(91, 0, 2), "a")).toEqual([
      { clientId: 91, startClock: 0, endClock: 2 },
    ]);
    expect(admitted(gcCandidate(91, 0, 5), "b")).toEqual([
      { clientId: 91, startClock: 2, endClock: 5 },
    ]);
    expect(admitted(gcCandidate(91, 1, 3), "duplicate")).toEqual([]);
    expect(admitted(gcCandidate(92, 0, 3), "other")).toEqual([
      { clientId: 92, startClock: 0, endClock: 3 },
    ]);
    expect(
      f
        .journalRows()
        .provenance.map((row) => [
          row.client_id,
          row.start_clock,
          row.end_clock,
          row.journal_cursor,
        ]),
    ).toEqual([
      [91, 0, 2, 1],
      [91, 2, 5, 2],
      [92, 0, 3, 4],
    ]);
  } finally {
    f.close();
  }
});

it("rejects a different host connection before exact replay", () => {
  const f = registered();
  try {
    const input = f.capture(f.update());
    expect(f.storage.commitLiveUpdateJournal(input).result.kind).toBe("accepted");
    const changed = { ...input.host, connectionId: "other" };
    const before = f.journalRows();
    expect(
      f.storage.commitLiveUpdateJournal({ ...input, host: changed as typeof input.host }).result,
    ).toEqual({ kind: "refused", reason: "stale-session" });
    expect(f.journalRows()).toEqual(before);
  } finally {
    f.close();
  }
});

it("compares the captured authority principal before replay", () => {
  const f = registered();
  try {
    const input = f.capture(f.update(), "delivery", {
      kind: "named",
      userId: "reader",
      grantId: "grant",
    });
    expect(f.storage.commitLiveUpdateJournal(input).result.kind).toBe("accepted");
    const changed = { ...input.expectedAuthority, principalId: "other" };
    const before = f.journalRows();
    expect(
      f.storage.commitLiveUpdateJournal({ ...input, expectedAuthority: changed }).result,
    ).toEqual({ kind: "refused", reason: "authority-refused" });
    expect(f.journalRows()).toEqual(before);
  } finally {
    f.close();
  }
});

it("rejects corrupted retained update bytes in cut, replay and committed recovery", () => {
  const f = registered();
  try {
    const input = f.capture(f.update());
    expect(f.storage.commitLiveUpdateJournal(input).result.kind).toBe("accepted");
    const corrupted = Uint8Array.from(input.updateBytes);
    corrupted[corrupted.length - 1] ^= 1;
    f.raw.prepare("UPDATE sync_relay_live_update_journal SET update_bytes=?").run(corrupted);
    expect(() =>
      f.storage.readLiveUpdateJournalCut({ document: f.input.evidence.document }),
    ).toThrow(/damaged/);
    expect(() => f.storage.commitLiveUpdateJournal(input)).toThrow(/damaged/);
    expect(() =>
      f.storage.readCommittedLiveUpdate({
        host,
        document: f.input.evidence.document,
        journalCursor: 1,
      }),
    ).toThrow(/damaged/);
  } finally {
    f.close();
  }
});

it("refuses a moved current document without rewriting history", () => {
  const f = registered();
  try {
    const input = f.capture(f.update());
    f.moment(f.input, 2, { path: "docs/elsewhere.md" });
    const reason = "stale-binding";
    const before = f.journalRows();
    expect(f.storage.readLiveUpdateJournalCut({ document: f.input.evidence.document })).toEqual({
      kind: "refused",
      reason,
    });
    expect(f.storage.commitLiveUpdateJournal(input).result).toEqual({ kind: "refused", reason });
    expect(f.journalRows()).toEqual(before);
  } finally {
    f.close();
  }
});
