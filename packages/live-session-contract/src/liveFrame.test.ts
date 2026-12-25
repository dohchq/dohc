import { createLiveBufferBudget, LiveConnectionLimitError } from "./liveConnection";
import { describe, expect, it } from "vitest";
import vectors from "../vectors/live-frame-vectors.json";
import { parseHostEpoch } from "./hostControl.js";
import {
  LiveFrameError,
  createLiveFrameSession,
  decodeLiveFrame,
  encodeLiveFrame,
  type LiveFrame,
  type LiveFrameBegin,
  type LiveFrameReceivePolicy,
  type LiveFrameSessionPolicy,
} from "./liveFrame.js";

const bytes = (hex: string) => Uint8Array.from(Buffer.from(hex, "hex"));
const hex = (value: Uint8Array) => Buffer.from(value).toString("hex");
const digest = "00".repeat(32);
const receivePolicy: LiveFrameReceivePolicy = {
  maxFrameBytes: 586,
  maxStateVectorBytes: 2048,
  maxUpdateBytes: 4096,
  maxSyncBytes: 8192,
};
const limits: LiveFrameSessionPolicy = {
  receive: receivePolicy,
  maxQueuedBytes: 586,
  maxQueuedFrames: 2,
  maxControlBytes: 1172,
  maxControlFrames: 4,
  maxAssemblyBytes: 8192,
};
type Session = ReturnType<typeof createLiveFrameSession>;
function fixture(frame: unknown): LiveFrame {
  const copy = structuredClone(frame) as LiveFrame;
  if (copy.kind === "chunk") return { ...copy, bytes: Uint8Array.from(copy.bytes) };
  return copy;
}
const begin = (
  purpose: "client-vector" | "submit-update",
  id = 1,
  totalBytes = 2,
): LiveFrameBegin =>
  purpose === "client-vector"
    ? { kind: "begin", purpose, transferId: id, totalBytes, digest }
    : { kind: "begin", purpose, transferId: id, totalBytes, digest, deliveryId: "d" };
function deliver(sender: Session, receiver: Session, frame: LiveFrame) {
  const sent = sender.send(frame);
  try {
    return receiver.receive(sent.value);
  } finally {
    sent.release();
  }
}
function consume(sender: Session, receiver: Session, frame: LiveFrame) {
  const received = deliver(sender, receiver, frame);
  received.value.transfer?.release();
  received.release();
}
function pair(serverLimits = limits, hostEpoch = 1, reserveBytes?: (size: number) => () => void) {
  const client = createLiveFrameSession("client", limits),
    server = createLiveFrameSession("server", serverLimits, reserveBytes);
  consume(server, client, {
    kind: "welcome",
    hostEpoch: parseHostEpoch(hostEpoch),
    receivePolicy: serverLimits.receive,
  });
  consume(client, server, { kind: "hello", receivePolicy: limits.receive });
  return { client, server };
}
function grant(sender: Session, receiver: Session, bytesGranted = 586, framesGranted = 2) {
  consume(sender, receiver, {
    kind: "credit",
    grantedBytes: bytesGranted,
    grantedFrames: framesGranted,
  });
}
function makeLive(serverLimits = limits, hostEpoch = 1) {
  const { client, server } = pair(serverLimits, hostEpoch);
  grant(server, client);
  consume(client, server, begin("client-vector"));
  consume(client, server, {
    kind: "chunk",
    transferId: 1,
    offset: 0,
    bytes: new Uint8Array([0, 0]),
  });
  grant(client, server);
  consume(server, client, {
    kind: "begin",
    purpose: "initial-sync",
    transferId: 1,
    totalBytes: 2,
    digest,
    appliedThroughJournalCursor: 7,
  });
  consume(server, client, {
    kind: "chunk",
    transferId: 1,
    offset: 0,
    bytes: new Uint8Array([0, 0]),
  });
  consume(client, server, { kind: "sync-applied", appliedThroughJournalCursor: 7 });
  grant(server, client, 677, 4);
  return { client, server };
}

describe("live frame codec", () => {
  it.each(vectors.frames)("matches independent literal $name bytes", (vector) => {
    const expected = fixture(vector.frame),
      literal = bytes(vector.hex);
    expect(encodeLiveFrame(expected, 586)).toEqual(literal);
    expect(decodeLiveFrame(literal, 586)).toEqual(expected);
    expect(hex(encodeLiveFrame(decodeLiveFrame(literal, 586), 586))).toBe(vector.hex);
  });

  it("rejects corrupt headers, unsafe integers and unchecked announcements", () => {
    const literal = bytes(vectors.frames.find((v) => v.name === "chunk")!.hex);
    for (const [offset, value] of [
      [0, 0],
      [4, 2],
      [5, 255],
      [6, 1],
      [7, 1],
      [8, 255],
    ]) {
      const corrupt = literal.slice();
      corrupt[offset] = value;
      expect(() => decodeLiveFrame(corrupt, 586)).toThrow();
    }
    const unsafe = literal.slice();
    new DataView(unsafe.buffer).setBigUint64(12, 9007199254740992n);
    expect(() => decodeLiveFrame(unsafe, 586)).toThrow();
    expect(() => decodeLiveFrame(literal, literal.length - 1)).toThrow();
    expect(decodeLiveFrame(literal, literal.length)).toEqual(
      fixture(vectors.frames.find((v) => v.name === "chunk")!.frame),
    );
    expect(() =>
      encodeLiveFrame({ kind: "chunk", transferId: 0, offset: 0, bytes: new Uint8Array([1]) }, 586),
    ).toThrow();
  });
});

describe("live frame route ownership", () => {
  it("pauses at zero credit, then resumes without losing the connection", () => {
    const { client, server } = pair();
    expect(() => client.send(begin("client-vector"))).toThrow(LiveFrameError);
    expect(client.usage().closed).toBe(false);
    expect(client.usage().outgoing.queuedBytes).toBe(0);
    grant(server, client);
    consume(client, server, begin("client-vector"));
    server.close();
    client.close();
  });

  it("cannot pass a submission predecessor or accept a forged identity", () => {
    for (const operation of ["next", "result"] as const) {
      const { client, server } = makeLive();
      consume(client, server, begin("submit-update", 2));
      consume(client, server, {
        kind: "chunk",
        transferId: 2,
        offset: 0,
        bytes: new Uint8Array([0, 0]),
      });
      grant(server, client, 773, 6);
      if (operation === "next")
        expect(() => server.receive(encodeLiveFrame(begin("submit-update", 3), 586))).toThrow();
      else
        expect(() =>
          client.receive(
            encodeLiveFrame(
              {
                kind: "result",
                result: "retry",
                deliveryId: "other",
                updateDigest: digest,
                reason: "application-pending",
              },
              586,
            ),
          ),
        ).toThrow();
    }
  });
});

it("refuses a shared assembly before allocating it", () => {
  const budget = createLiveBufferBudget(8192),
    { client, server } = pair(limits, 1, budget.reserve);
  grant(server, client);
  const release = budget.reserve(8000);
  expect(() => deliver(client, server, begin("client-vector", 1, 2048))).toThrowError(
    LiveConnectionLimitError,
  );
  release();
  expect(budget.usage()).toBe(0);
  client.close();
  server.close();
});
