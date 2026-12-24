import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { parseHostEpoch, parseRelayAcceptedLiveUpdate } from "@dohc/live-session-contract";
import type { Envelope, Request } from "../protocol";

import {
  EngineClient,
  EngineClientError,
  EngineFrameError,
  EngineRequestDeadlineError,
  EngineRequestError,
  FrameDecoder,
  FrameType,
  encodeFrame,
  type EngineClientConnectOptions,
  type EngineClientConnection,
} from "./engineClient";

const LIMITS = {
  maxFrameBytes: 1024 * 1024,
  maxBlobChunkBytes: 64 * 1024,
  maxStringBytes: 64 * 1024,
  maxCollectionLen: 1024,
  maxBatchLen: 64,
  maxJsonDepth: 32,
};

describe("private owner delivery transport", () => {
  const request = { id: 970, workspace: "workspace", deadlineMs: 30_000 };
  const target = {
    binding: {
      workspaceId: "workspace",
      mainVersionId: "main",
      objectId: "object",
      lineageClaimId: "cd".repeat(32),
      currentPath: "a.md",
      selectorPaths: ["a.md"],
      restoreFenceGeneration: 0,
    },
    relayDatabaseNamespace: "relay",
  };
  const stopTarget = {
    ...target,
    document: { mainVersionId: "main", objectId: "object", currentPath: "a.md" },
    retirementOwed: true,
  };
  it("sends Stop request, release, list and cancellation with exact coordinates", async () => {
    const peer = new FakePeerConnection(),
      transport = client(peer);
    peer.acknowledge();
    await transport.ready();
    // The first cancellation clears a finished Stop, which no list shows; the second finds none.
    const finished = { ...stopTarget, state: "released", retirementOwed: false };
    let cleared = 0,
      action: string | undefined;
    peer.onEnvelope = (e) => {
      if (e.type !== "request") return;
      action = e.method.split(".").at(-1);
      expect(e.method).toBe(`ydoc.ownerStop.${action}`);
      expect(e.params).toEqual(
        action === "release"
          ? { binding: target.binding, personId: "person", acceptedCursor: 0 }
          : action === "list"
            ? {}
            : action === "clear"
              ? { document: stopTarget.document }
              : { path: "a.md" },
      );
      peer.send({
        type: "response",
        id: e.id,
        result: {
          stops:
            action === "clear"
              ? cleared++ === 0
                ? [finished]
                : cleared === 2
                  ? []
                  : [finished, finished]
              : [
                  {
                    ...stopTarget,
                    ...(action === "release"
                      ? { state: "released", materialized: true }
                      : { state: "requested" }),
                  },
                ],
        },
      });
    };
    try {
      expect((await transport.ownerYDocStopRequest(request, "a.md")).state).toBe("requested");
      await transport.ownerYDocStopRequest(request, "a.md", undefined, { retired: true });
      expect(action).toBe("requestRetired");
      expect(
        await transport.ownerYDocRelease(request, target.binding, "person", { acceptedCursor: 0 }),
      ).toMatchObject({ state: "released", materialized: true });
      expect(await transport.ownerYDocStopList(request)).toEqual([
        { ...stopTarget, state: "requested" },
      ]);
      expect(await transport.ownerYDocStopClear(request, stopTarget.document)).toEqual(finished);
      expect(await transport.ownerYDocStopClear(request, stopTarget.document)).toBeUndefined();
      await expect(transport.ownerYDocStopClear(request, stopTarget.document)).rejects.toThrow(
        "Invalid Stop cancellation response.",
      );
    } finally {
      transport.close();
    }
  });

  it("carries a committed row, pauses the note and reads its copy", async () => {
    const peer = new FakePeerConnection(),
      transport = client(peer, {
        privateLiveApplication: { aggregateBytes: 128 * 1024 * 1024, maxUploads: 1 },
      });
    peer.acknowledge();
    await transport.ready();
    const paused = { appliedCursor: 0, rowCursor: 5, copyPath: "a (unsaved edits).md" };
    const stop = (copyWritten: boolean) => ({
      ...stopTarget,
      state: "released",
      retirementOwed: false,
      paused: { ...paused, copyWritten, leftOut: false },
    });
    const copy = Buffer.from("Committed by a collaborator\n"),
      copyDigest = createHash("sha256").update(copy).digest("hex");
    let rowWire = 0,
      rowDigest = "",
      copies = 0;
    peer.onEnvelope = (e) => {
      if (e.type !== "request") return;
      const params = e.params as Record<string, unknown>;
      if (e.method === "ydoc.ownerDelivery.putCommittedRow") {
        expect(Object.keys(params).sort()).toEqual([
          "binding",
          "byteLength",
          "cursor",
          "digest",
          "streamId",
        ]);
        expect(params).toMatchObject({ binding: target.binding, cursor: 5, byteLength: 2 });
        rowWire = e.id;
        rowDigest = params.digest as string;
      } else if (e.method === "ydoc.ownerStop.pause") {
        expect(params).toEqual({ binding: target.binding, ...paused, roomCopyBase64: "AAA=" });
        peer.send({
          type: "response",
          id: e.id,
          result: { stops: [{ ...stop(false), materialized: true }] },
        });
      } else if (e.method === "ydoc.ownerStop.copyWritten") {
        expect(params).toEqual({
          mainVersionId: "main",
          objectId: "object",
          copyPath: paused.copyPath,
        });
        peer.send({ type: "response", id: e.id, result: { stops: [stop(true)] } });
      } else {
        expect(e.method).toBe("ydoc.ownerDelivery.pausedCopy");
        expect(params).toEqual({ mainVersionId: "main", objectId: "object" });
        if (copies++ === 0) {
          peer.send({
            type: "blobStart",
            requestId: e.id,
            streamId: e.id,
            totalBytes: copy.length,
            sha256: copyDigest,
          });
          peer.sendRaw(blobChunkFrame(e.id, copy, true));
          peer.send({
            type: "response",
            id: e.id,
            result: {
              status: "copy",
              stop: stop(false),
              streamId: e.id,
              byteLength: copy.length,
              digest: copyDigest,
            },
          });
        } else
          peer.send({
            type: "response",
            id: e.id,
            result: { status: "empty", stop: copies === 2 ? stop(true) : null },
          });
      }
    };
    peer.onBlobChunk = (frame) => {
      if (frame.fin) {
        expect(rowDigest).toBe(
          createHash("sha256")
            .update(Buffer.from([0, 0]))
            .digest("hex"),
        );
        peer.send({ type: "response", id: rowWire, result: { outcome: "added" } });
      }
    };
    try {
      expect(
        await transport.ownerYDocPutCommittedRow(request, {
          binding: target.binding,
          cursor: 5,
          updateBytes: Uint8Array.of(0, 0),
        }),
      ).toBe("added");
      expect(
        await transport.ownerYDocPause(request, {
          binding: target.binding,
          ...paused,
          roomCopy: Uint8Array.of(0, 0),
        }),
      ).toMatchObject({ state: "released", materialized: true, paused: { copyWritten: false } });
      const document = { mainVersionId: "main", objectId: "object" };
      expect(await transport.ownerYDocPausedCopy(request, document)).toEqual({
        stop: stop(false),
        bytes: copy,
      });
      expect(
        (await transport.ownerYDocPausedCopyWritten(request, document, paused.copyPath)).paused,
      ).toEqual({ ...paused, copyWritten: true, leftOut: false });
      expect(await transport.ownerYDocPausedCopy(request, document)).toEqual({
        stop: stop(true),
        bytes: null,
      });
      expect(await transport.ownerYDocPausedCopy(request, document)).toBeNull();
    } finally {
      transport.close();
    }
  });

  it("sends a room save's rows-through and refuses one at or above its journal cursor", async () => {
    const peer = new FakePeerConnection(),
      transport = client(peer, {
        privateLiveApplication: { aggregateBytes: 128 * 1024 * 1024, maxUploads: 1 },
      });
    peer.acknowledge();
    await transport.ready();
    let wireId = 0,
      params: unknown;
    peer.onEnvelope = (e) => {
      if (e.type !== "request") return;
      wireId = e.id;
      params = e.params;
    };
    peer.onBlobChunk = (frame) => {
      if (frame.fin)
        peer.send({
          type: "response",
          id: wireId,
          result: { revision: 2, acceptedCursor: 19, nativeHeadSequence: 2 },
        });
    };
    const frame = {
      ...target,
      expectedRevision: 1,
      expectedNativeHeadSequence: 2,
      previousAcceptedCursor: 0,
      journalCursor: 19,
      updateBytes: Uint8Array.of(0, 0),
    };
    try {
      await transport.ownerYDocApplyAcceptedFrame(
        { ...request, id: 972 },
        { ...frame, rowsThrough: 17 },
      );
      expect(params).toMatchObject({ journalCursor: 19, rowsThrough: 17 });
      for (const rowsThrough of [0, 19])
        await expect(
          transport.ownerYDocApplyAcceptedFrame({ ...request, id: 973 }, { ...frame, rowsThrough }),
        ).rejects.toThrow("Invalid owner accepted input.");
      await expect(
        transport.ownerYDocApplyInitialSync(
          { ...request, id: 974 },
          { ...frame, rowsThrough: 17, hostVector: Uint8Array.of(0) },
        ),
      ).rejects.toThrow("Invalid owner accepted input.");
    } finally {
      transport.close();
    }
  });
});

