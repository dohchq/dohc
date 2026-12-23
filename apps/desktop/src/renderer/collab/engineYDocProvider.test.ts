import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  BLOCK_ELEMENT,
  BODY_SEQUENCE_FIELD,
  BODY_SEQUENCE_SCHEMA_VERSION,
} from "@dohc/ydoc-projection/body-sequence-yjs";
import { YDOC_PENDING_MAX_RECORDS } from "@dohc/workspace-engine-client/ydoc-limits";
import {
  bindEngineYDoc,
  EngineYDocPendingLimitError,
  type EngineYDocBatchScheduler,
  type EngineYDocDelivery,
  type EngineYDocHead,
  type EngineYDocTransport,
} from "./engineYDocProvider";

it.each([false, true])(
  "queues edits made during owner handoff and drains them after terminal result (failure=%s)",
  async (fail) => {
    const fixture = mockTransport();
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    fixture.transport.adoptOwner = async (generation) => {
      expect(generation).toBe(1);
      enter();
      await gate;
      if (fail) throw new Error("adoption refused");
    };
    const binding = await bindEngineYDoc(fixture.transport);
    const text = firstLine(binding.doc!);
    text.insert(0, "before ");
    const adopted = binding.adoptOwner();
    const outcome = adopted.then(
      () => "adopted",
      () => "refused",
    );
    await entered;
    expect(fixture.shipped).toHaveLength(1);
    text.insert(0, "during ");
    expect(fixture.shipped).toHaveLength(1);
    expect(fixture.staged()).toBe(2);
    release();
    expect(await outcome).toBe(fail ? "refused" : "adopted");
    expect(fixture.shipped).toHaveLength(2);
    expect(bodyText(fixture.mainDoc)).toBe(bodyText(binding.doc!));
    await binding.destroy();
    fixture.mainDoc.destroy();
  },
);

