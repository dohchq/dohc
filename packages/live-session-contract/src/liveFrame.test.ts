import { createLiveBufferBudget, LiveConnectionLimitError } from "./liveConnection";
import { describe, expect, it, vi } from "vitest";
import vectors from "../vectors/live-frame-vectors.json";
import { parseHostEpoch } from "./hostControl.js";
import {
  LIVE_FRAME_DECLARED_SUBMIT_MAX_BYTES,
  LiveFrameError,
  createLiveFrameSession,
  decodeLiveFrame,
  decodeLiveFrameSync,
  encodeLiveFrame,
  encodeLiveFrameSync,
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
  it("bounds membership count before allocating and refuses noncanonical members", () => {
    const frame = {
      kind: "membership",
      revision: 1,
      overflow: true,
      members: [],
    } as unknown as LiveFrame;
    const encoded = encodeLiveFrame(frame, 25);
    expect(encoded).toHaveLength(25);
    const forged = encoded.slice();
    new DataView(forged.buffer).setUint32(21, 0xffff_ffff);
    expect(() => decodeLiveFrame(forged, 586)).toThrow();
    for (const members of [
      ["private-name"],
      ["AB".repeat(16)],
      ["ab".repeat(16), "ab".repeat(16)],
      new Array(0xffff_ffff),
    ]) {
      expect(() => encodeLiveFrame({ ...frame, members } as LiveFrame, 586)).toThrow();
    }
    expect(() => encodeLiveFrame({ ...frame, overflow: 1 } as unknown as LiveFrame, 586)).toThrow();
  });
  it("admits membership only from the live server and charges its control lease", () => {
    const frame = {
      kind: "membership",
      revision: 1,
      overflow: true,
      members: ["ab".repeat(16)],
    } as unknown as LiveFrame;
    const { server, client } = makeLive();
    const outgoing = server.send(frame);
    expect(server.usage().outgoing.controlBytes).toBe(41);
    const incoming = client.receive(outgoing.value);
    expect(client.usage().incoming.controlBytes).toBe(41);
    expect(incoming.value.frame).toEqual(frame);
    incoming.release();
    outgoing.release();
    expect(server.usage().outgoing.controlBytes).toBe(0);
    expect(client.usage().incoming.controlBytes).toBe(0);
    expect(() => server.send(frame)).toThrow();
    expect(() => pair().server.send(frame)).toThrow();
    expect(() => makeLive().client.send(frame)).toThrow();
  });
  it.each(vectors.frames)("matches independent literal $name bytes", (vector) => {
    const expected = fixture(vector.frame),
      literal = bytes(vector.hex);
    expect(encodeLiveFrame(expected, 586)).toEqual(literal);
    expect(decodeLiveFrame(literal, 586)).toEqual(expected);
    expect(hex(encodeLiveFrame(decodeLiveFrame(literal, 586), 586))).toBe(vector.hex);
  });
  it.each(vectors.frames)("refuses every truncated $name vector and extra bytes", (vector) => {
    const literal = bytes(vector.hex);
    for (let index = 0; index < literal.length; index++)
      expect(() => decodeLiveFrame(literal.slice(0, index), 586)).toThrow();
    expect(() => decodeLiveFrame(new Uint8Array([...literal, 0]), 586)).toThrow();
  });

  it("bounds recording context and rejects malformed or raw declarations", () => {
    const largest = {
      ...begin("submit-update"),
      deliveryId: "x".repeat(512),
      authorContext: {
        kind: "account",
        accountId: "a".repeat(512),
        agent: {
          agentId: "b".repeat(512),
          agentName: "c".repeat(512),
          onBehalfOf: "d".repeat(512),
          depth: 64,
        },
      },
    } as LiveFrame;
    expect(LIVE_FRAME_DECLARED_SUBMIT_MAX_BYTES).toBe(2647);
    expect(encodeLiveFrame(largest, LIVE_FRAME_DECLARED_SUBMIT_MAX_BYTES)).toHaveLength(
      LIVE_FRAME_DECLARED_SUBMIT_MAX_BYTES,
    );
    expect(() => encodeLiveFrame(largest, LIVE_FRAME_DECLARED_SUBMIT_MAX_BYTES - 1)).toThrow();
    for (const authorContext of [
      undefined,
      null,
      { kind: "account" },
      { kind: "account", accountId: "a", agent: { agentId: "b", depth: 65 } },
    ]) {
      expect(() =>
        encodeLiveFrame({ ...begin("submit-update"), authorContext } as LiveFrame, 586),
      ).toThrow(LiveFrameError);
    }
    expect(() =>
      encodeLiveFrame(
        {
          ...begin("submit-update"),
          agentDeclaration: { agentId: "a", onBehalfOf: null, depth: 0 },
        } as unknown as LiveFrame,
        586,
      ),
    ).toThrow();
    expect(() =>
      encodeLiveFrame(
        { ...begin("client-vector"), authorContext: { kind: "signed-out" } } as LiveFrame,
        586,
      ),
    ).toThrow();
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

  it("snapshots own fields without invoking accessors and owns returned bytes", () => {
    let calls = 0;
    for (const field of ["kind", "purpose", "deliveryId", "digest"]) {
      const source = { ...begin("submit-update") };
      Object.defineProperty(source, field, {
        enumerable: true,
        get() {
          calls++;
          return "submit-update";
        },
      });
      expect(() => encodeLiveFrame(source, 586)).toThrow();
    }
    const source = new Uint8Array([1, 2]);
    Object.defineProperty(source, "byteLength", {
      get() {
        calls++;
        return 999;
      },
    });
    const encoded = encodeLiveFrame(
      { kind: "chunk", transferId: 1, offset: 0, bytes: source },
      586,
    );
    source[0] = 9;
    const decoded = decodeLiveFrame(encoded, 586);
    expect(decoded.kind).toBe("chunk");
    encoded[encoded.length - 1] = 8;
    if (decoded.kind === "chunk") expect(decoded.bytes).toEqual(new Uint8Array([1, 2]));
    expect(calls).toBe(0);
    expect(() =>
      encodeLiveFrame(
        {
          kind: "chunk",
          transferId: 1,
          offset: 0,
          bytes: new Uint8Array(new SharedArrayBuffer(2)),
        },
        586,
      ),
    ).toThrow();
    const detached = new Uint8Array(2);
    structuredClone(detached.buffer, { transfer: [detached.buffer] });
    expect(() =>
      encodeLiveFrame({ kind: "chunk", transferId: 1, offset: 0, bytes: detached }, 586),
    ).toThrow();
    expect(() => encodeLiveFrame(Object.create(begin("client-vector")), 586)).toThrow();
  });
});

describe("initial sync container", () => {
  const sync = () => ({
    binding: structuredClone(vectors.sync.value.binding),
    hostVector: Uint8Array.from(vectors.sync.value.hostVector),
    missingStateUpdate: Uint8Array.from(vectors.sync.value.missingStateUpdate),
  });

  it("refuses truncation, length excess, noncanonical selectors and path normalization", () => {
    const literal = bytes(vectors.sync.hex);
    for (let n = 0; n < literal.length; n++)
      expect(() => decodeLiveFrameSync(literal.slice(0, n), receivePolicy)).toThrow();
    expect(() =>
      decodeLiveFrameSync(literal, { ...receivePolicy, maxSyncBytes: literal.length - 1 }),
    ).toThrow();
    const two = encodeLiveFrameSync(
      { ...sync(), binding: { ...sync().binding, selectorPaths: ["a.md", "b.md"] } },
      receivePolicy,
    );
    // Equal-length path tokens let this test alter ordering without changing framing.
    const a = Buffer.from(two).lastIndexOf(Buffer.from("a.md")),
      b = Buffer.from(two).indexOf(Buffer.from("b.md"));
    expect(a).toBeGreaterThan(0);
    expect(b).toBeGreaterThan(a);
    const reversed = two.slice();
    reversed[a] = 98;
    reversed[b] = 97;
    expect(() => decodeLiveFrameSync(reversed, receivePolicy)).toThrow();
    const duplicate = two.slice();
    duplicate[b] = 97;
    expect(() => decodeLiveFrameSync(duplicate, receivePolicy)).toThrow();
    const normal = encodeLiveFrameSync(
      {
        ...sync(),
        binding: { ...sync().binding, currentPath: "a/b.md", selectorPaths: ["a/b.md"] },
      },
      receivePolicy,
    );
    const slash = Buffer.from(normal).indexOf(Buffer.from("a/b.md")) + 1;
    normal[slash] = 92;
    expect(() => decodeLiveFrameSync(normal, receivePolicy)).toThrow();
  });
  it("refuses nested binding accessors without evaluating them", () => {
    let calls = 0;
    const source = sync();
    Object.defineProperty(source.binding, "currentPath", {
      get() {
        calls++;
        return "a.md";
      },
    });
    expect(() => encodeLiveFrameSync(source, receivePolicy)).toThrow();
    expect(calls).toBe(0);
  });
});

describe("live frame route ownership", () => {
  describe.each([
    ["client", "send", "hello", "welcome"],
    ["client", "receive", "welcome", "hello"],
    ["server", "send", "welcome", "hello"],
    ["server", "receive", "hello", "welcome"],
  ] as const)("%s %s greeting boundary", (role, operation, validKind, wrongKind) => {
    const greeting = (kind: "hello" | "welcome"): LiveFrame =>
      kind === "hello"
        ? { kind, receivePolicy }
        : { kind, hostEpoch: parseHostEpoch(1), receivePolicy };
    const apply = (session: Session, frame: LiveFrame) =>
      operation === "send" ? session.send(frame) : session.receive(encodeLiveFrame(frame, 586));
    it("retires a wrong-direction greeting without retaining frame charges", () => {
      const session = createLiveFrameSession(role, limits),
        before = session.usage();
      expect(() => apply(session, greeting(wrongKind))).toThrow(LiveFrameError);
      expect(session.usage()).toEqual({ ...before, closed: true });
      expect(() => apply(session, greeting(validKind))).toThrow(LiveFrameError);
      expect(session.usage()).toEqual({ ...before, closed: true });
    });
  });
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

  it.each([
    "no-credit",
    "ungreeted",
    "no-transfer",
    "wrong-id",
    "wrong-offset",
    "excess-bytes",
  ] as const)("refuses outgoing CHUNK %s before copying payload bytes", (condition) => {
    const { client, server } =
      condition === "ungreeted"
        ? {
            client: createLiveFrameSession("client", limits),
            server: createLiveFrameSession("server", limits),
          }
        : pair();
    if (condition !== "ungreeted" && condition !== "no-credit") grant(server, client);
    if (condition === "wrong-id" || condition === "wrong-offset" || condition === "excess-bytes") {
      consume(client, server, begin("client-vector"));
    }
    const source = new Uint8Array(condition === "excess-bytes" ? [1, 2, 3] : [1, 2]);
    const originalSet = Uint8Array.prototype.set;
    let copies = 0;
    const spy = vi.spyOn(Uint8Array.prototype, "set").mockImplementation(function (
      this: Uint8Array,
      input,
      offset,
    ) {
      if (input instanceof Uint8Array && input.buffer === source.buffer) copies++;
      return originalSet.call(this, input, offset);
    });
    try {
      expect(() =>
        client.send({
          kind: "chunk",
          transferId: condition === "wrong-id" ? 2 : 1,
          offset: condition === "wrong-offset" ? 1 : 0,
          bytes: source,
        }),
      ).toThrow();
      expect(copies).toBe(0);
      expect(client.usage().outgoing).toMatchObject({ queuedBytes: 0, queuedFrames: 0 });
    } finally {
      spy.mockRestore();
      client.close();
      server.close();
    }
  });

  it.each([
    { transferId: 1, offset: 1, bytes: new Uint8Array([0]) },
    { transferId: 2, offset: 0, bytes: new Uint8Array([0]) },
    { transferId: 1, offset: 0, bytes: new Uint8Array([0, 0, 0]) },
  ])("refuses corrupt chunk coordinates and releases partial assembly", (chunk) => {
    const { client, server } = pair();
    grant(server, client);
    consume(client, server, begin("client-vector"));
    expect(() => server.receive(encodeLiveFrame({ kind: "chunk", ...chunk }, 586))).toThrow();
    expect(server.usage()).toMatchObject({
      closed: true,
      assemblyBytes: 0,
      incoming: { queuedBytes: 0, queuedFrames: 0 },
    });
  });
  it("refuses overlapping, reused and out-of-phase transfers", () => {
    for (const frame of [
      begin("client-vector", 2),
      begin("submit-update", 2),
      { ...begin("client-vector"), transferId: 1 },
    ]) {
      const { client, server } = pair();
      grant(server, client);
      consume(client, server, begin("client-vector"));
      expect(() => server.receive(encodeLiveFrame(frame, 586))).toThrow();
      expect(server.usage().assemblyBytes).toBe(0);
    }
    const { client, server } = pair();
    grant(server, client);
    expect(() => server.receive(encodeLiveFrame(begin("submit-update"), 586))).toThrow();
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