describe("private applied sync transport", () => {
  const request = { id: 970, workspace: "workspace", registrationId: 7, deadlineMs: 30_000 };
  const position = { eventCount: 0, journalCursor: 0, evidenceDigest: "ab".repeat(32) };
  it("finishes reserved sync input after cancellation mid-upload without closing another reader", async () => {
    const peer = new FakePeerConnection(),
      transport = client(peer, {
        privateLiveApplication: { aggregateBytes: 128 * 1024 * 1024, maxUploads: 1 },
      });
    peer.acknowledge();
    await transport.ready();
    const closed = vi.spyOn(peer, "close"),
      reached = Promise.withResolvers<void>();
    const vector = Buffer.alloc(2 * LIMITS.maxBlobChunkBytes + 1, 7),
      expectedVector = vector.slice();
    const chunks: Buffer[] = [];
    let wireId = 0,
      held = false;
    const hold = () => {
      if (!held) {
        held = true;
        peer.backpressured = true;
        reached.resolve();
      }
    };
    peer.onEnvelope = (envelope) => {
      if (envelope.type !== "request") return;
      if (envelope.method === "liveApplication.syncOpen") wireId = envelope.id;
      else if (envelope.method === "liveApplication.appliedRead")
        peer.send({
          type: "response",
          id: envelope.id,
          result: { status: "empty", after: position },
        });
      else if (envelope.method === "liveApplication.ack")
        peer.send({ type: "response", id: envelope.id, result: { status: "missing" } });
    };
    peer.onBlobChunk = (frame) => {
      chunks.push(Buffer.from(frame.payload));
      if (!frame.fin) hold();
    };
    const signal = new AbortController();
    try {
      const sync = transport.openLiveAppliedSync(
        request,
        vector,
        { maxInputBytes: vector.length, maxOutputBytes: 32 },
        signal.signal,
      );
      const cancelled = sync.catch((error) => error);
      await reached.promise;
      signal.abort(new Error("browser closed"));
      expect(closed).not.toHaveBeenCalled();
      await expect(
        transport.readNextLiveApplied({ ...request, id: 971 }, position, 32),
      ).rejects.toThrow("capacity is full");
      peer.drain();
      expect(await cancelled).toBeInstanceOf(EngineClientError);
      expect(Buffer.concat(chunks)).toEqual(expectedVector);
      expect(await transport.readNextLiveApplied({ ...request, id: 972 }, position, 32)).toBeNull();
      expect(
        await transport.readLiveApplicationAck(
          { ...request, id: 973 },
          { deliveryId: "delivery", updateDigest: "ab".repeat(32) },
        ),
      ).toBeNull();
      expect(peer.received).toContainEqual({ type: "cancel", id: wireId });
      expect(closed).not.toHaveBeenCalled();
    } finally {
      peer.drain();
      transport.close();
    }
  });
});

