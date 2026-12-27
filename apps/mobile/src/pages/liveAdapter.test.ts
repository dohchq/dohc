import { createHash } from "node:crypto";
import { parseHostEpoch } from "@dohc/live-session-contract/host-control";
import {
  createLiveFrameSession,
  encodeLiveFrame,
  encodeLiveFrameSync,
  type LiveFrame,
  type LiveFrameBegin,
  type LiveFrameSessionPolicy,
} from "@dohc/live-session-contract/live-frame";
import type { LiveObjectBinding } from "@dohc/live-session-contract/live-object-binding";
import { markdownToYDoc, yDocToMarkdown } from "@dohc/ydoc-projection";
import { NAMED_LIVE_REMOTE } from "@dohc/ydoc-projection/named-live-provider";
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { createLiveAdapter, type LiveProvider } from "../../editor/liveAdapter";
import { fromBase64, outgoing, toBase64, type FromPage, type ToPage } from "./liveBridge";
import { liveLimits, liveServer, ready } from "./liveFixtures";
import { createPageLive } from "./pageLive";
import { createPageReconnect } from "./usePageReconnect";

// The page's side of a live connection (editor/liveAdapter.ts), run against the relay's side of the protocol through
// the bridge, as the app passes it.

const binding: LiveObjectBinding = {
  workspaceId: "ws-1",
  mainVersionId: "main",
  objectId: "obj-1",
  lineageClaimId: "claim-1",
  currentPath: "plan.md",
  selectorPaths: ["plan.md"],
  restoreFenceGeneration: 0,
};
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

const document = (text: string) => markdownToYDoc(text);

/** The relay's side of one connection. `deliver` carries its bytes to the page. */
function relaySide(
  policy: LiveFrameSessionPolicy,
  provider: () => LiveProvider,
  epoch: number,
  deliver: (bytes: Uint8Array) => void,
) {
  const relay = createLiveFrameSession("server", policy);
  const frames: LiveFrame[] = [];
  const submissions: { begin: LiveFrameBegin; bytes: Uint8Array }[] = [];
  let vector: Uint8Array | undefined;
  let transfers = 0;
  const send = (frame: LiveFrame) => {
    const lease = relay.send(frame);
    deliver(lease.value);
    lease.release();
  };
  return {
    frames,
    submissions,
    receive(bytes: Uint8Array) {
      const received = relay.receive(bytes);
      frames.push(received.value.frame);
      const transfer = received.value.transfer?.value;
      if (transfer?.begin.purpose === "client-vector") vector = transfer.bytes.slice();
      if (transfer?.begin.purpose === "submit-update")
        submissions.push({ begin: transfer.begin, bytes: transfer.bytes.slice() });
      received.value.transfer?.release();
      received.release();
    },
    async sync(doc: Y.Doc, selected = binding) {
      await vi.waitFor(() => expect(frames.some((frame) => frame.kind === "credit")).toBe(true));
      send({ kind: "welcome", hostEpoch: parseHostEpoch(epoch), receivePolicy: policy.receive });
      send({
        kind: "credit",
        grantedBytes: policy.maxQueuedBytes,
        grantedFrames: policy.maxQueuedFrames,
      });
      await vi.waitFor(() => expect(vector).toBeDefined());
      const bytes = encodeLiveFrameSync(
        {
          binding: selected,
          hostVector: Y.encodeStateVector(doc),
          missingStateUpdate: Y.encodeStateAsUpdate(doc, vector),
        },
        policy.receive,
      );
      const transferId = ++transfers;
      send({
        kind: "begin",
        purpose: "initial-sync",
        transferId,
        totalBytes: bytes.length,
        digest: hash(bytes),
        appliedThroughJournalCursor: 0,
      } as LiveFrameBegin);
      for (let offset = 0; offset < bytes.length; offset += 900)
        send({ kind: "chunk", transferId, offset, bytes: bytes.subarray(offset, offset + 900) });
      await vi.waitFor(() => expect(["live", "quarantined"]).toContain(provider().state().status));
    },
    /** The relay can't say yet whether the edit is applied, so the page sends it again. */
    pending(item: { begin: LiveFrameBegin }) {
      if (item.begin.purpose !== "submit-update") throw new Error("Expected a submitted update.");
      send({
        kind: "result",
        result: "retry",
        deliveryId: item.begin.deliveryId,
        updateDigest: item.begin.digest,
        reason: "application-pending",
      });
    },
    ack(item: { begin: LiveFrameBegin }) {
      if (item.begin.purpose !== "submit-update") throw new Error("Expected a submitted update.");
      send({
        kind: "result",
        result: "success",
        ack: {
          deliveryId: item.begin.deliveryId,
          updateDigest: item.begin.digest,
          journalCursor: 1,
          acceptingHostEpoch: parseHostEpoch(epoch),
          localYDocSequence: 1,
          applicationReplayed: false,
        },
      });
    },
  };
}

