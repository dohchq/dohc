import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import * as Y from "yjs";
import { parseHostEpoch } from "@dohc/live-session-contract/host-control";
import {
  createLiveFrameSession,
  encodeLiveFrame,
  encodeLiveFrameSync,
  type LiveFrame,
  type LiveFrameBegin,
} from "@dohc/live-session-contract/live-frame";
import type { LiveObjectBinding } from "@dohc/live-session-contract/live-object-binding";
import {
  createNamedLiveProvider,
  type NamedLiveProviderLimits,
} from "@dohc/ydoc-projection/named-live-provider";
import type { LiveAuthorContext } from "@dohc/live-session-contract";
import { markdownToYDoc, yDocToMarkdown } from "@dohc/ydoc-projection";
import { bodySequenceReading } from "@dohc/ydoc-projection/body-sequence-yjs";
import {
  createLiveMarkdownJournalValidator,
  liveEditRefusal,
  WORKER_LIVE_VALIDATION_POLICY,
} from "@dohc/ydoc-projection/live-journal-validation";
import { replaceLiveText } from "../../src/liveTextEdit";

const limits = (): NamedLiveProviderLimits => ({
  frames: {
    receive: {
      maxFrameBytes: 1024,
      maxStateVectorBytes: 4096,
      maxUpdateBytes: 8192,
      maxSyncBytes: 16384,
    },
    maxQueuedBytes: 16384,
    maxQueuedFrames: 64,
    maxControlBytes: 4096,
    maxControlFrames: 8,
    maxAssemblyBytes: 16384,
  },
  maxPendingUpdateBytes: 16384,
  maxPendingUpdates: 8,
  maxDeliveryAttempts: 4,
});
const binding: LiveObjectBinding = {
  workspaceId: "workspace",
  mainVersionId: "main",
  objectId: "document",
  lineageClaimId: "lineage",
  currentPath: "document.md",
  selectorPaths: ["document.md"],
  restoreFenceGeneration: 0,
};
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
type Provider = ReturnType<typeof createNamedLiveProvider>;
type Received = { begin: LiveFrameBegin; bytes: Uint8Array };
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const stop of cleanup.splice(0)) stop();
  vi.useRealTimers();
});
function provider(options = limits(), context?: LiveAuthorContext) {
  const value = createNamedLiveProvider(options, undefined, context);
  cleanup.push(() => {
    value.close();
    value.doc.destroy();
  });
  return value;
}
function document(text: string) {
  const doc = markdownToYDoc(text);
  cleanup.push(() => doc.destroy());
  return doc;
}
function edit(value: Provider, text: string) {
  const sequence = value.doc.getText("sequence");
  sequence.insert(sequence.length, text);
}
function peer(
  value: Provider,
  epoch = 1,
  options: { policy?: NamedLiveProviderLimits["frames"]; replenish?: boolean } = {},
) {
  const policy = options.policy ?? limits().frames;
  const server = createLiveFrameSession("server", policy);
  cleanup.push(() => server.close());
  const frames: LiveFrame[] = [],
    transfers: Received[] = [];
  const frameBytes: number[] = [];
  const watchers = new Set<() => void>();
  let closed = false,
    nextTransfer = 1,
    vector: Uint8Array | undefined;
  let creditBytes = policy.maxQueuedBytes,
    creditFrames = policy.maxQueuedFrames;
  let stalled: (() => void) | undefined;
  let stall: false | "all" | "chunks" = false,
    sendsInFlight = 0;
  const route = value.connect({
    async send(bytes) {
      sendsInFlight++;
      try {
        const received = server.receive(bytes);
        try {
          frames.push(received.value.frame);
          frameBytes.push(bytes.length);
          if (received.value.transfer) {
            const transfer = received.value.transfer.value;
            transfers.push({ begin: transfer.begin, bytes: transfer.bytes.slice() });
            if (transfer.begin.purpose === "client-vector") vector = transfer.bytes.slice();
          }
        } finally {
          received.value.transfer?.release();
          received.release();
        }
        if (
          options.replenish &&
          (received.value.frame.kind === "begin" || received.value.frame.kind === "chunk")
        ) {
          creditBytes += bytes.length;
          creditFrames++;
          await send({ kind: "credit", grantedBytes: creditBytes, grantedFrames: creditFrames });
        }
        for (const notify of watchers) notify();
        if (stall === "all" || (stall === "chunks" && received.value.frame.kind === "chunk")) {
          await new Promise<void>((resolve) => {
            stalled = resolve;
          });
        }
      } finally {
        sendsInFlight--;
        for (const notify of watchers) notify();
      }
    },
    close() {
      closed = true;
      server.close();
      stalled?.();
      stalled = undefined;
    },
  });
  function until(check: () => boolean) {
    if (check()) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const watch = () => {
        if (check()) {
          watchers.delete(watch);
          resolve();
        }
      };
      watchers.add(watch);
    });
  }
  async function send(frame: LiveFrame) {
    const lease = server.send(frame);
    try {
      await route.receive(lease.value);
    } finally {
      lease.release();
    }
  }
  async function transfer(
    purpose: "initial-sync" | "applied-update",
    bytes: Uint8Array,
    cursor: number,
    digest = hash(bytes),
  ) {
    const id = nextTransfer++;
    await send({
      kind: "begin",
      purpose,
      transferId: id,
      totalBytes: bytes.length,
      digest,
      ...(purpose === "initial-sync"
        ? { appliedThroughJournalCursor: cursor }
        : { journalCursor: cursor }),
    } as LiveFrameBegin);
    for (let offset = 0; offset < bytes.length; offset += 900) {
      await send({
        kind: "chunk",
        transferId: id,
        offset,
        bytes: bytes.subarray(offset, offset + 900),
      });
    }
  }
  async function initial(doc: Y.Doc, selected = binding, cursor = 0, digest?: string) {
    await until(() => vector !== undefined);
    await transfer(
      "initial-sync",
      encodeLiveFrameSync(
        {
          binding: selected,
          hostVector: Y.encodeStateVector(doc),
          missingStateUpdate: Y.encodeStateAsUpdate(doc, vector),
        },
        policy.receive,
      ),
      cursor,
      digest,
    );
    if (value.state().status === "live")
      await until(() => frames.some((frame) => frame.kind === "sync-applied"));
  }
  const submissions = () => transfers.filter((item) => item.begin.purpose === "submit-update");
  async function submitted(count = 1) {
    await until(() => submissions().length >= count);
    return submissions()[count - 1]!;
  }
  async function ack(item: Received, acceptingHostEpoch = epoch, cursor = 1) {
    if (item.begin.purpose !== "submit-update") throw new Error("Expected submit update.");
    await send({
      kind: "result",
      result: "success",
      ack: {
        deliveryId: item.begin.deliveryId,
        updateDigest: item.begin.digest,
        journalCursor: cursor,
        acceptingHostEpoch: parseHostEpoch(acceptingHostEpoch),
        localYDocSequence: 1,
        applicationReplayed: false,
      },
    });
  }
  return {
    route,
    server,
    frames,
    frameBytes,
    transfers,
    send,
    initial,
    transfer,
    submitted,
    submissions,
    ack,
    until,
    sendsInFlight: () => sendsInFlight,
    isClosed: () => closed,
    async greet(grant = true) {
      await send({
        kind: "welcome",
        hostEpoch: parseHostEpoch(epoch),
        receivePolicy: policy.receive,
      });
      if (grant)
        await send({ kind: "credit", grantedBytes: creditBytes, grantedFrames: creditFrames });
    },
    async credit(bytes = 16384, count = 64) {
      creditBytes += bytes;
      creditFrames += count;
      await send({ kind: "credit", grantedBytes: creditBytes, grantedFrames: creditFrames });
    },
    stall() {
      stall = "all";
    },
    stallChunks() {
      stall = "chunks";
    },
    release() {
      stall = false;
      stalled?.();
      stalled = undefined;
    },
  };
}
async function live(value = provider(), doc = document("base")) {
  const host = peer(value);
  await host.greet();
  await host.initial(doc);
  return { value, host, doc };
}