// A mock transport standing in for the main-process engine session: it holds a
// "main" Y.Doc, seeds the renderer from it, records every shipped local update,
// and can push a remote delta back. This exercises the renderer half of the
// bridge (seed / ship-local / receive-remote / no-echo) with no Electron.
function mockTransport(
  seedContentLines: string[] = ["Start."],
  applyGate: Promise<void> = Promise.resolve(),
): {
  transport: EngineYDocTransport;
  shipped: Uint8Array[];
  shippedSequences: number[];
  staged: () => number;
  shippedGenerations: number[];
  pushRemote: (update: Uint8Array, lineageGeneration?: number, head?: EngineYDocHead) => void;
  replaceLineage: (input: {
    update: Uint8Array;
    recoveredPaths: string[];
    artifactAssets: readonly import("@dohc/workspace-engine-client").ArtifactAssetDescriptor[];
    head?: EngineYDocHead;
    lineageGeneration: number;
  }) => Promise<void>;
  releaseReplacement: () => void;
  bufferDuringReplacement: (update: Uint8Array, head?: EngineYDocHead) => void;
  acknowledgedGenerations: number[];
  closed: () => boolean;
  events: string[];
  mainDoc: Y.Doc;
} {
  const mainDoc = new Y.Doc();
  mainDoc.transact(() => {
    mainDoc.getMap("meta").set("schemaVersion", BODY_SEQUENCE_SCHEMA_VERSION);
    for (const line of seedContentLines) typeIntoBody(mainDoc, line);
  });
  const shipped: Uint8Array[] = [];
  const shippedSequences: number[] = [];
  const events: string[] = [];
  let staged = 0;
  const shippedGenerations: number[] = [];
  let remoteListener:
    | ((update: Uint8Array, lineageGeneration: number, head?: EngineYDocHead) => void)
    | null = null;
  let replacementListener:
    | ((input: {
        update: Uint8Array;
        recoveredPaths: string[];
        artifactAssets: readonly import("@dohc/workspace-engine-client").ArtifactAssetDescriptor[];
        head?: EngineYDocHead;
        lineageGeneration: number;
      }) => void | Promise<void>)
    | null = null;
  let releaseReplacement!: () => void;
  const replacementReleased = new Promise<void>((resolve) => {
    releaseReplacement = resolve;
  });
  const acknowledgedGenerations: number[] = [];
  const bufferedReplacementUpdates: EngineYDocDelivery[] = [];
  let closed = false;
  const transport: EngineYDocTransport = {
    async open() {
      return {
        available: true,
        initialUpdate: Y.encodeStateAsUpdate(mainDoc),
        objectId: "object-1",
        versionId: "main",
        lineageGeneration: 1,
      };
    },
    stageLocalUpdate() {
      staged += 1;
      return staged;
    },
    async applyLocalUpdate(update, sequence, lineageGeneration) {
      shipped.push(update);
      shippedSequences.push(sequence);
      shippedGenerations.push(lineageGeneration);
      events.push(`apply:${sequence}`);
      // Reflect the shipped edit into the "main" doc, like recordUpdate +
      // apply would, so a subsequent remote diff is computed against it.
      Y.applyUpdate(mainDoc, update);
      await applyGate;
    },
    onRemoteUpdate(listener) {
      remoteListener = listener;
      return () => {
        remoteListener = null;
      };
    },
    onLineageReplacement(listener) {
      replacementListener = listener;
      return () => {
        replacementListener = null;
      };
    },
    async acknowledgeLineageReplacement(lineageGeneration) {
      acknowledgedGenerations.push(lineageGeneration);
      await replacementReleased;
      return bufferedReplacementUpdates.splice(0);
    },
    async close() {
      closed = true;
      events.push("close");
    },
  };
  return {
    transport,
    shipped,
    shippedSequences,
    staged: () => staged,
    shippedGenerations,
    pushRemote: (update, lineageGeneration = 1, head) =>
      remoteListener?.(update, lineageGeneration, head),
    replaceLineage: async (input) => {
      await replacementListener?.(input);
    },
    releaseReplacement,
    bufferDuringReplacement: (update, head) =>
      bufferedReplacementUpdates.push({ update, ...(head ? { head } : {}) }),
    acknowledgedGenerations,
    closed: () => closed,
    events,
    mainDoc,
  };
}