/** The page, and the app and relay behind each connection the app opens to it. */
function page() {
  const limits = liveLimits();
  const policy = limits.provider.frames;
  const posted: FromPage[] = [];
  let hear = (_message: FromPage) => {};
  const adapter = createLiveAdapter({
    // The web view's messages reach the app after the page's own work, as the bridge delivers them.
    post: (message) => {
      posted.push(message);
      queueMicrotask(() => hear(message));
    },
    changed: () => undefined,
  });
  let gen = 0;
  const provider = () => adapter.provider()!;

  function connect(epoch = 1) {
    const toPage = outgoing<ToPage>(++gen, adapter.receive);
    const mine = gen;
    const relay = relaySide(policy, provider, epoch, (bytes) =>
      toPage({ type: "frame", data: toBase64(bytes) }),
    );
    hear = (message) => {
      if (message.gen !== mine || message.type !== "frame") return;
      relay.receive(fromBase64(message.data));
      toPage({ type: "sent" });
    };
    toPage({
      type: "connect",
      limits,
      workspaceId: "ws-1",
      objectId: "obj-1",
      accountId: "user-1",
    });

    return {
      ...relay,
      toPage,
      /** The socket ended: the app tells the page. */
      lose() {
        toPage({ type: "lost" });
      },
    };
  }
  const sentOn = (on: number) => posted.filter((message) => message.gen === on);
  const reported = (on: number) =>
    sentOn(on)
      .filter((message) => message.type === "state")
      .at(-1);
  return { adapter, provider, posted, sentOn, reported, connect };
}

function type(provider: { doc: Y.Doc }, text: string) {
  const sequence = provider.doc.getText("sequence");
  sequence.insert(sequence.length, text, {});
}