describe("named live browser provider", () => {
  it("waits for the initial sync, uses the canonical body, and ignores remote echoes", async () => {
    const value = provider(),
      doc = document("initial"),
      host = peer(value);
    expect(value.state().status).toBe("connecting");
    await host.greet();
    expect(value.state().status).toBe("syncing");
    await host.initial(doc);
    expect(bodySequenceReading(value.doc)).toBe(bodySequenceReading(doc));
    expect(value.state()).toMatchObject({ status: "live", binding, pendingUpdates: 0 });
    expect(host.submissions()).toHaveLength(0);
  });
  it("holds exact local update bytes until a matched host application ACK", async () => {
    const { value, host } = await live();
    edit(value, " local");
    const item = await host.submitted();
    expect(hash(item.bytes)).toBe(item.begin.digest);
    expect(value.state()).toMatchObject({
      pendingUpdates: 1,
      pendingBytes: item.bytes.length,
      lastApplied: null,
    });
    await host.ack(item);
    expect(value.state()).toMatchObject({
      pendingUpdates: 0,
      pendingBytes: 0,
      lastApplied: { journalCursor: 1 },
    });
  });

  it("retries ambiguous delivery with its original identity and accepts historical host application", async () => {
    const { value, host, doc } = await live();
    edit(value, " draft");
    const first = await host.submitted();
    // The old host may have applied it before the connection vanished.
    Y.applyUpdate(doc, first.bytes);
    host.route.disconnect();
    await host.route.settled();
    const second = peer(value, 2);
    await second.greet();
    await second.initial(doc, binding, 1);
    const retry = await second.submitted();
    expect(retry.bytes).toEqual(first.bytes);
    expect(retry.begin).toMatchObject({
      deliveryId: (first.begin as { deliveryId: string }).deliveryId,
      digest: first.begin.digest,
    });
    expect(value.state().pendingUpdates).toBe(1);
    await second.ack(retry, 1);
    expect(value.state().pendingUpdates).toBe(0);
  });
  it("quarantines a changed restore binding before applying the fresh baseline", async () => {
    const { value, host } = await live();
    edit(value, " unsent");
    await host.submitted();
    host.route.disconnect();
    await host.route.settled();
    const before = bodySequenceReading(value.doc);
    const second = peer(value, 2);
    await second.greet();
    await second.initial(document("RESTORED"), { ...binding, restoreFenceGeneration: 1 });
    expect(value.state()).toMatchObject({
      status: "quarantined",
      reason: "binding-changed",
      pendingUpdates: 1,
    });
    expect(bodySequenceReading(value.doc)).toBe(before);
    expect(() => peer(value, 3)).toThrow("cannot reconnect");
  });

  it("refuses an ACK from an unattempted host epoch", async () => {
    const { value, host } = await live();
    edit(value, " draft");
    await host.ack(await host.submitted(), 2);
    expect(value.state()).toMatchObject({
      status: "quarantined",
      reason: "foreign-ack-epoch",
      pendingUpdates: 1,
    });
  });

  it("rejects a tampered initial sync without mutating the draft", async () => {
    const value = provider(),
      host = peer(value);
    await host.greet();
    await host.initial(document("untrusted"), binding, 0, "00".repeat(32));
    expect(value.state()).toMatchObject({ status: "quarantined", reason: "digest-mismatch" });
    expect(value.doc.getText("sequence").length).toBe(0);
  });

  describe("on the host's early state", () => {
    const early = (doc: Y.Doc, selected = binding) =>
      encodeLiveFrameSync(
        {
          binding: selected,
          hostVector: Y.encodeStateVector(doc),
          missingStateUpdate: Y.encodeStateAsUpdate(doc),
        },
        limits().frames.receive,
      );
    it("takes edits before live and merges them with a later sync's concurrent edit", async () => {
      // A link page learns its identity with its first ticket, after the person has started typing.
      let context: LiveAuthorContext | undefined;
      const value = createNamedLiveProvider(limits(), undefined, () => {
        if (!context) throw new Error("Link identity is unavailable");
        return context;
      });
      cleanup.push(() => {
        value.close();
        value.doc.destroy();
      });
      const host = document("base");
      expect(value.seed(early(host), 3)).toBe(true);
      expect(value.state()).toMatchObject({ status: "disconnected", typingAhead: true, binding });
      edit(value, " draft");
      expect(value.state()).toMatchObject({ typingAhead: true, pendingUpdates: 1 });
      const text = host.getText("sequence");
      text.insert(text.length, " remote");
      context = { kind: "link", publicPrincipalId: "public-ana" };
      const route = peer(value);
      await route.greet();
      expect(route.submissions()).toHaveLength(0);
      await route.initial(host, binding, 5);
      expect(value.state()).toMatchObject({ status: "live", typingAhead: false });
      expect(bodySequenceReading(value.doc)).toContain("draft");
      expect(bodySequenceReading(value.doc)).toContain("remote");
      const sent = await route.submitted();
      expect(sent.begin).toMatchObject({ authorContext: context });
      Y.applyUpdate(host, sent.bytes);
      expect(bodySequenceReading(host)).toBe(bodySequenceReading(value.doc));
      await route.ack(sent, 1, 6);
      expect(value.state().pendingUpdates).toBe(0);
    });
  });
  it("ignores late frames from a retired route", async () => {
    const { value, host, doc } = await live();
    host.route.disconnect();
    await host.route.settled();
    const second = peer(value, 2);
    await second.greet();
    await second.initial(doc);
    await host.route.receive(encodeLiveFrame({ kind: "close", reason: "route-fenced" }, 1024));
    expect(value.state()).toMatchObject({ status: "live", hostEpoch: 2 });
  });

  it.each(["deliveryId", "updateDigest"] as const)(
    "refuses an ACK with the wrong %s",
    async (field) => {
      const { value, host } = await live();
      edit(value, " draft");
      const item = await host.submitted();
      if (item.begin.purpose !== "submit-update") throw new Error("Expected submit.");
      // Bypass server validation to model a corrupt or malicious peer.
      await host.route.receive(
        encodeLiveFrame(
          {
            kind: "result",
            result: "success",
            ack: {
              deliveryId: item.begin.deliveryId,
              updateDigest: item.begin.digest,
              journalCursor: 1,
              acceptingHostEpoch: parseHostEpoch(1),
              localYDocSequence: 1,
              applicationReplayed: false,
              [field]: field === "deliveryId" ? "different" : "00".repeat(32),
            },
          },
          1024,
        ),
      );
      expect(value.state()).toMatchObject({
        status: "quarantined",
        reason: "invalid-frame",
        pendingUpdates: 1,
      });
    },
  );

  it("quarantines a sync cut that predates observed host application", async () => {
    const { value, host, doc } = await live();
    edit(value, " applied");
    const item = await host.submitted();
    Y.applyUpdate(doc, item.bytes);
    await host.ack(item, 1, 8);
    host.route.disconnect();
    await host.route.settled();
    const second = peer(value, 2);
    await second.greet();
    await second.initial(doc, binding, 7);
    expect(value.state()).toMatchObject({ status: "quarantined", reason: "stale-sync-cut" });
  });
  it("refuses an older host epoch", async () => {
    const value = provider(),
      host = peer(value, 2),
      doc = document("base");
    await host.greet();
    await host.initial(doc);
    host.route.disconnect();
    await host.route.settled();
    const old = peer(value, 1);
    await old.greet(false);
    expect(value.state()).toMatchObject({
      status: "quarantined",
      reason: "stale-host",
      hostEpoch: 2,
    });
  });
  it.each(["selectorPaths", "lineageClaimId", "currentPath", "restoreFenceGeneration"] as const)(
    "fences changed %s before any merge",
    async (field) => {
      const { value, host } = await live();
      host.route.disconnect();
      await host.route.settled();
      const old = bodySequenceReading(value.doc),
        second = peer(value, 2);
      await second.greet();
      const selected =
        field === "selectorPaths"
          ? { ...binding, selectorPaths: ["document.md", "other.md"] }
          : field === "lineageClaimId"
            ? { ...binding, lineageClaimId: "other" }
            : field === "restoreFenceGeneration"
              ? { ...binding, lineageClaimId: "other", restoreFenceGeneration: 1 }
              : { ...binding, currentPath: "other.md", selectorPaths: ["other.md"] };
      await second.initial(document("new document"), selected);
      expect(value.state()).toMatchObject({
        status: "quarantined",
        reason: field === "lineageClaimId" ? "lineage-replaced" : "binding-changed",
      });
      expect(value.replacement()).toEqual(field === "lineageClaimId" ? selected : null);
      expect(bodySequenceReading(value.doc)).toBe(old);
    },
  );
  it("refuses a sync payload that does not cover its claimed host vector", async () => {
    const value = provider(),
      host = peer(value),
      doc = document("missing");
    await host.greet();
    await host.until(() => host.transfers.some((item) => item.begin.purpose === "client-vector"));
    await host.transfer(
      "initial-sync",
      encodeLiveFrameSync(
        {
          binding,
          hostVector: Y.encodeStateVector(doc),
          missingStateUpdate: Y.encodeStateAsUpdate(provider().doc),
        },
        limits().frames.receive,
      ),
      0,
    );
    expect(value.state()).toMatchObject({ status: "quarantined", reason: "incomplete-sync" });
  });

  it("refuses a malformed Yjs update before applying it", async () => {
    const { value, host } = await live();
    const before = bodySequenceReading(value.doc);
    await host.transfer("applied-update", new Uint8Array([255]), 1);
    expect(value.state()).toMatchObject({ status: "quarantined", reason: "invalid-frame" });
    expect(bodySequenceReading(value.doc)).toBe(before);
  });
  it("says it holds unsent edits only while the host has not taken them", async () => {
    const { value, host } = await live();
    expect(value.state().unsent).toBe(false);
    edit(value, " draft");
    expect(value.state().unsent).toBe(true);
    await host.ack(await host.submitted(), 1);
    expect(value.state().unsent).toBe(false);
    // A route the host fenced stops the page, but nothing typed is lost.
    await host.send({ kind: "close", reason: "route-fenced" });
    expect(value.state()).toMatchObject({ status: "quarantined", unsent: false });
    value.close();
    expect(value.state()).toMatchObject({ status: "closed", unsent: false });
  });
  it("counts an edit it refused before queueing as unsent, through close", () => {
    const value = provider();
    edit(value, "typed before the page opened");
    expect(value.state()).toMatchObject({
      status: "quarantined",
      reason: "edit-while-unavailable",
      pendingUpdates: 0,
      unsent: true,
    });
    value.close();
    expect(value.state()).toMatchObject({ status: "closed", unsent: true });
  });
});

