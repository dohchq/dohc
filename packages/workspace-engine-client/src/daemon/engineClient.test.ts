import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { appendFileSync, writeFileSync } from "node:fs";
import * as Y from "yjs";
import { describe, expect, it, vi } from "vitest";
import { parseHostEpoch, parseRelayAcceptedLiveUpdate } from "@dohc/live-session-contract";
import type { Envelope, Request, JsonValue } from "../protocol";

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

it("streams a replica page's exact admitted metadata and binary spans beyond control collection bounds", async () => {
  const peer = new FakePeerConnection(),
    transport = client(peer, {
      privateLiveApplication: { aggregateBytes: 128 * 1024 * 1024, maxUploads: 1 },
    });
  peer.acknowledge();
  await transport.ready();
  const update = Uint8Array.from([0, 255, 128, 1]),
    checkpoint = Uint8Array.from([8, 9, 10]);
  const metadata = {
    accepted: {
      receipt: {
        deliveryId: "replica",
        updateDigest: createHash("sha256").update(update).digest("hex"),
        journalCursor: 9,
        acceptingHostEpoch: parseHostEpoch(1),
      },
      binding: {
        workspaceId: "ws",
        mainVersionId: "main",
        objectId: "object",
        lineageClaimId: "a".repeat(64),
        currentPath: "a.md",
        selectorPaths: ["a.md"],
        restoreFenceGeneration: 1,
      },
      authority: {
        principalKind: "owner" as const,
        principalId: "owner",
        grantId: null,
        grantGeneration: null,
      },
      receivedAtMs: 10,
    },
    firstSeen: Array.from({ length: 2000 }, (_, i) => ({
      clientId: i + 1,
      startClock: 0,
      endClock: 1,
    })),
  };
  let wireId = 0;
  const chunks: Buffer[] = [];
  peer.onEnvelope = (e) => {
    if (e.type === "request") {
      expect(e.method).toBe("replica.applyJournalPage");
      expect(e.params).not.toHaveProperty("registrationId");
      wireId = e.id;
    }
  };
  peer.onBlobChunk = (f) => {
    chunks.push(f.payload);
    if (f.fin)
      peer.send({
        type: "response",
        id: wireId,
        result: {
          revision: 2,
          logCursor: 3,
          journalCursor: 9,
          applied: 1,
          skipped: 0,
          blockedCursor: null,
        },
      });
  };
  try {
    const result = await transport.applyReplicaJournalPage(
      { id: 71, workspace: "private", deadlineMs: 30_000 },
      0,
      0,
      [
        {
          admitted: { metadata, updateBytes: update },
          relayDatabaseNamespace: "relay",
          evidenceDigest: "b".repeat(64),
          journalCursor: 9,
          authority: null,
          restore: {
            operationId: "restore",
            checkpointDigest: "c".repeat(64),
            checkpointBytes: checkpoint,
            proof: {
              proposalDigest: "d".repeat(64),
              candidateDigest: metadata.accepted.receipt.updateDigest,
              preparation: {
                fence: {
                  operation: {
                    point: { journalCursor: 0, receiptDigest: "e".repeat(64) },
                    operationId: "restore",
                    relayDatabaseNamespace: "relay",
                    oldBinding: { ...metadata.accepted.binding, restoreFenceGeneration: 0 },
                    hostId: "host",
                    newFence: 1,
                    origin: { kind: "bootstrap", id: "bootstrap" },
                    terminal: null,
                    appliedSequence: 0,
                  },
                  localHeadSequence: 1,
                  recordedAtMs: 10,
                },
                point: {
                  journalCursor: 0,
                  receiptDigest: "e".repeat(64),
                  markdownDigest: "f".repeat(64),
                  projectionDigest: "a".repeat(64),
                },
              },
              nativeSourceManifestDigest: "b".repeat(64),
              admitted: metadata,
              checkpointDigest: "c".repeat(64),
              sourceRanges: [],
              recordedAtMs: 10,
            },
          },
        },
      ],
    );
    expect(result.journalCursor).toBe(9);
    const bytes = Buffer.concat(chunks);
    let offset = 0;
    const field = () => {
      const size = bytes.readUInt32LE(offset);
      offset += 4;
      const value = bytes.subarray(offset, offset + size);
      offset += size;
      return value;
    };
    const rows = JSON.parse(field().toString());
    expect(rows[0].admitted).toEqual({ metadata, updateBytes: [] });
    expect(field()).toEqual(Buffer.from(update));
    expect(field()).toEqual(Buffer.from(checkpoint));
    expect(offset).toBe(bytes.length);
    expect(chunks.length).toBeGreaterThan(1);
  } finally {
    transport.close();
  }
});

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

  it("records who stopped or resumed live editing, and rejects a reply it does not recognize", async () => {
    const peer = new FakePeerConnection(),
      transport = client(peer);
    peer.acknowledge();
    await transport.ready();
    const author = { kind: "person", personId: "person-1" } as const;
    const begin = {
      objectId: "doc",
      path: "a.md",
      action: "stopped",
      author,
      before: "ready",
    } as const;
    const { objectId, before: _before, ...pending } = begin;
    const changes = [{ objectId, pending: { ...pending, changeId: "c1", atMs: 5 } }];
    const replies: JsonValue[] = [
      { changeId: "c1", atMs: 5 },
      null,
      { finished: true },
      { changes },
      { changeId: "c1", atMs: 5, author },
      { finished: 1 },
      { changes: [{ objectId: "doc", pending: { ...changes[0]!.pending, action: "paused" } }] },
    ];
    const sent: unknown[] = [];
    peer.onEnvelope = (e) => {
      if (e.type === "request") {
        sent.push([e.method, e.params]);
        peer.send({ type: "response", id: e.id, result: replies.shift() ?? null });
      }
    };
    try {
      expect(await transport.ownerLiveChangeBegin(request, begin)).toEqual({
        changeId: "c1",
        atMs: 5,
      });
      // A self-reported name the engine cannot store is left out.
      expect(
        await transport.ownerLiveChangeBegin(request, {
          ...begin,
          before: "retired",
          author: {
            kind: "agent",
            agentId: "a",
            agentName: "x".repeat(65),
            onBehalfOf: "person-1",
            depth: 1,
          },
        }),
      ).toBeNull();
      expect(
        await transport.ownerLiveChangeFinish(request, {
          objectId: "doc",
          changeId: "c1",
          outcome: "applied",
        }),
      ).toBe(true);
      expect(await transport.ownerLiveChangeList(request, ["doc"])).toEqual(changes);
      expect(sent).toEqual([
        ["ydoc.liveChange.begin", begin],
        [
          "ydoc.liveChange.begin",
          {
            ...begin,
            before: "retired",
            author: { kind: "agent", agentId: "a", onBehalfOf: "person-1", depth: 1 },
          },
        ],
        ["ydoc.liveChange.finish", { objectId: "doc", changeId: "c1", outcome: "applied" }],
        ["ydoc.liveChange.list", { objectIds: ["doc"] }],
      ]);
      await expect(transport.ownerLiveChangeBegin(request, begin)).rejects.toThrow(
        "Invalid live change response.",
      );
      await expect(
        transport.ownerLiveChangeFinish(request, {
          objectId: "doc",
          changeId: "c1",
          outcome: "unrecorded",
        }),
      ).rejects.toThrow("Invalid live change response.");
      await expect(transport.ownerLiveChangeList(request, [])).rejects.toThrow(
        "Invalid live change list.",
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

  it("discovers durable drafts, opens their binary state and appends without a caller base", async () => {
    const peer = new FakePeerConnection(),
      transport = client(peer, {
        privateLiveApplication: { aggregateBytes: 128 * 1024 * 1024, maxUploads: 1 },
      });
    peer.acknowledge();
    await transport.ready();
    const descriptor = {
      ...target,
      revision: 1,
      acceptedCursor: 0,
      nativeHeadSequence: 2,
      nativeUnsettled: false,
      outboxId: null,
      pendingBytes: 0,
      state: null,
    };
    let wireId = 0,
      digest = "";
    peer.onEnvelope = (e) => {
      if (e.type !== "request") return;
      if (e.method === "ydoc.ownerDelivery.listDrafts")
        peer.send({ type: "response", id: e.id, result: { drafts: [descriptor], next: null } });
      else if (e.method === "ydoc.ownerDelivery.openDraft") {
        const bytes = Buffer.from([0, 0]),
          sha = createHash("sha256").update(bytes).digest("hex");
        peer.send({
          type: "blobStart",
          requestId: e.id,
          streamId: e.id,
          totalBytes: 2,
          sha256: sha,
        });
        peer.sendRaw(blobChunkFrame(e.id, bytes, true));
        peer.send({
          type: "response",
          id: e.id,
          result: {
            status: "draft",
            draft: descriptor,
            streamId: e.id,
            byteLength: 2,
            digest: sha,
          },
        });
      } else {
        expect(e.method).toBe("ydoc.ownerDelivery.appendDraft");
        expect(e.params).not.toHaveProperty("baseUpdate");
        expect(e.params).not.toHaveProperty("registrationId");
        wireId = e.id;
        digest = (e.params as Record<string, string>).digest;
      }
    };
    peer.onBlobChunk = (frame) => {
      if (frame.fin)
        peer.send({
          type: "response",
          id: wireId,
          result: {
            outboxId: "outbox",
            sequence: 1,
            deliveryId: "delivery",
            updateDigest: digest,
            pendingBytes: 2,
            oldestEntryAtMs: 3,
            state: "active",
          },
        });
    };
    try {
      expect(await transport.ownerYDocListDrafts(request, { after: null, limit: 8 })).toEqual({
        drafts: [descriptor],
        next: null,
      });
      expect(
        await transport.ownerYDocOpenDraft(
          { ...request, id: 971 },
          { binding: target.binding, expectedRevision: 1 },
        ),
      ).toEqual({ draft: descriptor, initialUpdate: Buffer.from([0, 0]) });
      expect(
        await transport.ownerYDocAppendDraft(
          { ...request, id: 972 },
          {
            binding: target.binding,
            expectedRevision: 1,
            appendKey: "edit",
            updateBytes: Uint8Array.of(0, 0),
          },
        ),
      ).toMatchObject({ outboxId: "outbox", sequence: 1, pendingBytes: 2 });
    } finally {
      transport.close();
    }
  });

  it("checks receipt containment separately and rejects a mismatched applied cursor", async () => {
    const peer = new FakePeerConnection(),
      transport = client(peer, {
        privateLiveApplication: { aggregateBytes: 128 * 1024 * 1024, maxUploads: 1 },
      });
    peer.acknowledge();
    await transport.ready();
    let wireId = 0;
    peer.onEnvelope = (e) => {
      if (e.type !== "request") return;
      wireId = e.id;
      if (e.method === "ydoc.ownerDelivery.isReceiptApplied")
        peer.send({ type: "response", id: e.id, result: { applied: false } });
    };
    peer.onBlobChunk = (frame) => {
      if (frame.fin)
        peer.send({
          type: "response",
          id: wireId,
          result: { revision: 2, acceptedCursor: 18, nativeHeadSequence: 3 },
        });
    };
    try {
      expect(
        await transport.ownerYDocIsReceiptApplied(request, {
          ...target,
          receipt: {
            deliveryId: "delivery",
            updateDigest: "ab".repeat(32),
            journalCursor: 19,
            acceptingHostEpoch: 1,
          },
        }),
      ).toBe(false);
      await expect(
        transport.ownerYDocApplyAcceptedFrame(
          { ...request, id: 971 },
          {
            ...target,
            expectedRevision: 1,
            expectedNativeHeadSequence: 2,
            previousAcceptedCursor: 0,
            journalCursor: 19,
            updateBytes: Uint8Array.of(0, 0),
          },
        ),
      ).rejects.toThrow("differs from request");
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

describe("private imported owner capture", () => {
  it("captures on an attached workspace before registration and preserves a shared client on cancellation", async () => {
    const peer = new FakePeerConnection();
    const transport = client(peer, {
      privateLiveApplication: { aggregateBytes: 128 * 1024 * 1024, maxUploads: 1 },
    });
    peer.acknowledge();
    await transport.ready();
    const closed = vi.spyOn(peer, "close");
    const arrived = Promise.withResolvers<void>();
    let respond = false,
      retained = false;
    const baseline = Buffer.from([0, 0]),
      full = Buffer.from([1, 1, 1]),
      bytes = Buffer.concat([baseline, full]);
    const digest = (value: Buffer) => createHash("sha256").update(value).digest("hex");
    peer.onEnvelope = (envelope) => {
      if (envelope.type !== "request") return;
      expect(envelope.method).toBe("liveApplication.captureOwnerActivation");
      expect(envelope.params).toEqual({
        path: "owner.md",
        maxBytes: 1000,
        ...(retained ? { activationId: `ordinary-activation-${"a".repeat(64)}` } : {}),
      });
      arrived.resolve();
      if (!respond) return;
      const id = envelope.id;
      peer.send({
        type: "blobStart",
        requestId: id,
        streamId: id,
        totalBytes: bytes.length,
        sha256: digest(bytes),
      });
      peer.sendRaw(blobChunkFrame(id, bytes, true));
      peer.send({
        type: "response",
        id,
        result: {
          status: "captured",
          activationId: `ordinary-activation-${"a".repeat(64)}`,
          sessionId: "native-session",
          baselineByteLength: baseline.length,
          streamId: id,
          byteLength: bytes.length,
          digest: digest(bytes),
          source: {
            version: 1,
            relayDatabaseNamespace: "relay",
            workspaceId: "workspace",
            mainVersionId: "main",
            objectId: "object",
            lineageClaimId: digest(baseline),
            currentPath: "owner.md",
            replicationEpoch: "epoch",
            streamIdentity: "stream",
            committedCursor: 10,
            baseOriginId: "peer",
            baseOriginSeq: 2,
            baseRelaySeq: 8,
            sourceMomentId: "source",
            sourceDigest: digest(Buffer.from("source")),
            sourceByteLength: 6,
            nativeHeadSequence: 1,
            fullStateDigest: digest(full),
            fullStateByteLength: full.length,
          },
        },
      });
    };
    try {
      const request = { id: 975, workspace: "workspace", deadlineMs: 30_000 };
      const abort = new AbortController();
      const pending = transport.captureOwnerActivation(request, "owner.md", 1000, abort.signal);
      const rejected = expect(pending).rejects.toThrow();
      await arrived.promise;
      abort.abort();
      await rejected;
      expect(closed).not.toHaveBeenCalled();
      respond = true;
      const captured = await transport.captureOwnerActivation(
        { ...request, id: 976 },
        "owner.md",
        1000,
      );
      expect(captured.sessionId).toBe("native-session");
      expect(captured.fullState).toEqual(full);
      retained = true;
      const resumed = await transport.captureOwnerActivation(
        { ...request, id: 977 },
        "owner.md",
        1000,
        undefined,
        captured.activationId,
      );
      expect(resumed.activationId).toBe(captured.activationId);
      expect(resumed.source).toEqual(captured.source);
    } finally {
      transport.close();
    }
  });
});

describe("private applied sync transport", () => {
  const request = { id: 970, workspace: "workspace", registrationId: 7, deadlineMs: 30_000 };
  const position = { eventCount: 0, journalCursor: 0, evidenceDigest: "ab".repeat(32) };
  it.each(["chunk", "final"] as ReadonlyArray<"queued" | "header" | "chunk" | "final">)(
    "finishes reserved sync input after cancellation at %s without closing another reader",
    async (mode) => {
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
      let blockerId = 0,
        wireId = 0,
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
        if (envelope.method === "blocker") {
          blockerId = envelope.id;
          hold();
        } else if (envelope.method === "liveApplication.syncOpen") {
          wireId = envelope.id;
          if (mode === "header") hold();
        } else if (envelope.method === "liveApplication.appliedRead")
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
        if ((mode === "chunk" && !frame.fin) || (mode === "final" && frame.fin)) hold();
      };
      const signal = new AbortController();
      let blocker: Promise<unknown> | undefined;
      try {
        if (mode === "queued") {
          blocker = transport.sendRequest({
            id: 969,
            method: "blocker",
            params: {},
            deadlineMs: 30_000,
          });
          void blocker.catch(() => {});
          await reached.promise;
        }
        const sync = transport.openLiveAppliedSync(
          request,
          vector,
          { maxInputBytes: vector.length, maxOutputBytes: 32 },
          signal.signal,
        );
        const cancelled = sync.catch((error) => error);
        if (mode !== "queued") await reached.promise;
        signal.abort(new Error("browser closed"));
        expect(closed).not.toHaveBeenCalled();
        await expect(
          transport.readNextLiveApplied({ ...request, id: 971 }, position, 32),
        ).rejects.toThrow("capacity is full");
        if (blockerId) peer.send({ type: "response", id: blockerId, result: { done: true } });
        peer.drain();
        await blocker;
        expect(await cancelled).toBeInstanceOf(EngineClientError);
        expect(Buffer.concat(chunks)).toEqual(expectedVector);
        expect(
          await transport.readNextLiveApplied({ ...request, id: 972 }, position, 32),
        ).toBeNull();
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
    },
  );
});

function helloAck(
  limits: typeof LIMITS = LIMITS,
  capabilities: string[] = ["core", "blobs"],
): Extract<Envelope, { type: "helloAck" }> {
  return {
    type: "helloAck",
    protocolVersion: 2,
    sessionGeneration: 7,
    capabilities,
    limits,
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

  send(envelope: Envelope, chunkSize = Number.POSITIVE_INFINITY): void {
    const frame = envelopeFrame(envelope);
    for (let offset = 0; offset < frame.byteLength; offset += chunkSize) {
      const chunk = frame.subarray(offset, Math.min(frame.byteLength, offset + chunkSize));
      for (const handler of [...this.dataHandlers]) handler(chunk);
    }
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

  failFromPeer(error: unknown): void {
    for (const handler of [...this.errorHandlers]) handler(error);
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
  it("subtracts queue time from the wire deadline and refuses an overdue unsent request before its timer runs", async () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(100);
    const peer = new FakePeerConnection(),
      transport = client(peer);
    peer.acknowledge();
    await transport.ready();
    peer.backpressured = true;
    const first = transport.sendRequest(request(1, "first")).catch((error) => error);
    const second = transport
      .sendRequest({ ...request(2, "second"), deadlineMs: 1000 })
      .catch((error) => error);
    const expired = transport
      .sendRequest({ ...request(3, "expired"), deadlineMs: 100 })
      .catch((error) => error);
    try {
      clock.mockReturnValue(400);
      peer.drain();
      await nextImmediate();
      expect(await expired).toBeInstanceOf(EngineRequestDeadlineError);
      expect(
        peer.received.find(
          (envelope) => envelope.type === "request" && envelope.method === "second",
        ),
      ).toMatchObject({ deadlineMs: 700 });
      expect(
        peer.received.some(
          (envelope) => envelope.type === "request" && envelope.method === "expired",
        ),
      ).toBe(false);
    } finally {
      transport.close();
      await Promise.all([first, second]);
      clock.mockRestore();
    }
  });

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

describe.each(["application", "bootstrap"] as const)("private %s upload lifetime", (kind) => {
  const streamCount = kind === "application" ? 2 : 1;
  const upload = (
    transport: EngineClient,
    ...args: Parameters<EngineClient["sendLiveApplication"]>
  ) =>
    kind === "application"
      ? transport.sendLiveApplication(...args)
      : transport.sendLiveBootstrap(
          args[0],
          {
            bootstrapId: "bootstrap",
            bootstrapMomentId: "moment",
            baselineMomentRelaySequence: 1,
            baselineRegisteredAtMs: 0,
            baselineDigest: args[1].metadata.accepted.receipt.updateDigest,
            projectedMarkdownDigest: "a".repeat(64),
            projectedMarkdownByteLength: 0,
            baselineBytes: args[1].updateBytes,
          },
          args[2],
        );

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
      if (++chunks !== streamCount) return;
      peer.backpressured = true;
      peer.send({
        type: "error",
        id: 1,
        error: { code: "OVERLOADED", message: "live-application-capacity", retry: "afterBackoff" },
      });
      reached.resolve();
    };
    try {
      const pending = upload(
        transport,
        { id: 1, workspace: "ws-0000000000000001", registrationId: 1, deadlineMs: 30_000 },
        { metadata: { accepted, firstSeen: [] }, updateBytes: bytes },
      ).catch((error) => error);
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

describe("private admitted-update upload", () => {
  it("captures a valid maximum-size Yjs update through the real client", async () => {
    const maximum = 20 * 1024 * 1024;
    const rangeCount = 16_385;
    const single = (clientId: number, length: number): Uint8Array => {
      const doc = new Y.Doc();
      doc.clientID = clientId;
      doc.getText("plainText").insert(0, "x".repeat(length));
      const update = Y.encodeStateAsUpdate(doc);
      doc.destroy();
      return update;
    };
    const small = Array.from({ length: rangeCount - 1 }, (_, index) => single(index + 1, 1));
    // Each merge of all 16,384 small updates took 3.6 s on a fast desktop, and the test took 37 s
    // alone on a hosted runner. Merging them in groups first gives the same bytes in under 0.3 s.
    const groups: Uint8Array[] = [];
    for (let index = 0; index < small.length; index += 256)
      groups.push(Y.mergeUpdates(small.slice(index, index + 256)));
    const ranges = Y.mergeUpdates(groups);
    const encode = (length: number): Uint8Array =>
      Y.mergeUpdates([ranges, single(rangeCount, length)]);
    const measured = encode(maximum - 100);
    const finalLength = maximum - (measured.length - (maximum - 100));
    const bytes = encode(finalLength);
    expect(bytes).toHaveLength(maximum);
    const binding = {
      workspaceId: "workspace",
      mainVersionId: "main",
      objectId: "one",
      lineageClaimId: createHash("sha256")
        .update(new Uint8Array([0, 0]))
        .digest("hex"),
      currentPath: "one.md",
      selectorPaths: ["one.md"],
      restoreFenceGeneration: 0,
    };
    const accepted = parseRelayAcceptedLiveUpdate({
      receipt: {
        deliveryId: "delivery",
        updateDigest: createHash("sha256").update(bytes).digest("hex"),
        journalCursor: 1,
        acceptingHostEpoch: 1,
      },
      binding,
      authority: {
        principalKind: "owner",
        principalId: "owner",
        grantId: null,
        grantGeneration: null,
      },
      receivedAtMs: 0,
    });
    // An explicit path retains the exact client transcript for the Rust host test.
    const fixturePath = process.env.DOHC_LIVE_APPLICATION_CLIENT_FIXTURE;
    if (fixturePath) writeFileSync(fixturePath, new Uint8Array());
    class RecordingPeer extends FakePeerConnection {
      override write(buffer: Buffer): boolean {
        if (fixturePath) appendFileSync(fixturePath, buffer);
        return super.write(buffer);
      }
    }
    const peer = new RecordingPeer();
    const transport = client(peer, {
      privateLiveApplication: {
        aggregateBytes: 128 * 1024 * 1024,
        maxUploads: 1,
      },
    });
    peer.acknowledge();
    await transport.ready();
    let completed = 0;
    peer.onBlobChunk = (frame) => {
      if (frame.fin && ++completed === 2)
        peer.send({ type: "response", id: 1, result: { status: "applied" } });
    };
    const firstSeen = Array.from({ length: rangeCount }, (_, index) => ({
      clientId: index + 1,
      startClock: 0,
      endClock: index + 1 === rangeCount ? finalLength : 1,
    }));
    await transport.sendLiveApplication(
      {
        id: 1,
        workspace: "ws-0000000000000001",
        registrationId: 1,
        deadlineMs: 30_000,
      },
      { metadata: { accepted, firstSeen }, updateBytes: bytes },
    );
    expect(completed).toBe(2);
    transport.close();
  }, 30_000);
});

describe("private application range ordering", () => {
  it.each([
    [
      "separated ranges from one client",
      [
        { clientId: 7, startClock: 0, endClock: 3 },
        { clientId: 7, startClock: 5, endClock: 10 },
      ],
      true,
    ],
    [
      "overlapping ranges",
      [
        { clientId: 7, startClock: 0, endClock: 6 },
        { clientId: 7, startClock: 5, endClock: 10 },
      ],
      false,
    ],
  ] as const)(
    "handles %s according to the admitted range contract",
    async (_name, firstSeen, allowed) => {
      const doc = new Y.Doc();
      doc.clientID = 7;
      doc.getText("body").insert(0, "abcdefghij");
      const bytes = Y.encodeStateAsUpdate(doc);
      doc.destroy();
      const accepted = parseRelayAcceptedLiveUpdate({
        receipt: {
          deliveryId: "ranges",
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
      const peer = new FakePeerConnection();
      const transport = client(peer, {
        privateLiveApplication: { aggregateBytes: 128 * 1024 * 1024, maxUploads: 1 },
      });
      peer.acknowledge();
      await transport.ready();
      const packed: Buffer[] = [];
      let finished = 0;
      let uploadId = 0;
      peer.onEnvelope = (envelope) => {
        if (envelope.type === "blobStart") uploadId = envelope.requestId;
      };
      peer.onBlobChunk = (frame) => {
        if (frame.streamId === 2) packed.push(Buffer.from(frame.payload));
        if (frame.fin && ++finished === 2)
          peer.send({ type: "response", id: uploadId, result: { status: "applied" } });
      };
      try {
        const upload = transport.sendLiveApplication(
          { id: 73, workspace: "ws-0000000000000001", registrationId: 1, deadlineMs: 30_000 },
          { metadata: { accepted, firstSeen }, updateBytes: bytes },
        );
        if (allowed) {
          await expect(upload).resolves.toMatchObject({ result: { status: "applied" } });
          const wire = Buffer.concat(packed);
          expect(
            Array.from({ length: wire.length / 16 }, (_, index) => ({
              clientId: Number(wire.readBigUInt64LE(index * 16)),
              startClock: wire.readUInt32LE(index * 16 + 8),
              endClock: wire.readUInt32LE(index * 16 + 12),
            })),
          ).toEqual(firstSeen);
        } else {
          await expect(upload).rejects.toThrow("Invalid live application range.");
          expect(finished).toBe(0);
        }
      } finally {
        transport.close();
      }
    },
  );
});

describe("private application v2 metadata transport", () => {
  function event(withCoverage = true) {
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
        ...(withCoverage
          ? {
              checkpointCoverage: [
                {
                  author: { ...human },
                  structRanges: firstSeen.map((range) => ({ ...range })),
                  deletionRanges: firstSeenDeletes.map((range) => ({ ...range })),
                },
              ],
            }
          : {}),
      },
    };
  }
  async function recorder(hold = false, frameBytes = LIMITS.maxFrameBytes) {
    const peer = new FakePeerConnection();
    const transport = client(peer, {
      privateLiveApplication: { aggregateBytes: 128 * 1024 * 1024, maxUploads: 1 },
    });
    peer.send(helloAck({ ...LIMITS, maxFrameBytes: frameBytes }));
    await transport.ready();
    const entered = Promise.withResolvers<void>();
    const headers: Request[] = [];
    const starts = new Map<number, Extract<Envelope, { type: "blobStart" }>>();
    const chunks = new Map<number, Buffer[]>();
    peer.onEnvelope = (envelope) => {
      if (envelope.type === "request") {
        headers.push(envelope);
        if (hold) peer.backpressured = true;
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
      f = await recorder(true);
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
      input.metadata.checkpointCoverage![0]!.author.humanName = "Changed checkpoint";
      input.metadata.checkpointCoverage![0]!.structRanges[0]!.endClock = 1;
      input.metadata.checkpointCoverage![0]!.deletionRanges.length = 0;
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
    const f = await recorder(true);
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

describe("private baseline upload", () => {
  function baseline(bytes: Uint8Array = new Uint8Array([0, 0])) {
    return {
      bootstrapId: "bootstrap",
      bootstrapMomentId: "moment",
      baselineMomentRelaySequence: 3,
      baselineRegisteredAtMs: 0,
      baselineDigest: createHash("sha256").update(bytes).digest("hex"),
      projectedMarkdownDigest: createHash("sha256").update("").digest("hex"),
      projectedMarkdownByteLength: 0,
      baselineBytes: bytes,
    };
  }
  const uploadRequest = {
    id: 42,
    workspace: "ws-0000000000000001",
    registrationId: 9,
    deadlineMs: 30_000,
  };

  it("captures a genuine multi-chunk baseline and immutable metadata before backpressure", async () => {
    const maximum = LIMITS.maxBlobChunkBytes + 1;
    const encode = (length: number) => {
      const doc = new Y.Doc({ gc: false });
      doc.clientID = 1;
      doc.getMap("meta").set("schemaVersion", 2);
      const sequence = doc.getText("sequence");
      sequence.insert(0, "x".repeat(length), {});
      sequence.delete(0, sequence.length);
      const update = Y.encodeStateAsUpdate(doc);
      doc.destroy();
      return update;
    };
    const measured = encode(maximum - 100),
      bytes = encode(maximum - 100 + maximum - measured.byteLength);
    expect(bytes.byteLength).toBe(maximum);
    const input = baseline(bytes),
      expected = { ...input };
    const peer = new FakePeerConnection(),
      transport = client(peer, {
        privateLiveApplication: {
          aggregateBytes: 128 * 1024 * 1024,
          maxUploads: 1,
        },
      });
    peer.acknowledge();
    await transport.ready();
    const entered = Promise.withResolvers<void>();
    let requestId = 0,
      streamId = 0,
      length = 0;
    const hash = createHash("sha256");
    peer.onEnvelope = (envelope) => {
      if (envelope.type === "request") {
        requestId = envelope.id;
        expect(envelope.method).toBe("liveApplication.bootstrap");
        expect(envelope.params).toEqual({
          registrationId: 9,
          baselineStreamId: expect.any(Number),
          baseline: {
            bootstrapId: expected.bootstrapId,
            bootstrapMomentId: expected.bootstrapMomentId,
            baselineMomentRelaySequence: 3,
            baselineRegisteredAtMs: 0,
            baselineDigest: expected.baselineDigest,
            baselineByteLength: maximum,
            projectedMarkdownDigest: expected.projectedMarkdownDigest,
            projectedMarkdownByteLength: 0,
          },
        });
        peer.backpressured = true;
        entered.resolve();
      } else if (envelope.type === "blobStart") {
        expect(envelope).toMatchObject({
          requestId,
          totalBytes: maximum,
          sha256: expected.baselineDigest,
        });
        streamId = envelope.streamId;
      }
    };
    peer.onBlobChunk = (frame) => {
      expect(frame.streamId).toBe(streamId);
      expect(frame.payload.byteLength).toBeLessThanOrEqual(LIMITS.maxBlobChunkBytes);
      hash.update(frame.payload);
      length += frame.payload.byteLength;
      if (frame.fin)
        peer.send({
          type: "response",
          id: requestId,
          result: { status: "bootstrapped", ack: { localYDocSequence: 0 } },
        });
    };
    try {
      const pending = transport.sendLiveBootstrap(uploadRequest, input);
      await entered.promise;
      bytes.fill(0);
      input.bootstrapId = "mutated";
      input.baselineMomentRelaySequence = 99;
      peer.drain();
      await expect(pending).resolves.toMatchObject({
        id: 42,
        result: { status: "bootstrapped", ack: { localYDocSequence: 0 } },
      });
      expect(length).toBe(maximum);
      expect(hash.digest("hex")).toBe(expected.baselineDigest);
      expect(peer.received.filter((envelope) => envelope.type === "blobStart")).toHaveLength(1);
    } finally {
      transport.close();
    }
  }, 30_000);
});

describe("R03 frame codec", () => {
  it("reports malformed/truncated input with typed errors and stays poisoned", () => {
    const decoder = new FrameDecoder(128);
    const bad = encodeFrame(1, 0, Buffer.from("bad"), 128);
    bad[0] = 0;
    expect(() => decoder.push(bad)).toThrowError(
      expect.objectContaining<Partial<EngineFrameError>>({ code: "bad-magic" }),
    );
    expect(() => decoder.push(encodeFrame(1, 0, Buffer.from("good"), 128))).toThrowError(
      expect.objectContaining<Partial<EngineFrameError>>({ code: "bad-magic" }),
    );

    const truncated = new FrameDecoder(128);
    truncated.push(Buffer.from("DOP1"));
    expect(() => truncated.finish()).toThrowError(
      expect.objectContaining<Partial<EngineFrameError>>({ code: "truncated-frame" }),
    );
    expect(() => truncated.push(encodeFrame(1, 0, Buffer.alloc(0), 128))).toThrowError(
      expect.objectContaining<Partial<EngineFrameError>>({ code: "truncated-frame" }),
    );
  });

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

  it("rejects blob streams the client did not request even if the ack offers them", async () => {
    const peer = new FakePeerConnection();
    const transport = client(peer, { capabilities: ["core"] });
    peer.acknowledge();
    await transport.ready();
    const pending = transport.sendRequest(request(15, "await.unrequested"));
    peer.send({
      type: "blobStart",
      requestId: 1,
      streamId: 62,
      totalBytes: 1,
      sha256: null,
    });

    await expect(pending).rejects.toMatchObject({ code: "protocol-error" });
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

  // A wedge kill cannot be left on the 2-second timer that a deliberate close
  // uses. The supervisor reports the terminal failure immediately afterwards,
  // and the desktop answers that report with a modal; the event loop stops
  // there, so a deferred kill would wait for the user to dismiss it while the
  // wedged child kept running.
});