function manualBatchScheduler(): {
  scheduler: EngineYDocBatchScheduler;
  delays: number[];
  pendingCount: () => number;
  runNext: () => Promise<void>;
} {
  let nextHandle = 1;
  const callbacks = new Map<number, () => void>();
  const order: number[] = [];
  const delays: number[] = [];
  return {
    scheduler: {
      schedule(callback, delayMs) {
        const handle = nextHandle;
        nextHandle += 1;
        callbacks.set(handle, callback);
        order.push(handle);
        delays.push(delayMs);
        return handle;
      },
      cancel(handle) {
        callbacks.delete(handle as number);
      },
    },
    delays,
    pendingCount: () => callbacks.size,
    async runNext() {
      const handle = order.shift();
      if (handle === undefined) throw new Error("No scheduled batch to run");
      const callback = callbacks.get(handle);
      if (!callback) throw new Error("The scheduled batch was cancelled");
      callbacks.delete(handle);
      callback();
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

function typeIntoBody(doc: Y.Doc, text: string): void {
  doc.transact(() => {
    const sequence = doc.getText(BODY_SEQUENCE_FIELD);
    const boundary = new Y.XmlElement(BLOCK_ELEMENT);
    boundary.setAttribute("type", "paragraph");
    boundary.setAttribute("path", [] as never);
    sequence.insertEmbed(sequence.length, boundary, {});
    sequence.insert(sequence.length, text, {});
  });
}

/** Types into the first line, at `index` within its letters. */
function firstLine(doc: Y.Doc) {
  const sequence = doc.getText(BODY_SEQUENCE_FIELD);
  return { insert: (index: number, text: string) => sequence.insert(1 + index, text, {}) };
}

function bodyText(doc: Y.Doc): string {
  return doc.getText(BODY_SEQUENCE_FIELD).toString();
}

describe("engine Y.Doc provider — renderer bridge", () => {
  it("retries a rejected batch before later dependent updates and converges exactly", async () => {
    const mainDoc = new Y.Doc();
    mainDoc.getText("plainText").insert(0, "seed");
    const attempts: number[] = [];
    const records: Array<{ update: Uint8Array; id: string }> = [];
    const accepted: number[] = [];
    let staged = 0;
    let rejectFirstAttempt = true;
    const transport: EngineYDocTransport = {
      async open() {
        return {
          available: true,
          initialUpdate: Y.encodeStateAsUpdate(mainDoc),
          lineageGeneration: 1,
        };
      },
      stageLocalUpdate() {
        staged += 1;
        return staged;
      },
      async applyLocalUpdate(update, sequence, _generation, requestId) {
        records.push({ update: new Uint8Array(update), id: requestId });
        attempts.push(sequence);
        if (rejectFirstAttempt) {
          rejectFirstAttempt = false;
          update.fill(0);
          throw new Error("IPC request rejected");
        }
        Y.applyUpdate(mainDoc, update);
        accepted.push(sequence);
      },
      onRemoteUpdate() {
        return () => undefined;
      },
      onLineageReplacement() {
        return () => undefined;
      },
      async acknowledgeLineageReplacement() {
        return [];
      },
      async close() {},
    };
    const batches = manualBatchScheduler();
    const binding = await bindEngineYDoc(transport, batches.scheduler);
    const mirror = binding.doc!;

    mirror.getText("plainText").insert(4, "-one");
    mirror.getText("plainText").insert(8, "-extra");
    await batches.runNext();
    expect(attempts).toEqual([2]);
    expect(accepted).toEqual([]);
    expect(batches.delays).toEqual([0, 250]);

    // This delta advances the same Yjs client clock and depends on the batch
    // that just failed. It is staged while that batch is awaiting retry.
    mirror.getText("plainText").insert(14, "-two");
    expect(staged).toBe(3);

    await batches.runNext();
    expect(attempts).toEqual([2, 2]);
    expect(accepted).toEqual([2]);
    await batches.runNext();
    expect(attempts).toEqual([2, 2, 3]);
    expect(accepted).toEqual([2, 3]);
    expect(records[1]).toEqual(records[0]);
    expect(records[2]?.id).not.toBe(records[0]?.id);
    expect(mainDoc.getText("plainText").toString()).toBe("seed-one-extra-two");
    expect(Array.from(Y.encodeStateVector(mainDoc))).toEqual(
      Array.from(Y.encodeStateVector(mirror)),
    );
    expect(Array.from(Y.encodeStateAsUpdate(mainDoc))).toEqual(
      Array.from(Y.encodeStateAsUpdate(mirror)),
    );

    await binding.destroy();
    mainDoc.destroy();
  });

  it("bounds edits retained behind an in-flight batch and preserves the full mirror on refusal", async () => {
    const fixture = mockTransport([]);
    const scheduler = manualBatchScheduler();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let attempts = 0;
    fixture.transport.applyLocalUpdate = async () => {
      attempts += 1;
      await gate;
    };
    let recoveredText = "";
    let refused: unknown;
    const binding = await bindEngineYDoc(fixture.transport, scheduler.scheduler, {
      onDeliveryFailure(snapshot, error) {
        const recovered = new Y.Doc();
        Y.applyUpdate(recovered, snapshot);
        recoveredText = recovered.getText("plainText").toString();
        recovered.destroy();
        refused = error;
      },
    });
    const text = binding.doc!.getText("plainText");
    text.insert(0, "x");
    await scheduler.runNext();
    expect(attempts).toBe(1);
    for (let index = 1; index < YDOC_PENDING_MAX_RECORDS; index += 1) text.insert(text.length, "x");
    expect(refused).toBeUndefined();
    text.insert(text.length, "x");
    expect(refused).toBeInstanceOf(EngineYDocPendingLimitError);
    expect(recoveredText).toBe("x".repeat(YDOC_PENDING_MAX_RECORDS + 1));
    expect(fixture.staged()).toBe(YDOC_PENDING_MAX_RECORDS);
    text.insert(text.length, "refused");
    expect(fixture.staged()).toBe(YDOC_PENDING_MAX_RECORDS);
    release();
    await binding.destroy();
    expect(attempts).toBe(1);
    fixture.mainDoc.destroy();
  });

  it("keeps an image added since the open with the document, for its recovery", async () => {
    const mock = mockTransport();
    const added = {
      id: "image",
      mimeType: "image/png",
      created: 1,
      ref: "assets/excalidraw/image.png",
      sha256: "a".repeat(64),
    };
    const late = { ...added, id: "late", ref: "assets/excalidraw/late.png" };
    mock.transport.addImage = async () => ({ status: "stored", asset: added });
    mock.transport.readArtifactAsset = async (descriptor) => ({
      descriptor,
      bytes: new Uint8Array([1]),
    });
    const binding = await bindEngineYDoc(mock.transport);
    const file = { ...added, bytes: new Uint8Array([1]), reservedBytes: 0 };
    expect(await binding.addImage(file)).toEqual({ status: "stored", asset: added });
    await binding.readArtifactAsset(late);
    await binding.readArtifactAsset(late);
    expect(binding.artifactAssets).toEqual([added, late]);
    await binding.destroy();
    expect(await binding.addImage(file)).toEqual({ status: "unavailable" });
  });

  it("replaces an independent lineage instead of merging it and rejects stale updates", async () => {
    const mock = mockTransport(["Losing root."]);
    const binding = await bindEngineYDoc(mock.transport);
    const losingDoc = binding.doc!;
    const replacements: Y.Doc[] = [];
    binding.onDocumentReplaced((doc) => replacements.push(doc));

    const winner = new Y.Doc();
    typeIntoBody(winner, "Winning root.");
    const replacementAwaitingMainAcceptance = mock.replaceLineage({
      update: Y.encodeStateAsUpdate(winner),
      recoveredPaths: ["notes/live (recovered).md"],
      artifactAssets: [],
      lineageGeneration: 2,
    });

    const shippedBeforeMainAcceptsWinner = mock.shipped.length;
    typeIntoBody(losingDoc, "Late losing edit.");
    expect(mock.shipped).toHaveLength(shippedBeforeMainAcceptsWinner);
    expect(binding.doc).toBe(losingDoc);
    expect(mock.acknowledgedGenerations).toEqual([2]);

    const winnerBeforeRemote = Y.encodeStateVector(winner);
    typeIntoBody(winner, "Remote during handoff.");
    mock.bufferDuringReplacement(Y.encodeStateAsUpdate(winner, winnerBeforeRemote));
    mock.releaseReplacement();
    await replacementAwaitingMainAcceptance;

    expect(binding.doc).not.toBe(losingDoc);
    expect(bodyText(binding.doc!)).toContain("Winning root.");
    expect(bodyText(binding.doc!)).toContain("Remote during handoff.");
    expect(bodyText(binding.doc!)).not.toContain("Losing root.");
    expect(replacements).toEqual([binding.doc]);

    const staleRemote = new Y.Doc();
    typeIntoBody(staleRemote, "Stale remote.");
    mock.pushRemote(Y.encodeStateAsUpdate(staleRemote), 1);
    expect(bodyText(binding.doc!)).not.toContain("Stale remote.");

    const shippedBefore = mock.shipped.length;
    typeIntoBody(losingDoc, "Queued stale local.");
    expect(mock.shipped).toHaveLength(shippedBefore);

    typeIntoBody(binding.doc!, "Fresh local.");
    await vi.waitFor(() => expect(mock.shippedGenerations.at(-1)).toBe(2));
    await binding.destroy();
  });
});