describe("a format-2 note in the browser provider", () => {
  const note = (markdown: string) => {
    const doc = markdownToYDoc(markdown);
    cleanup.push(() => doc.destroy());
    return doc;
  };
  const sequenceOf = (doc: Y.Doc) => doc.getText("sequence");
  /** The sequence index just after the first time `word` stands in the note. */
  const replace = (value: Provider, find: string, replacement: string) =>
    replaceLiveText(value.doc, find, replacement);

  it("declares the note's sequence and containers as it starts", () => {
    const value = provider();
    expect(value.doc.share.get("sequence")).toBeInstanceOf(Y.Text);
    expect(value.doc.share.get("containers")).toBeInstanceOf(Y.Map);
  });

  it("sends a replacement after its line's new boundary, and a refused replacement keeps the text", async () => {
    const doc = note("Second line.");
    doc.transact(() => sequenceOf(doc).insert(0, "First "));
    const checkpoint = Y.encodeStateAsUpdate(doc);
    const { value, host } = await live(provider(), doc);
    const copy = new Y.Doc({ gc: false });
    cleanup.push(() => copy.destroy());
    Y.applyUpdate(copy, checkpoint);
    replace(value, "First", "Opening");
    const boundary = await host.submitted();
    expect(liveEditRefusal(copy, boundary.bytes)).toBeUndefined();
    Y.applyUpdate(copy, boundary.bytes);
    Y.applyUpdate(doc, boundary.bytes);
    await host.ack(boundary, 1, 2);
    const sent = await host.submitted(2);
    if (sent.begin.purpose !== "submit-update") throw new Error("Expected a submit.");
    await host.send({
      kind: "result",
      result: "refused",
      deliveryId: sent.begin.deliveryId,
      updateDigest: sent.begin.digest,
      reason: "invalid-update",
    });
    expect(host.submissions()).toHaveLength(2);
    expect(Y.decodeUpdate(sent.bytes).ds.clients.size).toBeGreaterThan(0);
    expect(liveEditRefusal(copy, sent.bytes)).toBeUndefined();
    Y.applyUpdate(copy, sent.bytes);
    expect(yDocToMarkdown(copy)).toContain("Opening");
    expect(yDocToMarkdown(copy)).not.toContain("First");
    expect(yDocToMarkdown(doc)).toContain("First");
    expect(yDocToMarkdown(doc)).not.toContain("Opening");
    const verdict = createLiveMarkdownJournalValidator(WORKER_LIVE_VALIDATION_POLICY)({
      document: {
        workspaceId: "workspace",
        mainVersionId: "main",
        objectId: "object",
        lineageClaimId: createHash("sha256").update(checkpoint).digest("hex"),
      },
      currentPath: "notes/shared.md",
      checkpoint,
      suffix: [],
      candidate: Y.mergeUpdates([boundary.bytes, sent.bytes]),
    });
    expect(verdict).toMatchObject({ kind: "accepted" });
  });
});
