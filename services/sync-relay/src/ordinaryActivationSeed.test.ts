// A note made live through ordinary activation keeps the seed its base update names, once the relay has checked it
// against the editor ids the base was written under.
import { afterEach, expect, it } from "vitest";
import { createLiveValidationExecutor } from "./liveValidation.js";
import type { StorageContext } from "./storage/context.js";
import { liveJournalSeedClientIds } from "./storage/liveUpdateJournal.js";
import { readOrdinaryActivationBasis, seedClientIds } from "./storage/ordinaryActivationBasis.js";
import { ACTIVATION, typedRelayNote, type TypedRelayNote } from "./testing/typedNotes.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const SEED = { seedMomentId: "seed-moment", seedBlobSha256: "5".repeat(64) };

function engineSeedClient(format: 1 | 2) {
  const document = {
    workspaceId: "workspace",
    mainVersionId: "main",
    objectId: "object",
    lineageClaimId: "",
  };
  return seedClientIds(document, SEED.seedMomentId, SEED.seedBlobSha256)[format - 1]!;
}

async function activated(baseClientId: number, seed: Record<string, unknown>) {
  const note = await typedRelayNote(20, (close) => cleanup.push(close), baseClientId, seed);
  const validation = createLiveValidationExecutor();
  cleanup.push(() => validation.close());
  const outcome = await note.deployment.storage
    .createServiceActivationStore(note.deployment.history)
    .prepare({
      capture: note.capture,
      host: note.host,
      registeredAtMs: 3,
      guard() {},
      validate: validation.ordinaryActivation(ACTIVATION.validation),
      bounds: {
        maxCaptureBytes: ACTIVATION.maxCaptureBytes,
        maxBytesPerDrain: ACTIVATION.maxBytesPerDrain,
      },
    });
  expect(outcome).toEqual({ document: note.document, replayed: false, completed: false });
  return note;
}
const seedIds = (note: TypedRelayNote) =>
  liveJournalSeedClientIds(note.deployment.storage as unknown as StorageContext, note.document);

it.each([1, 2] as const)(
  "a note whose base its engine seeded in format %i keeps that seed after ordinary activation",
  async (format) => {
    const seed = engineSeedClient(format);
    const note = await activated(seed, SEED);
    expect(seedIds(note)).toContain(seed);
    const { accounted_bytes, ...basis } = readOrdinaryActivationBasis(
      (note.deployment.storage as unknown as StorageContext).db,
      note.document,
    )!;
    const { workspaceId, mainVersionId, objectId, lineageClaimId } = note.document;
    expect(accounted_bytes).toBe(
      Buffer.byteLength(JSON.stringify(Object.values(basis))) +
        Buffer.byteLength(
          JSON.stringify([workspaceId, mainVersionId, objectId, lineageClaimId, seed]),
        ),
    );
    note.reopen();
    expect(seedIds(note)).toContain(seed);
  },
);

it("keeps no seed the base was not written under", async () => {
  const note = await activated(1, SEED);
  expect(seedIds(note)).toEqual([]);
});

it("activates a capture from an engine that names no seed, with no seed", async () => {
  const note = await activated(engineSeedClient(1), {});
  expect(seedIds(note)).toEqual([]);
});

it.each([
  { seedMomentId: SEED.seedMomentId },
  { ...SEED, seedBlobSha256: "5".repeat(63) },
  { ...SEED, seedMomentId: "" },
])("keeps no seed from a base that names a malformed one: %o", async (seed) => {
  const note = await activated(engineSeedClient(1), seed);
  expect(seedIds(note)).toEqual([]);
});
