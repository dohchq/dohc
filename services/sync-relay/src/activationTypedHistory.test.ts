// Typing any amount must never stop a note from going live. Activation takes the captured baseline and full state as
// given and reads none of the note's history, so it costs what the note's size costs, not what its edit count costs.
// These tests drive the activation itself (`prepare`) with production settings.
import { createHash } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import * as Y from "yjs";
import { createLiveValidationExecutor } from "./liveValidation.js";
import type { StorageContext } from "./storage/context.js";
import { SERVICE_ACTIVATIONS } from "./storage/serviceActivationSchema.js";
import { ServiceActivationRefused } from "./storage/serviceActivation.js";
import { releaseRetiredLiveDelivery } from "./storage/liveDeliveryReservations.js";
import { createLiveMarkdownRegistrationValidator } from "../../../packages/ydoc-projection/src/liveDocumentValidation.js";
import { markdownToYDoc } from "../../../packages/ydoc-projection/src/import-export.js";
import {
  ACTIVATION,
  typedRelayNote as seedTypedRelayNote,
  type TypedRelayNote,
} from "./testing/typedNotes.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const typedRelayNote = (keystrokes: number) =>
  seedTypedRelayNote(keystrokes, (close) => {
    cleanup.push(close);
  });
/** The relay's validation as it runs in production: in its own child process, with the profile's policy. */
function validation() {
  const pool = createLiveValidationExecutor();
  cleanup.push(() => pool.close());
  return pool.ordinaryActivation(ACTIVATION.validation);
}

/** One activation with the self-hosted profile's settings. */
async function activate(note: TypedRelayNote, validate = validation(), capture = note.capture) {
  const store = note.deployment.storage.createServiceActivationStore(note.deployment.history);
  const outcome = await store
    .prepare({
      capture,
      host: note.host,
      registeredAtMs: 3,
      guard() {},
      validate,
      bounds: {
        maxCaptureBytes: ACTIVATION.maxCaptureBytes,
        maxBytesPerDrain: ACTIVATION.maxBytesPerDrain,
      },
    })
    .then(
      (value) => value,
      (error: unknown) => error,
    );
  return { outcome };
}

const activated = (note: TypedRelayNote) => ({
  document: note.document,
  replayed: false,
  completed: false,
});
it("a typed note whose typed rows the relay can no longer read activates from its baseline and full state", async () => {
  const note = await typedRelayNote(20);
  const forgotten = note.raw
    .prepare("DELETE FROM sync_relay_blobs WHERE sha256<>?")
    .run(note.document.lineageClaimId).changes;
  expect(forgotten).toBe(20);
  expect((await activate(note)).outcome).toEqual(activated(note));
});

it("a capture whose full state does not contain its baseline is refused", async () => {
  const note = await typedRelayNote(20);
  const other = markdownToYDoc("Notes\n", { clientID: 9 }),
    unrelated = Y.encodeStateAsUpdate(other);
  other.destroy();
  const { outcome } = await activate(note, validation(), note.captureAt(unrelated));
  expect(outcome).toBeInstanceOf(ServiceActivationRefused);
  expect(outcome).toMatchObject({ message: "Native activation does not contain its baseline." });
});

function replacedLineage(note: TypedRelayNote) {
  const seed = markdownToYDoc("Accepted change\n", { clientID: 3 }),
    baseline = Y.encodeStateAsUpdate(seed);
  seed.destroy();
  const document = {
    ...note.document,
    lineageClaimId: createHash("sha256").update(baseline).digest("hex"),
  };
  const projected = createLiveMarkdownRegistrationValidator(ACTIVATION.validation)({
    document,
    currentPath: note.path,
    checkpoint: baseline,
  });
  if (projected.kind !== "accepted") throw new Error("Invalid replaced note fixture.");
  note.appendWrite("accepted-change", projected.evidence, true);
  const baseRelaySeq = note.appendUpdate(baseline, {
    isBaseState: true,
    lineageClaimId: document.lineageClaimId,
  });
  const captured = note.captureAt(baseline);
  const baseOriginSeq = Number(
    note.raw.prepare("SELECT origin_seq FROM sync_relay_log WHERE relay_seq=?").get(baseRelaySeq)!
      .origin_seq,
  );
  return {
    document,
    capture: {
      ...captured,
      activationId: `ordinary-activation-${"b".repeat(64)}`,
      baselineBytes: Buffer.from(baseline),
      source: { ...captured.source, ...document, baseOriginSeq, baseRelaySeq },
    },
  };
}
const liveDocumentRows = (note: TypedRelayNote) =>
  note.raw
    .prepare(
      "SELECT lineage_claim_id,lineage_state,admission_state,replaces_lineage_claim_id FROM sync_relay_live_documents ORDER BY lineage_state DESC",
    )
    .all();

function retire(note: Awaited<ReturnType<typeof typedRelayNote>>) {
  const storage = note.deployment.storage as StorageContext;
  storage.tx(() => {
    storage.db
      .prepare(
        `UPDATE ${SERVICE_ACTIVATIONS} SET retire_requested_at_ms=3,retire_restore_generation=1,retire_accepted_cursor=0,
        retired_at_ms=3,retired_boundary_json='null',state_bytes=NULL`,
      )
      .run();
    releaseRetiredLiveDelivery(storage, note.document, note.host.hostId);
  });
}

it("a note whose text was replaced while it was off goes live on its new lineage", async () => {
  const note = await typedRelayNote(20);
  const validate = validation();
  expect((await activate(note, validate)).outcome).toMatchObject({ replayed: false });
  retire(note);
  const replaced = replacedLineage(note);
  expect((await activate(note, validate, replaced.capture)).outcome).toEqual({
    document: replaced.document,
    replayed: false,
    completed: false,
  });
  expect(liveDocumentRows(note)).toEqual([
    {
      lineage_claim_id: note.document.lineageClaimId,
      lineage_state: "retired",
      admission_state: "closed",
      replaces_lineage_claim_id: null,
    },
    {
      lineage_claim_id: replaced.document.lineageClaimId,
      lineage_state: "current",
      admission_state: "open",
      replaces_lineage_claim_id: note.document.lineageClaimId,
    },
  ]);
});