/** Lets the page finish what it started: the provider's receive work and its sends. */
const settled = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("the page's live connection", () => {
  it("keeps typing still crossing the bridge when a file change stops editing", async () => {
    const server = liveServer(ready());
    const delayed: FromPage[] = [];
    let delay = false;
    const adapter = createLiveAdapter({
      post: (message) => {
        if (delay) delayed.push(message);
        else queueMicrotask(() => live.receive(message));
      },
      changed: () => undefined,
    });
    const live = createPageLive({
      client: server.client,
      workspaceId: "ws-1",
      accountId: "user-1",
      path: "plan.md",
      post: adapter.receive,
    });
    live.start();
    await vi.waitFor(() => expect(server.sockets).toHaveLength(1));
    const socket = server.latest();
    const provider = () => adapter.provider()!;
    const relay = relaySide(liveLimits().provider.frames, provider, 1, (bytes) =>
      socket.frame(...bytes),
    );
    socket.send = (data) => relay.receive(new Uint8Array(data));
    socket.open();
    await relay.sync(document("base"));
    await settled();
    delay = true;
    type(provider(), " typed");
    await settled();
    expect(live.state()).toMatchObject({ phase: "open", unsent: false });
    const stopped = live.stopEditing();
    expect(live.state().confirming).toBe(true);
    for (const message of delayed) live.receive(message);
    expect(await stopped).toBe(false);
    expect(live.state()).toMatchObject({ confirming: false, unsent: true });
    expect(yDocToMarkdown(provider().doc)).toContain("base typed");
    await live.end();
  });

  it("never seeds the provider: it is empty and takes nothing ahead until the relay's sync", async () => {
    const t = page();
    const app = t.connect();
    expect(t.provider().doc.store.clients.size).toBe(0);
    expect(t.provider().state()).toMatchObject({ status: "connecting", typingAhead: false });
    const doc = document("from the relay");
    await app.sync(doc);
    expect(yDocToMarkdown(t.provider().doc)).toBe(yDocToMarkdown(doc));
    expect(t.reported(1)).toMatchObject({ facts: { status: "live", pendingUpdates: 0 } });
  });

  it("keeps a waiting update's ID through a lost connection, and sends it again on the next", async () => {
    const t = page();
    const first = t.connect();
    const doc = document("base");
    await first.sync(doc);
    type(t.provider(), " typed");
    await vi.waitFor(() => expect(first.submissions).toHaveLength(1));
    const sent = first.submissions[0]!.begin as Extract<
      LiveFrameBegin,
      { purpose: "submit-update" }
    >;
    expect(sent.authorContext).toEqual({ kind: "account", accountId: "user-1" });

    first.lose();
    await settled();
    expect(t.provider().state()).toMatchObject({ status: "disconnected", pendingUpdates: 1 });
    expect(t.reported(1)).toMatchObject({ facts: { pendingUpdates: 1, unsent: true } });

    const second = t.connect(2);
    await second.sync(doc);
    await vi.waitFor(() => expect(second.submissions).toHaveLength(1));
    expect(second.submissions[0]!.begin).toMatchObject({ deliveryId: sent.deliveryId });
    second.ack(second.submissions[0]!);
    await vi.waitFor(() => expect(t.provider().state().pendingUpdates).toBe(0));
    expect(t.reported(2)).toMatchObject({
      facts: { status: "live", pendingUpdates: 0, unsent: false },
    });
  });

  it("takes what it missed while disconnected before it is live again, so the editor never marks it as arriving", async () => {
    const live = page(),
      doc = document("Shared line.\n");
    await live.connect().sync(doc);
    const statuses: string[] = [];
    live.provider().doc.on("beforeTransaction", ({ origin }) => {
      if (origin === NAMED_LIVE_REMOTE) statuses.push(live.provider().state().status);
    });
    doc.getText("sequence").insert(doc.getText("sequence").length, " Changed meanwhile.");
    await live.connect(2).sync(doc);
    expect(yDocToMarkdown(live.provider().doc)).toContain("Changed meanwhile.");
    expect(statuses).toEqual(["syncing"]);
  });

  it("never reconnects a quarantined provider", async () => {
    const t = page();
    const first = t.connect();
    await first.sync(document("base"));
    first.toPage({
      type: "frame",
      data: toBase64(encodeLiveFrame({ kind: "close", reason: "route-fenced" }, 1024)),
    });
    await vi.waitFor(() => expect(t.provider().state().status).toBe("quarantined"));
    expect(t.sentOn(1).map((message) => message.type)).toContain("close");

    t.connect();
    await settled();
    expect(t.sentOn(2)).toEqual([
      expect.objectContaining({
        type: "state",
        facts: expect.objectContaining({ status: "quarantined" }),
      }),
      expect.objectContaining({ type: "close" }),
    ]);
  });

  const successor = { ...binding, lineageClaimId: "claim-2" };
  async function replaced(t: ReturnType<typeof page>) {
    const first = t.connect();
    await first.sync(document("base"));
    first.lose();
    await settled();
    const old = t.provider();
    await t.connect(2).sync(document("base"), successor);
    expect(old.state()).toMatchObject({ status: "quarantined", reason: "lineage-replaced" });
    return old;
  }

  it("opens a fresh provider and document on the note's new lineage when nothing is unsent, and goes live", async () => {
    const t = page();
    const old = await replaced(t);
    expect(t.reported(2)).toMatchObject({
      facts: { status: "quarantined", reason: "lineage-replaced", unsent: false },
    });
    const third = t.connect(3);
    const doc = document("converted");
    await third.sync(doc, successor);
    expect(t.provider()).not.toBe(old);
    expect(t.provider().doc).not.toBe(old.doc);
    expect(old.state().status).toBe("closed");
    expect(t.provider().state()).toMatchObject({ status: "live", binding: successor });
    expect(yDocToMarkdown(t.provider().doc)).toBe(yDocToMarkdown(doc));
    expect(t.reported(3)).toMatchObject({ facts: { status: "live", unsent: false } });
    type(t.provider(), " more");
    await vi.waitFor(() => expect(third.submissions).toHaveLength(1));
  });

  it("lets no earlier connection's message change the current one, and closes on a gap", async () => {
    const t = page();
    const first = t.connect();
    first.lose();
    await settled();
    const second = t.connect();
    const doc = document("base");
    const before = t.posted.length;
    // An earlier open's lost and frame, and a later open's message that isn't its connect.
    first.lose();
    first.toPage({ type: "frame", data: toBase64(new Uint8Array([1])) });
    t.adapter.receive({ kind: "live", gen: 9, seq: 2, type: "lost" });
    await settled();
    expect(t.posted.slice(before).filter((message) => message.gen !== 2)).toEqual([]);
    await second.sync(doc);
    // A message out of order ends the connection, and the provider keeps its edits.
    t.adapter.receive({ kind: "live", gen: 2, seq: 99, type: "sent" });
    await settled();
    expect(t.provider().state().status).toBe("disconnected");
    expect(t.sentOn(2).at(-1)).toMatchObject({ type: "close" });
  });

  it("syncs edits and undo/redo", async () => {
    const t = page();
    const app = t.connect();
    const doc = document("start");
    await app.sync(doc);
    expect(t.provider().state()).toMatchObject({ status: "live", pendingUpdates: 0 });

    const undo = new Y.UndoManager(t.provider().doc.getText("sequence"), { captureTimeout: 0 });
    const body = { toString: () => yDocToMarkdown(t.provider().doc) };
    type(t.provider(), " + more");
    await vi.waitFor(() => expect(app.submissions).toHaveLength(1));
    app.ack(app.submissions[0]!);
    await vi.waitFor(() => expect(t.provider().state().pendingUpdates).toBe(0));
    expect(body.toString()).toContain("start + more");

    undo.undo();
    await vi.waitFor(() => expect(app.submissions).toHaveLength(2));
    app.ack(app.submissions[1]!);
    await vi.waitFor(() => expect(t.provider().state().pendingUpdates).toBe(0));
    expect(body.toString()).not.toContain("+ more");

    undo.redo();
    await vi.waitFor(() => expect(app.submissions).toHaveLength(3));
    app.ack(app.submissions[2]!);
    await vi.waitFor(() => expect(t.provider().state().pendingUpdates).toBe(0));
    expect(body.toString()).toContain("start + more");
  });

  it.each([
    ["drops at once", 0, 1],
    ["drops after a while", 12_000, 1],
    ["asks for the edit again, then drops", 12_000, 2],
  ])("stops with sends to spare for Try again when the relay %s", async (_what, after, each) => {
    // As many sends as a server allows one edit (selfHostLiveProfile.ts).
    const limits = liveLimits();
    const allowed = { ...limits, provider: { ...limits.provider, maxDeliveryAttempts: 8 } };
    const server = liveServer(ready(allowed));
    const adapter = createLiveAdapter({
      post: (message) => queueMicrotask(() => live.receive(message)),
      changed: () => undefined,
    });
    const live = createPageLive({
      client: server.client,
      workspaceId: "ws-1",
      accountId: "user-1",
      path: "plan.md",
      post: adapter.receive,
    });
    const provider = () => adapter.provider()!;
    const doc = document("base");
    let connections = 0;
    /** The relay takes the next connection and brings the page live. */
    async function accept() {
      const socket = server.sockets[connections++]!.socket;
      const relay = relaySide(limits.provider.frames, provider, connections, (bytes) =>
        socket.frame(...bytes),
      );
      socket.send = (data) => relay.receive(new Uint8Array(data));
      socket.open();
      await relay.sync(doc);
      return { relay, socket };
    }
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const reconnect = createPageReconnect(live);
    const end = reconnect.start();
    try {
      reconnect.front(true);
      live.start();
      await vi.waitFor(() => expect(server.sockets).toHaveLength(1));
      let on = await accept();
      await vi.advanceTimersByTimeAsync(60_000);
      type(provider(), " typed");
      const sends: unknown[] = [];
      while (true) {
        await vi.waitFor(() => expect(on.relay.submissions).toHaveLength(1));
        if (each === 2) {
          on.relay.pending(on.relay.submissions[0]!);
          await vi.waitFor(() => expect(on.relay.submissions).toHaveLength(2));
        }
        for (const { begin } of on.relay.submissions)
          sends.push(begin.purpose === "submit-update" && begin.deliveryId);
        // It drops before the relay confirms the edit.
        await vi.advanceTimersByTimeAsync(after);
        on.socket.close();
        for (let s = 0; s < 60 && server.sockets.length === connections; s++)
          await vi.advanceTimersByTimeAsync(1_000);
        if (server.sockets.length === connections) break;
        on = await accept();
      }
      expect(sends).toEqual(Array(3 * each).fill(sends[0]));
      expect(live.state()).toMatchObject({ phase: "lost", reason: "connection", unsent: true });
      expect(provider().state()).toMatchObject({ status: "disconnected", pendingUpdates: 1 });

      reconnect.tryAgain();
      await vi.waitFor(() => expect(server.sockets).toHaveLength(4));
      on = await accept();
      await vi.waitFor(() => expect(on.relay.submissions).toHaveLength(1));
      expect(on.relay.submissions[0]!.begin).toMatchObject({ deliveryId: sends[0] });
      on.relay.ack(on.relay.submissions[0]!);
      await vi.waitFor(() => expect(live.state()).toMatchObject({ phase: "open", unsent: false }));
      expect(yDocToMarkdown(provider().doc)).toContain("base typed");
    } finally {
      end();
      await live.end();
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });
});
