import { hasPendingYDocDeliveries, settleYDocDeliveries } from "../pendingYDocDeliveries";
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { EXCALIDRAW_SCENE_ROOTS } from "@dohc/workspace-contracts/live-documents";
import {
  BLOCK_ELEMENT,
  BODY_SEQUENCE_FIELD,
  BODY_SEQUENCE_SCHEMA_VERSION,
} from "@dohc/ydoc-projection/body-sequence-yjs";
import {
  YDOC_PENDING_MAX_BYTES,
  YDOC_PENDING_MAX_RECORDS,
} from "@dohc/workspace-engine-client/ydoc-limits";
import { ENGINE_YDOC_UPDATE_MAX_BYTES } from "../../ipc/channels";
import {
  bindEngineYDoc,
  DELIVERY_STALL_ATTEMPTS,
  EngineYDocDeliveryRefusedError,
  EngineYDocDeliveryStalledError,
  EngineYDocPendingLimitError,
  EngineYDocUpdateTooLargeError,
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

it.each([false, true])(
  "destroy drains edits queued during an unfinished owner handoff (failure=%s)",
  async (fail) => {
    const fixture = mockTransport();
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    fixture.transport.adoptOwner = async () => {
      enter();
      await gate;
      if (fail) throw new Error("adoption refused");
    };
    const binding = await bindEngineYDoc(fixture.transport);
    const text = firstLine(binding.doc!);
    text.insert(0, "before ");
    const handoff = binding.adoptOwner().then(
      () => "adopted",
      () => "refused",
    );
    await entered;
    text.insert(0, "during ");
    const expected = bodyText(binding.doc!);
    const destroying = binding.destroy();
    expect(fixture.closed()).toBe(false);
    expect(fixture.shipped).toHaveLength(1);
    release();
    expect(await handoff).toBe("refused");
    await destroying;
    expect(fixture.shipped).toHaveLength(2);
    expect(bodyText(fixture.mainDoc)).toBe(expected);
    expect(fixture.events.at(-1)).toBe("close");
    expect(fixture.closed()).toBe(true);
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

async function measureProviderDelivery(kind: "text" | "scene"): Promise<{
  requests: number;
  p95Ms: number;
  p99Ms: number;
}> {
  let now = 0;
  let nextHandle = 0;
  const callbacks = new Map<number, { at: number; callback: () => void }>();
  const scheduler: EngineYDocBatchScheduler = {
    schedule(callback, delayMs) {
      const handle = ++nextHandle;
      // Model one millisecond for next-turn dispatch, without IPC jitter.
      callbacks.set(handle, { at: now + Math.max(1, delayMs), callback });
      return handle;
    },
    cancel(handle) {
      callbacks.delete(handle as number);
    },
  };
  async function advanceTo(target: number): Promise<void> {
    for (;;) {
      const next = [...callbacks.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > target) break;
      now = next[1].at;
      callbacks.delete(next[0]);
      next[1].callback();
      for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
    }
    now = target;
  }
  const main = new Y.Doc();
  main.clientID = 1;
  const initializeDoc = (doc: Y.Doc): void => {
    if (kind === "scene") doc.getMap(EXCALIDRAW_SCENE_ROOTS.revisions);
    else doc.getText("plainText");
  };
  initializeDoc(main);
  const stagedAt: number[] = [];
  const latencies: number[] = [];
  let acknowledged = 0;
  let requests = 0;
  const binding = await bindEngineYDoc(
    {
      initializeDoc,
      async open() {
        return {
          available: true,
          initialUpdate: Y.encodeStateAsUpdate(main),
          lineageGeneration: 1,
        };
      },
      stageLocalUpdate() {
        stagedAt.push(now);
        return stagedAt.length;
      },
      applyLocalUpdate(update, sequence) {
        requests += 1;
        Y.applyUpdate(main, update);
        while (acknowledged < sequence) latencies.push(now - stagedAt[acknowledged++]!);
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
    },
    scheduler,
  );
  binding.doc!.clientID = 2;
  const count = kind === "scene" ? 120 : 100;
  const interval = kind === "scene" ? 1000 / 60 : 137;
  for (let index = 0; index < count; index += 1) {
    await advanceTo(index * interval);
    if (kind === "scene") {
      binding
        .doc!.getMap(EXCALIDRAW_SCENE_ROOTS.revisions)
        .set("dragged", { x: index, y: index * 2 });
    } else {
      const text = binding.doc!.getText("plainText");
      text.insert(text.length, "x");
    }
  }
  await advanceTo(count * interval);
  await binding.flushPendingLocalUpdates();
  expect([...Y.encodeStateVector(main)]).toEqual([...Y.encodeStateVector(binding.doc!)]);
  expect([...Y.encodeStateAsUpdate(main)]).toEqual([...Y.encodeStateAsUpdate(binding.doc!)]);
  expect(latencies).toHaveLength(count);
  latencies.sort((a, b) => a - b);
  const result = {
    requests,
    p95Ms: latencies[Math.ceil(count * 0.95) - 1]!,
    p99Ms: latencies[Math.ceil(count * 0.99) - 1]!,
  };
  await binding.destroy();
  main.destroy();
  return result;
}

describe("engine Y.Doc provider — renderer bridge", () => {
  it("replaces artifact asset authority before notifying replacement listeners", async () => {
    const loser = {
      id: "loser",
      mimeType: "image/png",
      created: 1,
      ref: "assets/loser.png",
      sha256: "a".repeat(64),
    };
    const winner = {
      ...loser,
      id: "winner",
      ref: "assets/winner.png",
      sha256: "b".repeat(64),
    };
    const mock = mockTransport();
    const originalOpen = mock.transport.open;
    mock.transport.open = async () => ({
      ...(await originalOpen()),
      artifactAssets: [loser],
    });
    const binding = await bindEngineYDoc(mock.transport);
    const observed: string[][] = [];
    binding.onDocumentReplaced(() => {
      observed.push(binding.artifactAssets.map((asset) => asset.id));
    });
    const replacement = new Y.Doc();
    typeIntoBody(replacement, "winner");

    const replacing = mock.replaceLineage({
      update: Y.encodeStateAsUpdate(replacement),
      recoveredPaths: [],
      artifactAssets: [winner],
      lineageGeneration: 2,
    });
    mock.releaseReplacement();
    await replacing;

    expect(binding.artifactAssets).toEqual([winner]);
    expect(observed).toEqual([[winner.id]]);
    expect(binding.artifactAssets).not.toContainEqual(loser);
    await binding.destroy();
  });

  it("declares scene maps before applying initial and remote updates", async () => {
    const seed = new Y.Doc();
    seed.getMap(EXCALIDRAW_SCENE_ROOTS.revisions).set("initial", "one");
    let remoteListener: (update: Uint8Array, lineageGeneration: number) => void = () => {
      throw new Error("Remote listener was not registered.");
    };
    let initialized = false;
    const binding = await bindEngineYDoc({
      initializeDoc(doc) {
        doc.getMap(EXCALIDRAW_SCENE_ROOTS.revisions);
        doc.getMap(EXCALIDRAW_SCENE_ROOTS.appState);
        doc.getMap(EXCALIDRAW_SCENE_ROOTS.assets);
        initialized = true;
      },
      async open() {
        return {
          available: true,
          initialUpdate: Y.encodeStateAsUpdate(seed),
          lineageGeneration: 1,
        };
      },
      stageLocalUpdate: () => 1,
      applyLocalUpdate: () => undefined,
      onRemoteUpdate(listener) {
        remoteListener = listener;
        return () => undefined;
      },
      onLineageReplacement() {
        return () => undefined;
      },
      async acknowledgeLineageReplacement() {
        return [];
      },
      close: async () => undefined,
    });

    expect(initialized).toBe(true);
    expect(binding.doc?.share.get(EXCALIDRAW_SCENE_ROOTS.revisions)).toBeInstanceOf(Y.Map);
    expect(binding.doc?.getMap(EXCALIDRAW_SCENE_ROOTS.revisions).get("initial")).toBe("one");

    const remote = new Y.Doc();
    remote.getMap(EXCALIDRAW_SCENE_ROOTS.assets).set("remote", "two");
    remoteListener(Y.encodeStateAsUpdate(remote), 1);
    expect(binding.doc?.share.get(EXCALIDRAW_SCENE_ROOTS.assets)).toBeInstanceOf(Y.Map);
    expect(binding.doc?.getMap(EXCALIDRAW_SCENE_ROOTS.assets).get("remote")).toBe("two");

    await binding.destroy();
  });

  it("keeps text delivery on the next turn and batches a two-second 60 Hz drawing drag", async () => {
    // This runs real provider scheduling, merging and transport delivery with
    // a deterministic clock and an immediate main Y.Doc. It excludes IPC,
    // disk, rendering and event-loop load from the latency measurement.
    expect(await measureProviderDelivery("text")).toEqual({ requests: 100, p95Ms: 1, p99Ms: 1 });
    expect((await measureProviderDelivery("scene")).requests).toBe(60);
  });

  it("does not lose a lineage replacement announced while open is in flight", async () => {
    const initial = new Y.Doc();
    typeIntoBody(initial, "Losing root.");
    const winner = new Y.Doc();
    typeIntoBody(winner, "Winning root.");
    let replacementListener:
      | ((input: {
          update: Uint8Array;
          recoveredPaths: string[];
          artifactAssets: readonly import("@dohc/workspace-engine-client").ArtifactAssetDescriptor[];
          lineageGeneration: number;
        }) => void | Promise<void>)
      | null = null;
    const acknowledged: number[] = [];
    const transport: EngineYDocTransport = {
      async open() {
        void replacementListener?.({
          update: Y.encodeStateAsUpdate(winner),
          recoveredPaths: [],
          artifactAssets: [],
          lineageGeneration: 2,
        });
        return {
          available: true,
          initialUpdate: Y.encodeStateAsUpdate(initial),
          lineageGeneration: 1,
        };
      },
      stageLocalUpdate: () => 1,
      applyLocalUpdate() {},
      onRemoteUpdate() {
        return () => undefined;
      },
      onLineageReplacement(listener) {
        replacementListener = listener;
        return () => {
          replacementListener = null;
        };
      },
      async acknowledgeLineageReplacement(lineageGeneration) {
        acknowledged.push(lineageGeneration);
        return [];
      },
      async close() {},
    };

    const binding = await bindEngineYDoc(transport);
    await vi.waitFor(() => expect(acknowledged).toEqual([2]));

    expect(bodyText(binding.doc!)).toContain("Winning root.");
    expect(bodyText(binding.doc!)).not.toContain("Losing root.");
    await binding.destroy();
  });
  it("seeds the mirror doc from the engine's initial state before binding", async () => {
    const mock = mockTransport(["Seeded from engine."]);
    const batches = manualBatchScheduler();
    const binding = await bindEngineYDoc(mock.transport, batches.scheduler);
    expect(binding.available).toBe(true);
    expect(binding.doc).not.toBeNull();
    expect(binding.objectId).toBe("object-1");
    expect(binding.versionId).toBe("main");
    expect(bodyText(binding.doc!)).toContain("Seeded from engine.");
    await binding.destroy();
  });

  it("flushes an accepted local edit before a path mutation may continue", async () => {
    const mock = mockTransport();
    const batches = manualBatchScheduler();
    const binding = await bindEngineYDoc(mock.transport, batches.scheduler);

    typeIntoBody(binding.doc!, "Rename-safe edit.");
    expect(batches.pendingCount()).toBe(1);
    expect(mock.shipped).toEqual([]);

    await binding.flushPendingLocalUpdates();

    expect(batches.pendingCount()).toBe(0);
    expect(mock.shipped).toHaveLength(1);
    expect(bodyText(mock.mainDoc)).toContain("Rename-safe edit.");
    await binding.destroy();
  });

  it("ships a local editor edit to main, and does not ship engine-sourced updates back (no echo)", async () => {
    const mock = mockTransport();
    const batches = manualBatchScheduler();
    const binding = await bindEngineYDoc(mock.transport, batches.scheduler);
    const doc = binding.doc!;

    expect(mock.shipped.length).toBe(0);

    typeIntoBody(doc, "Local edit.");
    expect(mock.staged()).toBe(1);
    expect(mock.shipped.length).toBe(0);

    // A remote delta main forwards is applied to the mirror but is not shipped
    // back (that would echo-storm).
    const before = Y.encodeStateVector(mock.mainDoc);
    typeIntoBody(mock.mainDoc, "Remote peer edit.");
    const remoteDelta = Y.encodeStateAsUpdate(mock.mainDoc, before);
    mock.pushRemote(remoteDelta);

    expect(bodyText(doc)).toContain("Remote peer edit.");
    expect(mock.staged()).toBe(1); // the remote apply was not staged or echoed
    expect(mock.shipped.length).toBe(0);

    await batches.runNext();
    expect(mock.shipped.length).toBe(1);
    expect(mock.shippedSequences).toEqual([1]);
    expect(bodyText(mock.mainDoc)).toContain("Local edit.");

    await binding.destroy();
  });

  it("gathers typing for as long as main asks before the next update", async () => {
    const mock = mockTransport();
    const batches = manualBatchScheduler();
    let answer: number | undefined = 1_000;
    const binding = await bindEngineYDoc(
      {
        ...mock.transport,
        async applyLocalUpdate(...args) {
          await mock.transport.applyLocalUpdate(...args);
          return answer;
        },
      },
      batches.scheduler,
    );
    const doc = binding.doc!;

    typeIntoBody(doc, "First.");
    await binding.flushPendingLocalUpdates();
    typeIntoBody(doc, "Second.");
    typeIntoBody(doc, "Third.");
    expect(batches.delays).toEqual([0, 1_000]);
    answer = undefined;
    await binding.flushPendingLocalUpdates();
    expect(mock.shippedSequences).toEqual([1, 3]);

    typeIntoBody(doc, "Fourth.");
    expect(batches.delays).toEqual([0, 1_000, 0]);
    await binding.destroy();
    expect(mock.shippedSequences).toEqual([1, 3, 4]);
    expect(bodyText(mock.mainDoc)).toContain("Fourth.");
  });

  it("merges same-owner transactions at flush using the newest staged sequence", async () => {
    const mock = mockTransport();
    const batches = manualBatchScheduler();
    const binding = await bindEngineYDoc(mock.transport, batches.scheduler);
    const doc = binding.doc!;

    typeIntoBody(doc, "Frame one.");
    typeIntoBody(doc, "Frame two.");
    typeIntoBody(doc, "Frame three.");

    expect(mock.staged()).toBe(3);
    expect(mock.shipped).toHaveLength(0);
    expect(batches.delays).toEqual([0]);
    expect(batches.pendingCount()).toBe(1);

    await batches.runNext();
    await binding.flushPendingLocalUpdates();

    expect(mock.shipped).toHaveLength(1);
    expect(mock.shippedSequences).toEqual([3]);
    expect(bodyText(mock.mainDoc)).toContain("Frame one.");
    expect(bodyText(mock.mainDoc)).toContain("Frame two.");
    expect(bodyText(mock.mainDoc)).toContain("Frame three.");
    await binding.destroy();
  });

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
  it.each([
    { failures: Infinity, refused: true },
    { failures: DELIVERY_STALL_ATTEMPTS - 1, refused: false },
  ])(
    "stops a delivery that keeps failing after its last try and sets the mirror aside (failures=$failures)",
    async ({ failures, refused }) => {
      const mock = mockTransport();
      let attempts = 0;
      mock.transport.applyLocalUpdate = async () => {
        attempts += 1;
        if (attempts <= failures) throw new Error("main could not apply the update");
      };
      const handed: unknown[] = [];
      const batches = manualBatchScheduler();
      const binding = await bindEngineYDoc(mock.transport, batches.scheduler, {
        onDeliveryFailure(snapshot, error) {
          const recovered = new Y.Doc();
          Y.applyUpdate(recovered, snapshot);
          expect(bodyText(recovered)).toContain("Stalled edit.");
          recovered.destroy();
          handed.push(error);
        },
      });
      typeIntoBody(binding.doc!, "Stalled edit.");

      for (let run = 0; run <= DELIVERY_STALL_ATTEMPTS && batches.pendingCount() > 0; run += 1)
        await batches.runNext();

      expect(attempts).toBe(DELIVERY_STALL_ATTEMPTS);
      expect(handed).toHaveLength(refused ? 1 : 0);
      if (refused) {
        expect(handed[0]).toBeInstanceOf(EngineYDocDeliveryStalledError);
        expect((handed[0] as Error).message).toBe(
          "dohc could not save this edit after 120 tries over 30 seconds. Copy the set-aside edit below.",
        );
      }
      expect(batches.delays.filter((delay) => delay === 250)).toHaveLength(
        DELIVERY_STALL_ATTEMPTS - 1,
      );
      await binding.destroy();
    },
  );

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

  it("bounds staged bytes before the record limit and recovers the latest full state", async () => {
    const fixture = mockTransport([]);
    const scheduler = manualBatchScheduler();
    const payload = "x".repeat(1024 * 1024);
    let refused: unknown;
    let recoveredValue: unknown;
    const binding = await bindEngineYDoc(fixture.transport, scheduler.scheduler, {
      onDeliveryFailure(snapshot, error) {
        const recovered = new Y.Doc();
        Y.applyUpdate(recovered, snapshot);
        recoveredValue = recovered.getMap("values").get("latest");
        recovered.destroy();
        refused = error;
      },
    });
    for (let index = 0; index < 32; index += 1) {
      binding.doc!.getMap("values").set("latest", payload + index);
    }
    expect(refused).toBeInstanceOf(EngineYDocPendingLimitError);
    expect((refused as EngineYDocPendingLimitError).observedBytes).toBeGreaterThan(
      YDOC_PENDING_MAX_BYTES,
    );
    expect((refused as EngineYDocPendingLimitError).observedRecords).toBeLessThan(
      YDOC_PENDING_MAX_RECORDS,
    );
    expect(recoveredValue).toBe(payload + 31);
    expect(fixture.staged()).toBe(31);
    expect(scheduler.pendingCount()).toBe(0);
    await binding.destroy();
    expect(fixture.shipped).toHaveLength(0);
    fixture.mainDoc.destroy();
  });

  it("sets aside one oversized update and lets teardown complete", async () => {
    const seed = new Y.Doc();
    seed.getText("plainText");
    let applyAttempts = 0;
    let closed = false;
    const transport: EngineYDocTransport = {
      async open() {
        return {
          available: true,
          initialUpdate: Y.encodeStateAsUpdate(seed),
          lineageGeneration: 1,
        };
      },
      stageLocalUpdate: () => 1,
      applyLocalUpdate() {
        applyAttempts += 1;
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
      async close() {
        closed = true;
      },
    };
    const batches = manualBatchScheduler();
    let refusal: { constraint: string; limitBytes: number; observedBytes: number } | undefined;
    let recoveredText = "";
    const binding = await bindEngineYDoc(transport, batches.scheduler, {
      onDeliveryFailure(_snapshot, error, doc) {
        refusal = error as {
          constraint: string;
          limitBytes: number;
          observedBytes: number;
        };
        recoveredText = doc.getText("plainText").toString();
      },
    });

    const text = "x".repeat(ENGINE_YDOC_UPDATE_MAX_BYTES + 1);
    binding.doc!.getText("plainText").insert(0, text);
    await batches.runNext();

    expect(applyAttempts).toBe(0);
    expect(refusal).toMatchObject({
      constraint: "ENGINE_YDOC_UPDATE_MAX_BYTES",
      limitBytes: ENGINE_YDOC_UPDATE_MAX_BYTES,
    });
    expect(refusal!.observedBytes).toBeGreaterThan(ENGINE_YDOC_UPDATE_MAX_BYTES);
    expect(recoveredText).toBe(text);

    await binding.destroy();
    expect(closed).toBe(true);
    seed.destroy();
  });

  it("accepts fresh local edits after an independent lineage replaces a permanent refusal", async () => {
    const mock = mockTransport(["Losing root."]);
    const batches = manualBatchScheduler();
    const baseApply = mock.transport.applyLocalUpdate.bind(mock.transport);
    let refuseNext = true;
    const binding = await bindEngineYDoc(
      {
        ...mock.transport,
        async applyLocalUpdate(update, sequence, generation, requestId) {
          if (refuseNext) {
            refuseNext = false;
            throw new EngineYDocUpdateTooLargeError(ENGINE_YDOC_UPDATE_MAX_BYTES + 1);
          }
          await baseApply(update, sequence, generation, requestId);
        },
      },
      batches.scheduler,
    );

    typeIntoBody(binding.doc!, " refused");
    await batches.runNext();
    expect(mock.shipped).toHaveLength(0);

    const winner = new Y.Doc();
    typeIntoBody(winner, "Winner.");
    const replacing = mock.replaceLineage({
      update: Y.encodeStateAsUpdate(winner),
      recoveredPaths: [],
      artifactAssets: [],
      lineageGeneration: 2,
    });
    mock.releaseReplacement();
    await replacing;

    typeIntoBody(binding.doc!, " fresh");
    await batches.runNext();
    expect(mock.shippedGenerations).toEqual([2]);
    expect(bodyText(binding.doc!)).toContain("fresh");
    await binding.destroy();
  });

  it("falls back (doc:null) when the transport reports the doc is not engine-backed", async () => {
    const transport: EngineYDocTransport = {
      async open() {
        return { available: false };
      },
      stageLocalUpdate() {
        return null;
      },
      applyLocalUpdate() {},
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
    const binding = await bindEngineYDoc(transport);
    expect(binding.available).toBe(false);
    expect(binding.doc).toBeNull();
    expect(binding.objectId).toBeNull();
    expect(binding.versionId).toBeNull();
    await binding.destroy();
  });

  it("keeps invalid scene asset authority terminal and closes the transport", async () => {
    let closes = 0;
    const transport: EngineYDocTransport = {
      async open() {
        return { available: false, artifactAssetsInvalid: true };
      },
      stageLocalUpdate() {
        return null;
      },
      applyLocalUpdate() {},
      onRemoteUpdate() {
        return () => undefined;
      },
      onLineageReplacement() {
        return () => undefined;
      },
      async acknowledgeLineageReplacement() {
        return [];
      },
      async close() {
        closes += 1;
      },
    };
    const binding = await bindEngineYDoc(transport);
    expect(binding).toMatchObject({
      available: false,
      doc: null,
      artifactAssetsInvalid: true,
      engineMayHoldDocument: false,
    });
    await binding.destroy();
    expect(closes).toBe(1);
  });

  it("destroy closes the engine session and stops shipping edits (idempotent)", async () => {
    let releaseApply!: () => void;
    const applyGate = new Promise<void>((resolve) => {
      releaseApply = resolve;
    });
    const mock = mockTransport(["Start."], applyGate);
    const batches = manualBatchScheduler();
    const binding = await bindEngineYDoc(mock.transport, batches.scheduler);
    const doc = binding.doc!;

    typeIntoBody(doc, "Pending at teardown.");
    const destroying = binding.destroy();
    await Promise.resolve();
    expect(mock.events).toEqual(["apply:1"]);
    expect(mock.closed()).toBe(false);
    expect(batches.pendingCount()).toBe(0);

    releaseApply();
    await destroying;
    expect(mock.closed()).toBe(true);
    expect(mock.events).toEqual(["apply:1", "close"]);

    const shippedBefore = mock.shipped.length;
    typeIntoBody(doc, "After destroy.");
    expect(mock.shipped.length).toBe(shippedBefore);

    await binding.destroy();
    expect(mock.events).toEqual(["apply:1", "close"]);
  });

  it("waits for an in-flight local update before closing", async () => {
    const mock = mockTransport();
    let releaseUpdate!: () => void;
    const pendingUpdate = new Promise<void>((resolve) => {
      releaseUpdate = resolve;
    });
    mock.transport.applyLocalUpdate = async (update) => {
      await pendingUpdate;
      Y.applyUpdate(mock.mainDoc, update);
    };
    const binding = await bindEngineYDoc(mock.transport);
    typeIntoBody(binding.doc!, "Final edit.");

    const destroying = binding.destroy();
    await Promise.resolve();
    expect(mock.closed()).toBe(false);

    releaseUpdate();
    await destroying;
    expect(mock.closed()).toBe(true);
    expect(bodyText(mock.mainDoc)).toContain("Final edit.");
  });

  it("captures the final mirror before close when delivery stays unavailable", async () => {
    const mock = mockTransport();
    const order: string[] = [];
    mock.transport.applyLocalUpdate = async () => {
      throw new Error("delivery stayed unavailable");
    };
    mock.transport.close = async () => {
      order.push("close");
    };
    const binding = await bindEngineYDoc(mock.transport, undefined, {
      onDeliveryFailure(snapshot) {
        const recovered = new Y.Doc();
        Y.applyUpdate(recovered, snapshot);
        expect(bodyText(recovered)).toContain("Set aside edit.");
        recovered.destroy();
        order.push("recovery");
      },
    });
    typeIntoBody(binding.doc!, "Set aside edit.");

    await binding.destroy();

    expect(order).toEqual(["recovery", "close"]);
  });

  it("captures a terminal refusal once without retrying the retired lineage", async () => {
    vi.useFakeTimers();
    try {
      const mock = mockTransport();
      let attempts = 0;
      const recovered: string[] = [];
      mock.transport.applyLocalUpdate = async () => {
        attempts += 1;
        throw new EngineYDocDeliveryRefusedError("lineage-transition");
      };
      const binding = await bindEngineYDoc(mock.transport, undefined, {
        onDeliveryFailure(snapshot) {
          const restored = new Y.Doc();
          Y.applyUpdate(restored, snapshot);
          recovered.push(bodyText(restored));
          restored.destroy();
        },
      });

      typeIntoBody(binding.doc!, "Retired edit.");
      await vi.advanceTimersByTimeAsync(30_000);

      expect(attempts).toBe(1);
      expect(recovered.at(-1)).toContain("Retired edit.");
      await binding.destroy();
      expect(attempts).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a synchronous terminal-recovery failure before destroying the mirror", async () => {
    const mock = mockTransport();
    const recoveryError = new Error("recovery storage unavailable");
    let closed = false;
    mock.transport.applyLocalUpdate = async () => {
      throw new EngineYDocDeliveryRefusedError("session-unavailable");
    };
    mock.transport.close = async () => {
      closed = true;
    };
    const binding = await bindEngineYDoc(mock.transport, undefined, {
      onDeliveryFailure() {
        throw recoveryError;
      },
    });

    typeIntoBody(binding.doc!, "Keep this edit.");

    await expect(binding.destroy()).rejects.toBe(recoveryError);
    expect(closed).toBe(true);
  });

  it("stops retrying when a full-state repair receives a terminal refusal", async () => {
    vi.useFakeTimers();
    try {
      const mock = mockTransport();
      let attempts = 0;
      const recovered: string[] = [];
      mock.transport.applyLocalUpdate = async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("transient delivery failure");
        throw new EngineYDocDeliveryRefusedError("session-unavailable");
      };
      const binding = await bindEngineYDoc(mock.transport, undefined, {
        onDeliveryFailure(snapshot) {
          const restored = new Y.Doc();
          Y.applyUpdate(restored, snapshot);
          recovered.push(bodyText(restored));
          restored.destroy();
        },
      });

      typeIntoBody(binding.doc!, "Repair was refused.");
      await vi.advanceTimersByTimeAsync(30_000);

      expect(attempts).toBe(2);
      expect(recovered.at(-1)).toContain("Repair was refused.");
      await binding.destroy();
      expect(attempts).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drains an old delivery and preserves its mirror before acknowledging a replacement", async () => {
    const mock = mockTransport(["Losing root."]);
    let rejectDelivery!: (error: Error) => void;
    const heldDelivery = new Promise<void>((_resolve, reject) => {
      rejectDelivery = reject;
    });
    mock.transport.applyLocalUpdate = async (update, _sequence, generation) => {
      mock.shipped.push(update);
      mock.shippedGenerations.push(generation);
      await heldDelivery;
    };
    const preserved: string[] = [];
    const batches = manualBatchScheduler();
    const binding = await bindEngineYDoc(mock.transport, batches.scheduler, {
      onDocumentReplacing(retired) {
        preserved.push(bodyText(retired));
      },
    });
    typeIntoBody(binding.doc!, "Unacknowledged edit.");
    await batches.runNext();
    expect(mock.shipped).toHaveLength(1);

    const winner = new Y.Doc();
    typeIntoBody(winner, "Winning root.");
    const replacing = mock.replaceLineage({
      update: Y.encodeStateAsUpdate(winner),
      recoveredPaths: [],
      artifactAssets: [],
      lineageGeneration: 2,
    });
    await Promise.resolve();
    expect(mock.acknowledgedGenerations).toEqual([]);

    rejectDelivery(new Error("old delivery failed"));
    for (let turn = 0; turn < 10 && preserved.length === 0; turn += 1) {
      await Promise.resolve();
    }
    expect(preserved).toHaveLength(1);
    expect(preserved[0]).toContain("Unacknowledged edit.");
    for (let turn = 0; turn < 10 && mock.acknowledgedGenerations.length === 0; turn += 1) {
      await Promise.resolve();
    }
    expect(mock.acknowledgedGenerations).toEqual([2]);

    mock.releaseReplacement();
    await replacing;
    expect(bodyText(binding.doc!)).toContain("Winning root.");
    await binding.destroy();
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

  it("changes the head in the same task as the state it came with, and forgets it for a source without one", async () => {
    const mock = mockTransport();
    const binding = await bindEngineYDoc(mock.transport);
    const seen: Array<{
      text: string;
      head: string | null | undefined;
      saved: string | null | undefined;
    }> = [];
    binding.onHeadChanged(() =>
      seen.push({
        text: bodyText(binding.doc!),
        head: binding.headSha256,
        saved: binding.lastSave?.sha256,
      }),
    );
    const remote = new Y.Doc();
    Y.applyUpdate(remote, Y.encodeStateAsUpdate(mock.mainDoc));
    const push = (change: () => void, lineageGeneration?: number, head?: EngineYDocHead) => {
      const before = Y.encodeStateVector(remote);
      change();
      mock.pushRemote(Y.encodeStateAsUpdate(remote, before), lineageGeneration, head);
    };

    push(() => typeIntoBody(remote, "Remote."), 1, { sha256: "a".repeat(64) });
    expect(seen).toEqual([{ text: bodyText(remote), head: "a".repeat(64), saved: undefined }]);
    mock.pushRemote(new Uint8Array([0, 0]), 1, { sha256: "b".repeat(64), committed: true });
    expect(seen.at(-1)).toEqual({
      text: bodyText(remote),
      head: "b".repeat(64),
      saved: "b".repeat(64),
    });

    push(() => typeIntoBody(remote, "More."));
    expect(seen).toHaveLength(2);
    expect(binding.headSha256).toBe("b".repeat(64));

    push(() => remote.getMap("meta").set("dohcMarkdownSourceSha256", "c".repeat(64)));
    expect(seen).toHaveLength(3);
    expect(binding.headSha256).toBeUndefined();
    expect(binding.lastSave).toEqual({ sha256: "b".repeat(64), pairedInstalls: 1 });

    push(() => typeIntoBody(remote, "Stale."), 2, { sha256: "d".repeat(64) });
    expect(seen).toHaveLength(3);
    expect(binding.headSha256).toBeUndefined();
    expect(bodyText(binding.doc!)).not.toContain("Stale.");
    remote.destroy();
    await binding.destroy();
  });

  it("forgets the head for state main installs with its head unknown, even when it changes nothing", async () => {
    const mock = mockTransport();
    const binding = await bindEngineYDoc(mock.transport);
    const changes = vi.fn();
    binding.onHeadChanged(changes);
    mock.pushRemote(new Uint8Array([0, 0]), 1, { sha256: "a".repeat(64) });
    mock.pushRemote(new Uint8Array([0, 0]), 1, {});
    expect(binding.headSha256).toBeUndefined();
    expect(changes).toHaveBeenCalledTimes(2);
    expect(binding.pairedInstalls).toBe(1);
    await binding.destroy();
  });

  it("keeps a null head through an update that changes the source, and does not count it", async () => {
    const mock = mockTransport();
    const binding = await bindEngineYDoc(mock.transport);
    const remote = new Y.Doc();
    remote.getMap("meta").set("dohcMarkdownSourceSha256", "c".repeat(64));
    mock.pushRemote(Y.encodeStateAsUpdate(remote), 1, { sha256: null });
    expect(binding.headSha256).toBeNull();
    expect(
      binding.pairedInstalls,
      "count a null head -> a teammate's edit to a shared note drops Edit anyway",
    ).toBe(0);
    remote.destroy();
    await binding.destroy();
  });

  it("wakes no one for a head that changes nothing, as each update of a shared note carries", async () => {
    const mock = mockTransport();
    const binding = await bindEngineYDoc(mock.transport);
    const changes = vi.fn();
    binding.onHeadChanged(changes);
    mock.pushRemote(new Uint8Array([0, 0]), 1, { sha256: null });
    expect(changes).toHaveBeenCalledOnce();
    const remote = new Y.Doc();
    Y.applyUpdate(remote, Y.encodeStateAsUpdate(mock.mainDoc));
    for (const change of [
      () => typeIntoBody(remote, "Typed."),
      () => remote.getMap("meta").set("dohcMarkdownSourceSha256", "c".repeat(64)),
    ]) {
      const before = Y.encodeStateVector(remote);
      change();
      mock.pushRemote(Y.encodeStateAsUpdate(remote, before), 1, { sha256: null });
    }
    expect(bodyText(binding.doc!)).toContain("Typed.");
    expect(
      changes,
      "wake on every head -> each keystroke on a shared note re-renders the inspector",
    ).toHaveBeenCalledOnce();
    expect([binding.headSha256, binding.lastSave, binding.pairedInstalls]).toEqual([null, null, 0]);
    mock.pushRemote(new Uint8Array([0, 0]), 1, { sha256: "a".repeat(64) });
    expect(changes).toHaveBeenCalledTimes(2);
    remote.destroy();
    await binding.destroy();
  });

  it("installs a replacement with its head, then the head of state buffered behind it", async () => {
    const mock = mockTransport(["Losing root."]);
    const binding = await bindEngineYDoc(mock.transport);
    mock.pushRemote(new Uint8Array([0, 0]), 1, { sha256: "a".repeat(64) });
    const headsAtReplacement: Array<string | null | undefined> = [];
    binding.onDocumentReplaced(() => headsAtReplacement.push(binding.headSha256));

    const winner = new Y.Doc();
    typeIntoBody(winner, "Winning root.");
    winner.getMap("meta").set("dohcMarkdownSourceSha256", "b".repeat(64));
    const replacing = mock.replaceLineage({
      update: Y.encodeStateAsUpdate(winner),
      recoveredPaths: [],
      artifactAssets: [],
      head: { sha256: "b".repeat(64) },
      lineageGeneration: 2,
    });
    const beforeRemote = Y.encodeStateVector(winner);
    typeIntoBody(winner, "Read with the next head.");
    mock.bufferDuringReplacement(Y.encodeStateAsUpdate(winner, beforeRemote), {
      sha256: "c".repeat(64),
    });
    mock.releaseReplacement();
    await replacing;

    expect(bodyText(binding.doc!)).toContain("Read with the next head.");
    expect(headsAtReplacement).toEqual(["c".repeat(64)]);
    expect(binding.headSha256).toBe("c".repeat(64));
    winner.destroy();
    await binding.destroy();
  });

  it.each([
    ["records another source", "b".repeat(64)],
    ["records the same source", undefined],
  ])(
    "does not keep the old head for a replacement that %s and came without one",
    async (_, source) => {
      const mock = mockTransport(["Losing root."]);
      const binding = await bindEngineYDoc(mock.transport);
      mock.pushRemote(new Uint8Array([0, 0]), 1, { sha256: "a".repeat(64) });
      const winner = new Y.Doc();
      typeIntoBody(winner, "Winning root.");
      if (source) winner.getMap("meta").set("dohcMarkdownSourceSha256", source);
      const replacing = mock.replaceLineage({
        update: Y.encodeStateAsUpdate(winner),
        recoveredPaths: [],
        artifactAssets: [],
        lineageGeneration: 2,
      });
      mock.releaseReplacement();
      await replacing;
      expect(bodyText(binding.doc!)).toContain("Winning root.");
      expect(binding.headSha256).toBeUndefined();
      winner.destroy();
      await binding.destroy();
    },
  );

  it("counts each state main installs with a head of its own and each replacement, but not this session's saves, and keeps the newest save's receipt", async () => {
    const mock = mockTransport(["Losing root."]);
    const binding = await bindEngineYDoc(mock.transport);
    const changes = vi.fn();
    binding.onHeadChanged(changes);
    mock.pushRemote(new Uint8Array([0, 0]), 1, { sha256: "a".repeat(64) });
    mock.pushRemote(new Uint8Array([0, 0]), 1, { sha256: "a".repeat(64) });
    expect(binding.pairedInstalls).toBe(2);
    expect(changes).toHaveBeenCalledTimes(2);
    mock.pushRemote(new Uint8Array([0, 0]), 1, { sha256: "b".repeat(64), committed: true });
    mock.pushRemote(new Uint8Array([0, 0]));
    mock.pushRemote(new Uint8Array([0, 0]), 1, { sha256: "b".repeat(64) });
    expect(binding.pairedInstalls).toBe(2);
    expect(binding.lastSave).toEqual({ sha256: "b".repeat(64), pairedInstalls: 2 });

    const winner = new Y.Doc();
    typeIntoBody(winner, "Winning root.");
    const replacing = mock.replaceLineage({
      update: Y.encodeStateAsUpdate(winner),
      recoveredPaths: [],
      artifactAssets: [],
      lineageGeneration: 2,
    });
    mock.releaseReplacement();
    await replacing;
    expect(binding.pairedInstalls).toBe(3);
    expect(binding.lastSave).toEqual({ sha256: "b".repeat(64), pairedInstalls: 2 });
    winner.destroy();
    await binding.destroy();
  });

  it("reports a failed lineage acknowledgement and keeps the losing doc frozen", async () => {
    const mock = mockTransport(["Losing root."]);
    const failure = new Error("acknowledgement refused");
    const onLineageReplacementFailure = vi.fn();
    const binding = await bindEngineYDoc(
      {
        ...mock.transport,
        async acknowledgeLineageReplacement() {
          throw failure;
        },
      },
      undefined,
      { onLineageReplacementFailure },
    );
    const losingDoc = binding.doc!;
    const winner = new Y.Doc();
    typeIntoBody(winner, "Winning root.");

    await expect(
      mock.replaceLineage({
        update: Y.encodeStateAsUpdate(winner),
        recoveredPaths: [],
        artifactAssets: [],
        lineageGeneration: 2,
      }),
    ).rejects.toThrow("acknowledgement refused");

    expect(onLineageReplacementFailure).toHaveBeenCalledExactlyOnceWith(
      failure,
      losingDoc,
      expect.any(Function),
    );
    expect(binding.doc).toBe(losingDoc);
    const shippedBefore = mock.shipped.length;
    typeIntoBody(losingDoc, "Late losing edit.");
    expect(mock.shipped).toHaveLength(shippedBefore);
    await binding.destroy();
  });

  it("tries a failed replacement again with the same generation and winner, then installs it once", async () => {
    const mock = mockTransport(["Losing root."]);
    mock.releaseReplacement();
    const preserved: string[] = [];
    let preservationFails = true;
    const retries: Array<() => Promise<void>> = [];
    const binding = await bindEngineYDoc(mock.transport, undefined, {
      onDocumentReplacing: (retired) => {
        preserved.push(bodyText(retired));
        if (preservationFails) throw new Error("storage refused");
      },
      onLineageReplacementFailure: (_error, _retired, retry) => retries.push(retry),
    });
    const losingDoc = binding.doc!;
    typeIntoBody(losingDoc, "Typed before the refusal.");
    await binding.flushPendingLocalUpdates();
    const shippedBefore = mock.shipped.length;
    const winner = new Y.Doc();
    typeIntoBody(winner, "Winning root.");
    const replacement = {
      update: Y.encodeStateAsUpdate(winner),
      recoveredPaths: [],
      artifactAssets: [],
      lineageGeneration: 2,
    };

    await expect(mock.replaceLineage(replacement)).rejects.toThrow("storage refused");
    expect(mock.acknowledgedGenerations).toEqual([]);
    expect(binding.doc).toBe(losingDoc);
    typeIntoBody(losingDoc, "Typed while frozen.");
    expect(mock.shipped).toHaveLength(shippedBefore);
    expect(retries).toHaveLength(1);

    preservationFails = false;
    await retries[0]!();
    expect(preserved).toHaveLength(2);
    expect(preserved[1]).toContain("Typed before the refusal.");
    expect(preserved[1]).toContain("Typed while frozen.");
    expect(mock.acknowledgedGenerations).toEqual([2]);
    expect(bodyText(binding.doc!)).toContain("Winning root.");
    expect(bodyText(binding.doc!)).not.toContain("Typed before the refusal.");
    expect(mock.shipped).toHaveLength(shippedBefore);

    await retries[0]!();
    expect(preserved).toHaveLength(2);
    expect(mock.acknowledgedGenerations).toEqual([2]);

    typeIntoBody(binding.doc!, "Typed on the winner.");
    await binding.flushPendingLocalUpdates();
    expect(mock.shippedGenerations.at(-1)).toBe(2);
    expect(mock.shipped).toHaveLength(shippedBefore + 1);
    await binding.destroy();
  });

  it("does not install an older failed replacement over a newer one", async () => {
    const mock = mockTransport(["Losing root."]);
    mock.releaseReplacement();
    let preservationFails = true;
    const retries = new Map<number, () => Promise<void>>();
    const generations: number[] = [];
    const binding = await bindEngineYDoc(mock.transport, undefined, {
      onDocumentReplacing: () => {
        if (preservationFails) throw new Error("storage refused");
      },
      onLineageReplacementFailure: (_error, _retired, retry) => {
        retries.set(generations.at(-1)!, retry);
      },
    });
    const replace = (text: string, lineageGeneration: number) => {
      const winner = new Y.Doc();
      typeIntoBody(winner, text);
      generations.push(lineageGeneration);
      return mock.replaceLineage({
        update: Y.encodeStateAsUpdate(winner),
        recoveredPaths: [],
        artifactAssets: [],
        lineageGeneration,
      });
    };

    await expect(replace("Older winner.", 2)).rejects.toThrow("storage refused");
    await expect(replace("Newer winner.", 3)).rejects.toThrow("storage refused");
    preservationFails = false;

    await retries.get(2)!();
    expect(mock.acknowledgedGenerations).toEqual([]);
    expect(bodyText(binding.doc!)).toContain("Losing root.");

    await retries.get(3)!();
    expect(mock.acknowledgedGenerations).toEqual([3]);
    expect(bodyText(binding.doc!)).toContain("Newer winner.");

    await retries.get(2)!();
    expect(mock.acknowledgedGenerations).toEqual([3]);
    expect(bodyText(binding.doc!)).not.toContain("Older winner.");
    await binding.destroy();
  });

  it("installs a newer replacement queued behind an older one that fails", async () => {
    const mock = mockTransport(["Losing root."]);
    mock.releaseReplacement();
    let failOlder!: (error: Error) => void;
    const olderPreservation = new Promise<void>((_resolve, reject) => {
      failOlder = reject;
    });
    let preservations = 0;
    const binding = await bindEngineYDoc(mock.transport, undefined, {
      onDocumentReplacing: () => (preservations++ === 0 ? olderPreservation : undefined),
      onLineageReplacementFailure: vi.fn(),
    });
    const replace = (text: string, lineageGeneration: number) => {
      const winner = new Y.Doc();
      typeIntoBody(winner, text);
      return mock.replaceLineage({
        update: Y.encodeStateAsUpdate(winner),
        recoveredPaths: [],
        artifactAssets: [],
        lineageGeneration,
      });
    };

    const older = replace("Older winner.", 2);
    const newer = replace("Newer winner.", 3);
    failOlder(new Error("storage refused"));
    await expect(older).rejects.toThrow("storage refused");
    await newer;
    expect(mock.acknowledgedGenerations).toEqual([3]);
    expect(bodyText(binding.doc!)).toContain("Newer winner.");
    await binding.destroy();
  });

  it("does not acknowledge when the check right before it refuses", async () => {
    const mock = mockTransport(["Losing root."]);
    mock.releaseReplacement();
    let stored = false;
    const retries: Array<() => Promise<void>> = [];
    const binding = await bindEngineYDoc(mock.transport, undefined, {
      beforeReplacementAcknowledged: () => {
        if (!stored) throw new Error("storage refused");
      },
      onLineageReplacementFailure: (_error, _retired, retry) => retries.push(retry),
    });
    const losingDoc = binding.doc!;
    const winner = new Y.Doc();
    typeIntoBody(winner, "Winning root.");

    await expect(
      mock.replaceLineage({
        update: Y.encodeStateAsUpdate(winner),
        recoveredPaths: [],
        artifactAssets: [],
        lineageGeneration: 2,
      }),
    ).rejects.toThrow("storage refused");
    expect(mock.acknowledgedGenerations).toEqual([]);
    expect(binding.doc).toBe(losingDoc);

    stored = true;
    await retries[0]!();
    expect(mock.acknowledgedGenerations).toEqual([2]);
    expect(bodyText(binding.doc!)).toContain("Winning root.");
    await binding.destroy();
  });

  it("does not acknowledge until an async check right before it settles", async () => {
    const mock = mockTransport(["Losing root."]);
    mock.releaseReplacement();
    const binding = await bindEngineYDoc(mock.transport, undefined, {
      beforeReplacementAcknowledged: async () => {
        await Promise.resolve();
        throw new Error("storage refused");
      },
      onLineageReplacementFailure: vi.fn(),
    });
    const losingDoc = binding.doc!;
    const winner = new Y.Doc();
    typeIntoBody(winner, "Winning root.");

    await expect(
      mock.replaceLineage({
        update: Y.encodeStateAsUpdate(winner),
        recoveredPaths: [],
        artifactAssets: [],
        lineageGeneration: 2,
      }),
    ).rejects.toThrow("storage refused");
    expect(mock.acknowledgedGenerations).toEqual([]);
    expect(binding.doc).toBe(losingDoc);
    await binding.destroy();
  });

  it("serializes consecutive lineage replacements", async () => {
    const mock = mockTransport(["Losing root."]);
    const binding = await bindEngineYDoc(mock.transport);
    const firstWinner = new Y.Doc();
    typeIntoBody(firstWinner, "First winner.");
    const finalWinner = new Y.Doc();
    typeIntoBody(finalWinner, "Final winner.");

    const first = mock.replaceLineage({
      update: Y.encodeStateAsUpdate(firstWinner),
      recoveredPaths: [],
      artifactAssets: [],
      lineageGeneration: 2,
    });
    const second = mock.replaceLineage({
      update: Y.encodeStateAsUpdate(finalWinner),
      recoveredPaths: [],
      artifactAssets: [],
      lineageGeneration: 3,
    });
    expect(mock.acknowledgedGenerations).toEqual([2]);

    mock.releaseReplacement();
    await Promise.all([first, second]);

    expect(mock.acknowledgedGenerations).toEqual([2, 3]);
    expect(bodyText(binding.doc!)).toContain("Final winner.");
    expect(bodyText(binding.doc!)).not.toContain("First winner.");
    await binding.destroy();
  });
});

it("holds only unresolved checkpoint debt after healthy typing is delivered", async () => {
  const fixture = mockTransport();
  let unresolved = false;
  const checkpoint = vi.fn(async () => {});
  const binding = await bindEngineYDoc(fixture.transport, undefined, {
    hasUnresolvedCheckpoint: () => unresolved,
    checkpointForExit: checkpoint,
  });
  try {
    const text = firstLine(binding.doc!);
    text.insert(0, "typed ");
    await binding.flushPendingLocalUpdates();
    expect(hasPendingYDocDeliveries()).toBe(false);
    expect(await settleYDocDeliveries()).toBe(true);
    expect(checkpoint).not.toHaveBeenCalled();
    unresolved = true;
    expect(hasPendingYDocDeliveries()).toBe(true);
    expect(await settleYDocDeliveries()).toBe(true);
    expect(checkpoint).toHaveBeenCalledOnce();
    expect(hasPendingYDocDeliveries()).toBe(false);
  } finally {
    await binding.destroy();
    fixture.mainDoc.destroy();
  }
});