function helloAck(): Extract<Envelope, { type: "helloAck" }> {
  return {
    type: "helloAck",
    protocolVersion: 2,
    sessionGeneration: 7,
    capabilities: ["core", "blobs"],
    limits: LIMITS,
  };
}

function envelopeFrame(envelope: Envelope, maxFrameBytes = LIMITS.maxFrameBytes): Buffer {
  return encodeFrame(1, 0, Buffer.from(JSON.stringify(envelope), "utf8"), maxFrameBytes);
}

function blobChunkFrame(
  streamId: number,
  bytes: Buffer,
  fin: boolean,
  maxBlobChunkBytes = LIMITS.maxBlobChunkBytes,
): Buffer {
  return encodeFrame(FrameType.BlobChunk, fin ? 1 : 0, { streamId, bytes }, maxBlobChunkBytes);
}

class FakePeerConnection implements EngineClientConnection {
  readonly received: Envelope[] = [];
  onEnvelope: ((envelope: Envelope) => void) | null = null;
  onBlobChunk:
    | ((frame: Extract<ReturnType<FrameDecoder["push"]>[number], { kind: "blobChunk" }>) => void)
    | null = null;
  private readonly decoder = new FrameDecoder(LIMITS.maxFrameBytes);
  private readonly dataHandlers = new Set<(chunk: Buffer | Uint8Array) => void>();
  private readonly closeHandlers = new Set<() => void>();
  private readonly errorHandlers = new Set<(error: unknown) => void>();
  private readonly drainHandlers = new Set<() => void>();
  backpressured = false;
  private closed = false;

