import { createHash } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import type { NativeOwnerActivation } from "@dohc/workspace-engine-client/daemon";
import { createLiveNoteRoutes } from "./liveNoteRoutes.js";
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

const NOTE = {
  workspaceId: "workspace",
  mainVersionId: "main",
  objectId: "object",
  lineageClaimId: "",
};
function engineSeedClient(format: 1 | 2) {
  return seedClientIds(NOTE, SEED.seedMomentId, SEED.seedBlobSha256)[format - 1]!;
}
const BASE_TEXT = {
  projectedMarkdownSha256: createHash("sha256").update("Notes\n").digest("hex"),
  projectedMarkdownByteLength: 6,
};
function fileSeedClient(format: 1 | 2, momentId = "created") {
  return seedClientIds(NOTE, momentId, BASE_TEXT.projectedMarkdownSha256)[format - 1]!;
}

const typed = (baseClientId: number, seed: Record<string, unknown>) =>
  typedRelayNote(20, (close) => cleanup.push(close), baseClientId, seed);

async function activated(
  baseClientId: number,
  seed: Record<string, unknown>,
  capture: (note: TypedRelayNote) => NativeOwnerActivation = (note) => note.capture,
  note?: TypedRelayNote,
) {
  note ??= await typed(baseClientId, seed);
  const validation = createLiveValidationExecutor();
  cleanup.push(() => validation.close());
  const outcome = await note.deployment.storage
    .createServiceActivationStore(note.deployment.history)
    .prepare({
      capture: capture(note),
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

it.each([1, 2] as const)(
  "a base that names no seed, as an older engine or sync enrolment writes it, keeps the format %i seed of the file it was written from",
  async (format) => {
    const seed = fileSeedClient(format);
    const note = await activated(seed, {});
    expect(seedIds(note)).toEqual([seed]);
  },
);

it.each([1, 2] as const)(
  "keeps the format %i seed of a file that reached the relay after the base, as enrolment exports the head after it",
  async (format) => {
    const seed = fileSeedClient(format, "exported-head");
    const note = await activated(seed, {}, (note) => {
      note.appendWrite("exported-head", BASE_TEXT, true);
      return note.captureAt(note.note.fullState);
    });
    expect(seedIds(note)).toEqual([seed]);
  },
);

it.each([1, 2] as const)(
  "gives a format %i note made live before the relay kept seeds its seed when the relay next starts, charged as registration charges it",
  async (format) => {
    const seed = fileSeedClient(format);
    const note = await activated(seed, {});
    const charged = () => ({
      basis: Number(
        note.raw
          .prepare("SELECT accounted_bytes FROM sync_relay_live_document_ordinary_bases")
          .get()!.accounted_bytes,
      ),
      usage: Number(
        note.raw
          .prepare(
            "SELECT usage_bytes FROM sync_relay_workspace_usage WHERE workspace_id='workspace'",
          )
          .get()!.usage_bytes,
      ),
    });
    const registered = charged();
    const row = Buffer.byteLength(
      JSON.stringify(["workspace", "main", "object", note.document.lineageClaimId, seed]),
    );
    note.raw.exec(`BEGIN;
      DELETE FROM sync_relay_live_document_ordinary_seeds;
      UPDATE sync_relay_live_document_ordinary_bases SET accounted_bytes=accounted_bytes-${row};
      UPDATE sync_relay_workspace_usage SET usage_bytes=usage_bytes-${row} WHERE workspace_id='workspace';
      DELETE FROM sync_relay_migrations WHERE migration_id='ordinary-live-seed-backfill-v1';
      COMMIT;`);
    expect(seedIds(note)).toEqual([]);
    note.reopen();
    expect(seedIds(note)).toEqual([seed]);
    expect(charged()).toEqual(registered);
    note.reopen();
    expect(charged()).toEqual(registered);
  },
);

it("leaves a note made live before the relay kept seeds with none when no file it holds is the base's seed", async () => {
  const note = await activated(engineSeedClient(1), {});
  note.raw.exec(
    "DELETE FROM sync_relay_migrations WHERE migration_id='ordinary-live-seed-backfill-v1'",
  );
  note.reopen();
  expect(seedIds(note)).toEqual([]);
});

async function claimSeeds(
  note: TypedRelayNote,
  claims: Record<string, unknown>[] = [
    { ...SEED, objectId: "object", lineageClaimId: note.document.lineageClaimId },
  ],
  userId = "owner",
) {
  const response = await createLiveNoteRoutes(note.deployment.storage)(
    new Request("https://relay.invalid/", { method: "POST", body: JSON.stringify({ claims }) }),
    { route: "live-notes", workspaceId: "workspace", action: "seeds" },
    userId,
  );
  return ((await response.json()) as { results: string[] }).results;
}
const claimRows = (note: TypedRelayNote) =>
  note.raw.prepare("SELECT * FROM sync_relay_live_document_ordinary_seed_claims").all();

it.each([1, 2] as const)(
  "keeps the format %i seed its owner claims for a live note whose base names none and whose seed version never reached the relay",
  async (format) => {
    const seed = engineSeedClient(format);
    const note = await activated(seed, {});
    expect(seedIds(note)).toEqual([]);
    const usage = () =>
      note.raw
        .prepare(
          "SELECT usage_bytes FROM sync_relay_workspace_usage WHERE workspace_id='workspace'",
        )
        .get()!.usage_bytes;
    const before = Number(usage());
    expect(await claimSeeds(note)).toEqual(["kept"]);
    expect(seedIds(note)).toEqual([seed]);
    expect(Number(usage())).toBe(
      before +
        Buffer.byteLength(
          JSON.stringify(["workspace", "main", "object", note.document.lineageClaimId, seed]),
        ),
    );
    expect(await claimSeeds(note)).toEqual(["kept"]);
    note.reopen();
    expect(seedIds(note)).toEqual([seed]);
    expect(claimRows(note)).toEqual([]);
  },
);

it.each([1, 2] as const)(
  "gives a note its owner claimed the format %i seed of before it went live that seed when it goes live",
  async (format) => {
    const seed = engineSeedClient(format);
    const note = await typed(seed, {});
    expect(await claimSeeds(note)).toEqual(["kept"]);
    expect(claimRows(note)).toHaveLength(1);
    await activated(seed, {}, undefined, note);
    expect(seedIds(note)).toEqual([seed]);
    expect(claimRows(note)).toEqual([]);
  },
);

it.each([1, 2] as const)(
  "refuses a format %i seed claim from anyone but the workspace owner",
  async (format) => {
    const live = await activated(engineSeedClient(format), {});
    await expect(claimSeeds(live, undefined, "member")).rejects.toMatchObject({ statusCode: 404 });
    expect(seedIds(live)).toEqual([]);
    const waiting = await typed(engineSeedClient(format), {});
    await expect(claimSeeds(waiting, undefined, "member")).rejects.toMatchObject({
      statusCode: 404,
    });
    expect(claimRows(waiting)).toEqual([]);
  },
);

it.each([1, 2] as const)(
  "keeps no seed a format %i base was not written under, whoever names it",
  async (format) => {
    const forged = [
      { ...SEED, seedBlobSha256: "6".repeat(64) },
      { ...SEED, seedMomentId: "other-moment" },
      { ...SEED, seedMomentId: "" },
      { ...SEED, seedBlobSha256: 5 },
    ];
    const claims = (note: TypedRelayNote) =>
      forged.map((seed) => ({
        ...seed,
        objectId: "object",
        lineageClaimId: note.document.lineageClaimId,
      }));
    const live = await activated(engineSeedClient(format), {});
    expect(await claimSeeds(live, claims(live))).toEqual(forged.map(() => "unverified"));
    expect(seedIds(live)).toEqual([]);
    const waiting = await typed(engineSeedClient(format), {});
    expect(await claimSeeds(waiting, claims(waiting))).toEqual(forged.map(() => "unverified"));
    expect(claimRows(waiting)).toEqual([]);
    await activated(engineSeedClient(format), {}, undefined, waiting);
    expect(seedIds(waiting)).toEqual([]);
  },
);

it("answers unknown for a base the relay does not hold, and keeps nothing", async () => {
  const note = await typed(engineSeedClient(1), {});
  expect(
    await claimSeeds(note, [
      { ...SEED, objectId: "object", lineageClaimId: "7".repeat(64) },
      { ...SEED, objectId: "other", lineageClaimId: note.document.lineageClaimId },
    ]),
  ).toEqual(["unknown", "unknown"]);
  expect(claimRows(note)).toEqual([]);
});

it("never replaces a seed the base already names", async () => {
  const seed = engineSeedClient(1);
  const note = await activated(seed, SEED);
  expect(await claimSeeds(note)).toEqual(["kept"]);
  expect(seedIds(note)).toEqual([seed]);
});

it.each([
  [{}],
  [{ claims: [] }],
  [{ claims: [{ ...SEED, objectId: "object" }] }],
  [{ claims: [{ ...SEED, objectId: "object", lineageClaimId: "7".repeat(64), extra: 1 }] }],
  [{ claims: [{ ...SEED, objectId: "object", lineageClaimId: "7".repeat(63) }] }],
  [{ claims: [{ ...SEED, objectId: "object", lineageClaimId: "7".repeat(64) }], extra: 1 }],
])("refuses a malformed seed claim: %o", async (body) => {
  const note = await typed(engineSeedClient(1), {});
  await expect(
    createLiveNoteRoutes(note.deployment.storage)(
      new Request("https://relay.invalid/", { method: "POST", body: JSON.stringify(body) }),
      { route: "live-notes", workspaceId: "workspace", action: "seeds" },
      "owner",
    ),
  ).rejects.toMatchObject({ statusCode: 400 });
});
