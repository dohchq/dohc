import { afterEach, expect, it } from "vitest";
import { fixture as ticketFixture, binding, scope } from "../liveTickets.test-helper";
import { openSyncRelayStorage } from "../storage";
import { SERVICE_KEPT_EDITS } from "./serviceKeptEdits";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
const document = { workspaceId: scope.workspaceId, objectId: binding.objectId };
const identity = { replicationEpoch: "epoch-1", streamIdentity: "stream-1" };
const queue = (outboxId: string, of = identity) => ({
  workspaceId: scope.workspaceId,
  identity: of,
  outboxId,
});

it("keeps a server-held refusal and its copy across a relay restart, and refuses a changed table", async () => {
  const f = await ticketFixture();
  cleanups.push(f.close);
  const refuse = (refusalKey: string) =>
    f.storage.recordServiceKeptEdits({
      identity,
      outboxId: "outbox-1",
      binding,
      reason: "invalid-update",
      headDeliveryId: "delivery-1",
      refusalKey,
      nowMs: 5,
    });
  refuse("refusal-1");
  const first = f.storage.readServiceKeptEdits(queue("outbox-1"))!.generation;
  expect(f.storage.serviceKeptEditsHeld(document, identity)).toBe(true);
  expect(() =>
    f.storage.recordServiceKeptEdits({
      identity,
      outboxId: "outbox-1",
      binding,
      reason: "invented",
      headDeliveryId: "delivery-1",
      refusalKey: "refusal-2",
      nowMs: 5,
    }),
  ).toThrow();
  expect(
    f.storage.confirmServiceKeptEditsCopy({
      workspaceId: scope.workspaceId,
      outboxId: "outbox-1",
      generation: first,
      checkpointDigest: null,
    }),
  ).toBe(true);
  refuse("refusal-1");
  expect(f.storage.serviceKeptEditsHeld(document, identity)).toBe(false);
  refuse("refusal-2");
  const reopened = openSyncRelayStorage(f.path, f.config);
  try {
    expect(reopened.listServiceKeptEdits(scope.workspaceId)).toEqual({
      keptEdits: [
        {
          workspaceId: scope.workspaceId,
          identity,
          outboxId: "outbox-1",
          objectId: binding.objectId,
          binding,
          reason: "invalid-update",
          headDeliveryId: "delivery-1",
          generation: first + 1,
          retrying: false,
          copied: false,
        },
      ],
      nextCursor: null,
    });
    expect(reopened.serviceKeptEditsHeld(document, identity)).toBe(true);
  } finally {
    reopened.close();
  }
  f.raw.exec(`DROP INDEX idx_sync_relay_service_kept_edits_object`);
  expect(() => openSyncRelayStorage(f.path, f.config)).toThrow(
    "Service kept edits constraints are damaged.",
  );
  expect(f.raw.prepare(`SELECT count(*) AS count FROM ${SERVICE_KEPT_EDITS}`).get()!.count).toBe(1);
});