  write(buffer: Buffer): boolean {
    if (this.closed) throw new Error("fake peer is closed");
    for (const frame of this.decoder.push(buffer)) {
      if (frame.kind === "blobChunk") {
        this.onBlobChunk?.(frame);
        continue;
      }
      const envelope = JSON.parse(frame.payload.toString("utf8")) as Envelope;
      this.received.push(envelope);
      this.onEnvelope?.(envelope);
    }
    return !this.backpressured;
  }

  send(envelope: Envelope): void {
    this.sendRaw(envelopeFrame(envelope));
  }

  sendRaw(chunk: Buffer): void {
    for (const handler of [...this.dataHandlers]) handler(chunk);
  }

  acknowledge(): void {
    this.send(helloAck());
  }

  closeFromPeer(): void {
    if (this.closed) return;
    this.closed = true;
    for (const handler of [...this.closeHandlers]) handler();
  }

  onData(handler: (chunk: Buffer | Uint8Array) => void): void {
    this.dataHandlers.add(handler);
  }

  onClose(handler: () => void): void {
    this.closeHandlers.add(handler);
  }

  onError(handler: (error: unknown) => void): void {
    this.errorHandlers.add(handler);
  }

  onDrain(handler: () => void): void {
    this.drainHandlers.add(handler);
  }

  drain(): void {
    this.backpressured = false;
    for (const handler of [...this.drainHandlers]) handler();
  }

  offData(handler: (chunk: Buffer | Uint8Array) => void): void {
    this.dataHandlers.delete(handler);
  }

  offClose(handler: () => void): void {
    this.closeHandlers.delete(handler);
  }

  offError(handler: (error: unknown) => void): void {
    this.errorHandlers.delete(handler);
  }

  offDrain(handler: () => void): void {
    this.drainHandlers.delete(handler);
  }

  close(): void {
    this.closed = true;
  }
}

function client(
  peer: FakePeerConnection,
  options: Partial<EngineClientConnectOptions> = {},
): EngineClient {
  return new EngineClient(peer, {
    authToken: "parent-secret",
    protocolVersion: 2,
    capabilities: ["core", "ydoc", "blobs"],
    connectTimeoutMs: 5_000,
    maxFrameBytes: LIMITS.maxFrameBytes,
    ...options,
  });
}

function request(id: number, method: string): Request {
  return { id, method, params: { method } };
}

function nextImmediate(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe("outbound backpressure", () => {
  it("holds later frames until drain and releases the writer on close", async () => {
    const peer = new FakePeerConnection();
    const transport = client(peer);
    peer.acknowledge();
    await transport.ready();
    const firstWritten = Promise.withResolvers<void>();
    const secondWritten = Promise.withResolvers<void>();
    peer.onEnvelope = (envelope) => {
      if (envelope.type !== "request") return;
      if (envelope.method === "first") {
        peer.backpressured = true;
        firstWritten.resolve();
      } else {
        secondWritten.resolve();
      }
    };
    const first = transport.sendRequest(request(1, "first")).catch((error: unknown) => error);
    await firstWritten.promise;
    const secondRequest = request(2, "second");
    const second = transport.sendRequest(secondRequest).catch((error: unknown) => error);
    await nextImmediate();
    secondRequest.params = { method: "caller-mutated" };
    await nextImmediate();
    expect(peer.received.filter((envelope) => envelope.type === "request")).toHaveLength(1);
    peer.drain();
    await secondWritten.promise;
    expect(
      peer.received.find((envelope) => envelope.type === "request" && envelope.method === "second"),
    ).toMatchObject({ params: { method: "second" } });
    peer.closeFromPeer();
    expect(await first).toBeInstanceOf(EngineClientError);
    expect(await second).toBeInstanceOf(EngineClientError);
  });
});

describe("private application upload lifetime", () => {
  it("preserves the connection when a terminal refusal arrives before final input drains", async () => {
    const peer = new FakePeerConnection();
    const transport = client(peer, {
      privateLiveApplication: { aggregateBytes: 128 * 1024 * 1024, maxUploads: 1 },
    });
    peer.acknowledge();
    await transport.ready();
    const bytes = new Uint8Array([0, 0]);
    const accepted = parseRelayAcceptedLiveUpdate({
      receipt: {
        deliveryId: "delivery",
        updateDigest: createHash("sha256").update(bytes).digest("hex"),
        journalCursor: 1,
        acceptingHostEpoch: 1,
      },
      binding: {
        workspaceId: "workspace",
        mainVersionId: "main",
        objectId: "one",
        lineageClaimId: "a".repeat(64),
        currentPath: "one.md",
        selectorPaths: ["one.md"],
        restoreFenceGeneration: 0,
      },
      authority: {
        principalKind: "owner",
        principalId: "owner",
        grantId: null,
        grantGeneration: null,
      },
      receivedAtMs: 0,
    });
    const reached = Promise.withResolvers<void>();
    let chunks = 0;
    peer.onBlobChunk = () => {
      if (++chunks !== 2) return;
      peer.backpressured = true;
      peer.send({
        type: "error",
        id: 1,
        error: { code: "OVERLOADED", message: "live-application-capacity", retry: "afterBackoff" },
      });
      reached.resolve();
    };
    try {
      const pending = transport
        .sendLiveApplication(
          { id: 1, workspace: "ws-0000000000000001", registrationId: 1, deadlineMs: 30_000 },
          { metadata: { accepted, firstSeen: [] }, updateBytes: bytes },
        )
        .catch((error) => error);
      await reached.promise;
      peer.drain();
      expect(await pending).toBeInstanceOf(EngineRequestError);
      peer.onEnvelope = (envelope) => {
        if (envelope.type === "request")
          peer.send({ type: "response", id: envelope.id, result: {} });
      };
      await expect(transport.sendRequest(request(99, "after.refusal"))).resolves.toMatchObject({
        result: {},
      });
    } finally {
      transport.close();
    }
  });
});

describe("private application v2 metadata transport", () => {
  function event() {
    const updateBytes = Buffer.alloc(16, 7);
    const human = { kind: "human" as const, humanId: "owner", humanName: "Sam 🐈" };
    const firstSeen = [
      { clientId: 7, startClock: 0, endClock: 3 },
      { clientId: 7, startClock: 5, endClock: 7 },
    ];
    const firstSeenDeletes = [{ clientId: 7, startClock: 1, endClock: 2 }];
    return {
      updateBytes,
      metadata: {
        accepted: {
          receipt: {
            deliveryId: "v2-delivery",
            updateDigest: createHash("sha256").update(updateBytes).digest("hex"),
            journalCursor: 1,
            acceptingHostEpoch: parseHostEpoch(1),
          },
          binding: {
            workspaceId: "workspace",
            mainVersionId: "main",
            objectId: "one",
            lineageClaimId: "a".repeat(64),
            currentPath: "one.md",
            selectorPaths: ["one.md"],
            restoreFenceGeneration: 0,
          },
          authority: {
            principalKind: "owner" as const,
            principalId: "owner",
            grantId: null,
            grantGeneration: null,
          },
          receivedAtMs: 0,
        },
        firstSeen,
        canonicalVersion: 2 as const,
        authorSnapshot: [human],
        firstSeenDeletes,
        checkpointCoverage: [
          {
            author: { ...human },
            structRanges: firstSeen.map((range) => ({ ...range })),
            deletionRanges: firstSeenDeletes.map((range) => ({ ...range })),
          },
        ],
      },
    };
  }
  async function recorder() {
    const peer = new FakePeerConnection();
    const transport = client(peer, {
      privateLiveApplication: { aggregateBytes: 128 * 1024 * 1024, maxUploads: 1 },
    });
    peer.acknowledge();
    await transport.ready();
    const entered = Promise.withResolvers<void>();
    const headers: Request[] = [];
    const starts = new Map<number, Extract<Envelope, { type: "blobStart" }>>();
    const chunks = new Map<number, Buffer[]>();
    peer.onEnvelope = (envelope) => {
      if (envelope.type === "request") {
        headers.push(envelope);
        peer.backpressured = true;
        entered.resolve();
      } else if (envelope.type === "blobStart") {
        starts.set(envelope.streamId, envelope);
        chunks.set(envelope.streamId, []);
      }
    };
    peer.onBlobChunk = (frame) => {
      expect(frame.payload.length).toBeLessThanOrEqual(LIMITS.maxBlobChunkBytes);
      chunks.get(frame.streamId)!.push(Buffer.from(frame.payload));
      if (frame.fin && frame.streamId === 2)
        peer.send({
          type: "response",
          id: starts.get(2)!.requestId,
          result: { status: "applied" },
        });
    };
    return { peer, transport, entered, headers, starts, chunks };
  }
  const uploadRequest = {
    id: 74,
    workspace: "ws-0000000000000001",
    registrationId: 1,
    deadlineMs: 30_000,
  };

  it("captures update bytes, authors, deletions, and checkpoint coverage before backpressure", async () => {
    const input = event(),
      f = await recorder();
    const expected = JSON.parse(JSON.stringify(input.metadata)) as typeof input.metadata;
    const expectedUpdate = Buffer.from(input.updateBytes);
    const { accepted: _accepted, firstSeen: _firstSeen, ...extensions } = expected;
    const expectedTail = Buffer.from(JSON.stringify(extensions));
    const pending = f.transport.sendLiveApplication(uploadRequest, input);
    try {
      await f.entered.promise;
      input.updateBytes.fill(9);
      input.metadata.accepted.receipt.deliveryId = "changed";
      input.metadata.accepted.binding.selectorPaths[0] = "changed.md";
      input.metadata.firstSeen[0]!.endClock = 1;
      input.metadata.authorSnapshot[0]!.humanName = "Changed";
      input.metadata.firstSeenDeletes[0]!.endClock = 3;
      input.metadata.checkpointCoverage[0]!.author.humanName = "Changed checkpoint";
      input.metadata.checkpointCoverage[0]!.structRanges[0]!.endClock = 1;
      input.metadata.checkpointCoverage[0]!.deletionRanges.length = 0;
      f.peer.drain();
      await expect(pending).resolves.toMatchObject({ result: { status: "applied" } });
      expect(Buffer.concat(f.chunks.get(1)!)).toEqual(expectedUpdate);
      const wire = Buffer.concat(f.chunks.get(2)!);
      expect(wire.readUInt32LE(12)).toBe(3);
      expect(wire.subarray(32)).toEqual(expectedTail);
      expect(f.headers[0]!.params).toHaveProperty("accepted", expected.accepted);
      expect(f.headers[0]!.params).toHaveProperty("metadataByteLength", expectedTail.length);
      expect(f.starts.get(2)).toHaveProperty(
        "sha256",
        createHash("sha256").update(wire).digest("hex"),
      );
    } finally {
      f.peer.drain();
      f.transport.close();
      await pending.catch(() => undefined);
    }
  });

  it("closes the connection for an upload it started sending and could not finish before its deadline", async () => {
    const f = await recorder();
    try {
      await expect(
        f.transport.sendLiveApplication({ ...uploadRequest, deadlineMs: 50 }, event()),
      ).rejects.toMatchObject({ name: "EngineRequestDeadlineError", unsent: false });
      await expect(
        f.transport.sendRequest({ id: 2, method: "after", params: {}, deadlineMs: 1_000 }),
      ).rejects.toMatchObject({ code: "closed" });
    } finally {
      f.transport.close();
    }
  });
});

describe("R03 frame codec", () => {
  it("rejects over-limit BlobChunk bytes while encoding and decoding", () => {
    expect(() => blobChunkFrame(9, Buffer.alloc(9), true, 8)).toThrowError(
      expect.objectContaining<Partial<EngineFrameError>>({
        code: "blob-chunk-too-large",
      }),
    );

    const oversized = blobChunkFrame(9, Buffer.alloc(9), true, 9);
    expect(() => new FrameDecoder(128, 8).push(oversized)).toThrowError(
      expect.objectContaining<Partial<EngineFrameError>>({
        code: "blob-chunk-too-large",
      }),
    );
  });
});

describe("EngineClient", () => {
  it("times out only the expired request and ignores its late reply", async () => {
    vi.useFakeTimers();
    try {
      const peer = new FakePeerConnection();
      const transport = client(peer);
      peer.acknowledge();
      await transport.ready();
      const requests: Array<Extract<Envelope, { type: "request" }>> = [];
      peer.onEnvelope = (envelope) => {
        if (envelope.type === "request") requests.push(envelope);
      };

      const expired = transport.sendRequest({
        ...request(55, "silent.method"),
        deadlineMs: 25,
      });
      const unrelated = transport.sendRequest(request(56, "unrelated.method"));
      // Its own class, and still `transport-error`: the request left and
      // nothing came back, so every caller that rebinds on a dropped socket
      // must keep rebinding here. The class is what lets the one caller that
      // set the deadline — `ydoc.open` — tell its own limit firing apart
      // from a socket that died, which a message match cannot do safely.
      const rejection = expect(expired).rejects.toMatchObject({
        name: "EngineRequestDeadlineError",
        code: "transport-error",
        method: "silent.method",
        deadlineMs: 25,
        message:
          "engine-request-deadline-exceeded: request 1 (silent.method) carries " +
          "a deadline of 25 ms and the daemon did not answer inside it.",
      });

      await vi.advanceTimersByTimeAsync(25);
      await vi.advanceTimersToNextTimerAsync();
      await rejection;
      await expect(expired).rejects.toBeInstanceOf(EngineRequestDeadlineError);
      peer.send({ type: "response", id: requests[0]!.id, result: "late" });
      peer.send({ type: "response", id: requests[1]!.id, result: "unrelated" });
      await expect(unrelated).resolves.toEqual({
        id: 56,
        result: "unrelated",
      });

      const afterTimeout = transport.sendRequest(request(57, "after.timeout"));
      peer.send({ type: "response", id: requests[2]!.id, result: "alive" });
      await expect(afterTimeout).resolves.toEqual({ id: 57, result: "alive" });
      transport.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("accepts matching blob SHA-256 and rejects a digest mismatch", async () => {
    const digest = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
    const matchingPeer = new FakePeerConnection();
    const matching = client(matchingPeer);
    matchingPeer.acknowledge();
    await matching.ready();
    const onBlob = vi.fn();
    matching.onBlob(onBlob);
    void matching.sendRequest(request(13, "blob.sha.match")).catch(() => {});
    matchingPeer.send({
      type: "blobStart",
      requestId: 1,
      streamId: 31,
      totalBytes: 5,
      sha256: digest,
    });
    matchingPeer.sendRaw(blobChunkFrame(31, Buffer.from("hello"), true));
    expect(onBlob).toHaveBeenCalledOnce();
    matching.close();

    const mismatchPeer = new FakePeerConnection();
    const mismatch = client(mismatchPeer);
    mismatchPeer.acknowledge();
    await mismatch.ready();
    const pending = mismatch.sendRequest(request(2, "await.bad.blob"));
    mismatchPeer.send({
      type: "blobStart",
      requestId: 1,
      streamId: 32,
      totalBytes: 5,
      sha256: "0".repeat(64),
    });
    mismatchPeer.sendRaw(blobChunkFrame(32, Buffer.from("hello"), true));

    await expect(pending).rejects.toMatchObject({
      code: "protocol-error",
      cause: { code: "blob-digest-mismatch" },
    });
  });

  it("enforces a global buffered blob byte budget", async () => {
    const peer = new FakePeerConnection();
    const transport = client(peer, { maxBlobBytes: 5 });
    peer.acknowledge();
    await transport.ready();
    const pending = transport.sendRequest(request(5, "await.blob.backpressure"));
    for (const streamId of [34, 35]) {
      peer.send({
        type: "blobStart",
        requestId: 1,
        streamId,
        totalBytes: null,
        sha256: null,
      });
    }
    peer.sendRaw(blobChunkFrame(34, Buffer.from("123"), false));
    peer.sendRaw(blobChunkFrame(35, Buffer.from("456"), false));

    await expect(pending).rejects.toMatchObject({
      code: "protocol-error",
      cause: { code: "blob-backpressure-exceeded" },
    });
  });

  it("rejects in-flight work when the peer closes or the client is disposed", async () => {
    const peer = new FakePeerConnection();
    const transport = client(peer);
    peer.acknowledge();
    await transport.ready();
    const inFlight = transport.sendRequest(request(9, "slow"));
    peer.closeFromPeer();
    await expect(inFlight).rejects.toMatchObject({
      code: "transport-error",
    });

    const secondPeer = new FakePeerConnection();
    const second = client(secondPeer);
    secondPeer.acknowledge();
    await second.ready();
    const pending = second.sendRequest(request(10, "slow"));
    second.dispose();
    await expect(pending).rejects.toMatchObject({
      code: "closed",
    });
  });
});
