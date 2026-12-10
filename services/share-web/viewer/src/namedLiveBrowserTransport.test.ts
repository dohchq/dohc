import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import * as Y from "yjs";
import { markdownToYDoc } from "@dohc/ydoc-projection";
import { bodySequenceReading } from "@dohc/ydoc-projection/body-sequence-yjs";
import {
  createLiveFrameSession,
  encodeLiveFrameSync,
  type LiveFrame,
  type LiveFrameBegin,
} from "@dohc/live-session-contract/live-frame";
import { parseHostEpoch } from "@dohc/live-session-contract/host-control";
import type { LiveObjectBinding } from "@dohc/live-session-contract/live-object-binding";
import { editingOf } from "./NamedDocumentEditor";
import { memberDocument } from "./memberLive";
import {
  createNamedLiveBrowserTransport,
  type NamedLiveBrowserLimits,
  type NamedLiveSelection,
} from "@dohc/ydoc-projection/named-live-browser-transport";

const selection = {
  accountId: "reader",
  workspaceId: "named:grant",
  grantId: "grant",
  objectId: "document",
};
const binding: LiveObjectBinding = {
  workspaceId: "named:grant",
  mainVersionId: "main",
  objectId: "document",
  lineageClaimId: "lineage",
  currentPath: "document.md",
  selectorPaths: ["document.md"],
  restoreFenceGeneration: 0,
};
const limits = (): NamedLiveBrowserLimits => ({
  provider: {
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
  },
  maxHttpResponseBytes: 4096,
  maxSocketBufferedBytes: 16384,
  connectTimeoutMs: 2000,
  sendTimeoutMs: 500,
  drainPollMs: 10,
});
type Session = ReturnType<ReturnType<typeof createNamedLiveBrowserTransport>["select"]>;
const cleanup: (() => void)[] = [];
afterEach(() => {
  cleanup
    .splice(0)
    .reverse()
    .forEach((stop) => stop());
  vi.useRealTimers();
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
function waitState(value: Session, check: (state: ReturnType<Session["state"]>) => boolean) {
  if (check(value.state())) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const stop = value.subscribe((state) => {
      if (check(state)) {
        stop();
        resolve();
      }
    });
  });
}
class Socket extends EventTarget {
  readyState: WebSocket["readyState"] = 0;
  bufferedAmount = 0;
  protocol = "dohc-live-v1";
  extensions = "";
  binaryType: BinaryType = "blob";
  frames: Uint8Array[] = [];
  onSend?: (bytes: Uint8Array) => void;
  closed = 0;
  listenerCount = 0;
  override addEventListener(...args: Parameters<EventTarget["addEventListener"]>) {
    this.listenerCount++;
    super.addEventListener(...args);
  }
  override removeEventListener(...args: Parameters<EventTarget["removeEventListener"]>) {
    this.listenerCount--;
    super.removeEventListener(...args);
  }
  send(value: string | ArrayBufferLike | Blob | ArrayBufferView) {
    if (this.readyState !== 1 || !(value instanceof Uint8Array))
      throw new Error("Socket not writable.");
    this.frames.push(value.slice());
    this.onSend?.(value);
  }
  close() {
    this.closed++;
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  }
  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }
  message(value: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data: value }));
  }
}
function fixture(
  input = limits(),
  authorize?: Parameters<
    typeof createNamedLiveBrowserTransport<NamedLiveSelection>
  >[0]["authorize"],
  reopenOnLineage = false,
) {
  const sockets: Socket[] = [],
    requests: { path: string; init: RequestInit }[] = [],
    protocols: string[][] = [],
    urls: string[] = [];
  let account = "reader",
    sessionCount = 0,
    ticketCount = 0,
    sessionMs = 12 * 60 * 60_000;
  let intercept:
    | ((path: string, init: RequestInit) => Promise<Response> | Response | undefined)
    | undefined;
  const watchers = new Set<() => void>();
  const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    requests.push({ path, init: init! });
    const reply = intercept?.(path, init!);
    if (reply) return reply;
    if (path === "/api/account/session")
      return Response.json({ user: { id: account, name: "Reader" } });
    if (path === "/api/live/named-session")
      return Response.json({
        discriminator: (++sessionCount).toString().padStart(12, "0"),
        expiresAtMs: Date.now() + sessionMs,
      });
    if (path === "/api/live/named-ticket")
      return Response.json({
        token: Buffer.alloc(32, ++ticketCount).toString("hex"),
        expiresAtMs: Date.now() + 10_000,
      });
    if (path === "/api/live/named-documents")
      return Response.json({
        access: "edit",
        grantId: "grant",
        files: [{ objectId: "document", path: "document.md" }],
      });
    throw new Error("Unexpected request.");
  });
  const manager = createNamedLiveBrowserTransport<NamedLiveSelection>({
    publicOrigin: "https://share.example",
    limits: input,
    fetch: fetcher,
    reopenOnLineage,
    ...(authorize ? { authorize } : {}),
    openSocket(url, offered) {
      const socket = new Socket();
      sockets.push(socket);
      urls.push(url);
      protocols.push(offered);
      for (const watch of watchers) watch();
      return socket;
    },
  });
  cleanup.push(() => manager.close());
  function socketAt(index: number) {
    if (sockets[index]) return Promise.resolve(sockets[index]!);
    return new Promise<Socket>((resolve) => {
      const watch = () => {
        if (sockets[index]) {
          watchers.delete(watch);
          resolve(sockets[index]!);
        }
      };
      watchers.add(watch);
    });
  }
  const value = manager.select(selection);
  cleanup.push(() => value.doc.destroy());
  return {
    manager,
    value,
    sockets,
    requests,
    protocols,
    urls,
    fetcher,
    socketAt,
    account(id: string) {
      account = id;
    },
    issued: () => sessionCount,
    sessionLifetime(ms: number) {
      sessionMs = ms;
    },
    intercept(callback: typeof intercept) {
      intercept = callback;
    },
  };
}
type Transfer = { begin: LiveFrameBegin; bytes: Uint8Array };
function host(socket: Socket, value: Session, epoch = 1, policy = limits().provider.frames) {
  const server = createLiveFrameSession("server", policy),
    transfers: Transfer[] = [],
    frames: LiveFrame[] = [];
  cleanup.push(() => server.close());
  const watchers = new Set<() => void>();
  let vector: Uint8Array | undefined,
    transferId = 1;
  function receive(bytes: Uint8Array) {
    const lease = server.receive(bytes);
    try {
      frames.push(lease.value.frame);
      const transfer = lease.value.transfer?.value;
      if (transfer) {
        transfers.push({ begin: transfer.begin, bytes: transfer.bytes.slice() });
        if (transfer.begin.purpose === "client-vector") vector = transfer.bytes.slice();
      }
    } finally {
      lease.value.transfer?.release();
      lease.release();
    }
    for (const watch of watchers) watch();
  }
  socket.frames.forEach(receive);
  socket.onSend = receive;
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
  function send(frame: LiveFrame) {
    const lease = server.send(frame);
    try {
      socket.message(lease.value.slice().buffer);
    } finally {
      lease.release();
    }
  }
  const submissions = () => transfers.filter((row) => row.begin.purpose === "submit-update");
  return {
    send,
    frames,
    submissions,
    async greet() {
      await until(() => frames.some((frame) => frame.kind === "hello"));
      send({ kind: "welcome", hostEpoch: parseHostEpoch(epoch), receivePolicy: policy.receive });
      send({
        kind: "credit",
        grantedBytes: policy.maxQueuedBytes,
        grantedFrames: policy.maxQueuedFrames,
      });
      await until(() => vector !== undefined);
    },
    async initial(doc: Y.Doc, selected = binding, cursor = 0) {
      const bytes = encodeLiveFrameSync(
        {
          binding: selected,
          hostVector: Y.encodeStateVector(doc),
          missingStateUpdate: Y.encodeStateAsUpdate(doc, vector),
        },
        policy.receive,
      );
      const id = transferId++;
      send({
        kind: "begin",
        purpose: "initial-sync",
        transferId: id,
        totalBytes: bytes.length,
        digest: hash(bytes),
        appliedThroughJournalCursor: cursor,
      });
      for (let offset = 0; offset < bytes.length; offset += 900)
        send({
          kind: "chunk",
          transferId: id,
          offset,
          bytes: bytes.subarray(offset, offset + 900),
        });
      await waitState(value, (state) => ["live", "quarantined"].includes(state.status));
    },
    applied(bytes: Uint8Array, cursor: number) {
      const id = transferId++;
      send({
        kind: "begin",
        purpose: "applied-update",
        transferId: id,
        totalBytes: bytes.length,
        digest: hash(bytes),
        journalCursor: cursor,
      });
      for (let offset = 0; offset < bytes.length; offset += 900)
        send({
          kind: "chunk",
          transferId: id,
          offset,
          bytes: bytes.subarray(offset, offset + 900),
        });
    },
    async submitted(count = 1) {
      await until(() => submissions().length >= count);
      return submissions()[count - 1]!;
    },
    ack(item: Transfer, acceptingHostEpoch = epoch) {
      if (item.begin.purpose !== "submit-update") throw new Error("Expected submission.");
      send({
        kind: "result",
        result: "success",
        ack: {
          deliveryId: item.begin.deliveryId,
          updateDigest: item.begin.digest,
          journalCursor: 1,
          acceptingHostEpoch: parseHostEpoch(acceptingHostEpoch),
          localYDocSequence: 1,
          applicationReplayed: acceptingHostEpoch !== epoch,
        },
      });
    },
  };
}
function document(text: string) {
  const doc = markdownToYDoc(text);
  cleanup.push(() => doc.destroy());
  return doc;
}
function edit(value: Session, text: string) {
  return value.edit(() => {
    const content = value.doc.getText("sequence");
    content.insert(content.length, text);
  });
}
async function live(authorize?: Parameters<typeof fixture>[1], reopenOnLineage = false) {
  const f = fixture(limits(), authorize, reopenOnLineage),
    connecting = f.value.reconnect(),
    socket = await f.socketAt(0),
    peer = host(socket, f.value),
    doc = document("base");
  socket.open();
  await connecting;
  await peer.greet();
  await peer.initial(doc);
  return { ...f, socket, peer, doc };
}

describe("named browser transport", () => {
  it("authenticates, bootstraps, obtains one ticket, and separates socket writes from durable ACK", async () => {
    const f = await live();
    expect(f.requests.map((row) => row.path)).toEqual([
      "/api/account/session",
      "/api/live/named-session",
      "/api/live/named-ticket",
    ]);
    for (const { init } of f.requests)
      expect(init).toMatchObject({
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
      });
    expect(JSON.parse(f.requests[1]!.init.body as string)).toEqual({ grantId: "grant" });
    expect(JSON.parse(f.requests[2]!.init.body as string)).toEqual({
      discriminator: "000000000001",
      objectId: "document",
    });
    expect(f.urls).toEqual(["wss://share.example/api/live?session=000000000001"]);
    expect(f.protocols[0]).toEqual([
      "dohc-live-v1",
      `dohc-live-ticket.${Buffer.alloc(32, 1).toString("hex")}`,
    ]);
    expect(f.socket.binaryType).toBe("arraybuffer");
    expect(edit(f.value, " draft")).toBe(true);
    const submitted = await f.peer.submitted();
    expect(f.value.state()).toMatchObject({ status: "live", pendingUpdates: 1, lastApplied: null });
    f.peer.ack(submitted);
    await waitState(f.value, (state) => state.pendingUpdates === 0);
    expect(f.value.state().lastApplied).toMatchObject({ journalCursor: 1, localYDocSequence: 1 });
  });
  it("takes typing while it reconnects by itself, and sends it after the retried draft on a fresh ticket", async () => {
    const f = await live();
    edit(f.value, " draft");
    const first = await f.peer.submitted();
    Y.applyUpdate(f.doc, first.bytes);
    f.socket.close();
    expect(f.value.state()).toMatchObject({
      status: "disconnected",
      reason: "transport-closed",
      pendingUpdates: 1,
    });
    expect(edit(f.value, " offline")).toBe(true);
    const connecting = f.value.reconnect(),
      socket = await f.socketAt(1),
      peer = host(socket, f.value, 2);
    expect(edit(f.value, " opening")).toBe(true);
    socket.open();
    await connecting;
    await peer.greet();
    await peer.initial(f.doc, binding, 1);
    const retry = await peer.submitted();
    expect(retry.bytes).toEqual(first.bytes);
    expect(retry.begin).toMatchObject(first.begin);
    expect(f.protocols[1]).not.toEqual(f.protocols[0]);
    expect(f.urls[1]).not.toEqual(f.urls[0]);
    expect(f.value.state().pendingUpdates).toBe(2);
    peer.ack(retry, 1);
    const later = await peer.submitted(2);
    Y.applyUpdate(f.doc, later.bytes);
    peer.ack(later);
    await waitState(f.value, (state) => state.pendingUpdates === 0);
    expect(bodySequenceReading(f.doc)).toBe(bodySequenceReading(f.value.doc));
    expect(bodySequenceReading(f.value.doc)).toContain("base draft offline opening");
    expect(f.socket.listenerCount).toBe(0);
  });

  it("retires the connected socket and prevents stale events from changing a replacement document", async () => {
    const f = await live();
    edit(f.value, " retained");
    await f.peer.submitted();
    const next = f.manager.select({ ...selection, objectId: "other-document" });
    cleanup.push(() => next.doc.destroy());
    expect(f.socket.listenerCount).toBe(0);
    expect(f.socket.readyState).toBe(3);
    expect(f.value.state()).toMatchObject({ status: "closed", pendingUpdates: 1 });
    f.socket.message("late invalid message");
    expect(next.state()).toMatchObject({ status: "disconnected", binding: null });
    expect(next.doc.getText("sequence").length).toBe(0);
    expect(edit(f.value, " forbidden")).toBe(false);
    expect(bodySequenceReading(f.value.doc)).toContain("retained");
  });
  it("refuses a different signed-in account before bootstrap", async () => {
    const f = fixture();
    f.account("other");
    await f.value.reconnect();
    expect(f.value.state()).toMatchObject({ status: "refused", reason: "account-changed" });
    expect(f.requests).toHaveLength(1);
    expect(f.sockets).toHaveLength(0);
    f.value.disconnect();
    await f.value.reconnect();
    expect(f.requests).toHaveLength(1);
  });

  it("quarantines pending work if a reconnect observes a different account", async () => {
    const f = await live();
    edit(f.value, " draft");
    await f.peer.submitted();
    f.socket.close();
    f.account("other");
    await f.value.reconnect();
    expect(f.value.state()).toMatchObject({
      status: "quarantined",
      reason: "account-changed",
      pendingUpdates: 1,
    });
    expect(f.requests).toHaveLength(4);
    expect(f.sockets).toHaveLength(1);
  });
  it.each(["workspaceId", "objectId"] as const)(
    "refuses a wrong initial %s before applying its content",
    async (field) => {
      const f = fixture(),
        connecting = f.value.reconnect(),
        socket = await f.socketAt(0),
        peer = host(socket, f.value);
      socket.open();
      await connecting;
      await peer.greet();
      await peer.initial(document("WRONG CONTENT"), { ...binding, [field]: "wrong" });
      expect(f.value.state()).toMatchObject({ status: "quarantined", reason: "binding-changed" });
      expect(f.value.doc.getText("sequence").length).toBe(0);
      expect(socket.listenerCount).toBe(0);
    },
  );

  async function replaceLineage(reopenOnLineage = true) {
    const f = await live(undefined, reopenOnLineage);
    edit(f.value, " saved");
    f.peer.ack(await f.peer.submitted());
    await waitState(f.value, (state) => state.pendingUpdates === 0);
    const replaced = f.value.doc,
      successor = document("base saved"),
      next = { ...binding, lineageClaimId: "successor" };
    f.socket.close();
    const connecting = f.value.reconnect(),
      socket = await f.socketAt(1),
      peer = host(socket, f.value, 2);
    socket.open();
    await connecting;
    await peer.greet();
    return { ...f, replaced, successor, next, socket, peer };
  }
  it("reopens on a fresh document when the relay replaces the note's lineage, and the next edit lands there", async () => {
    const f = await replaceLineage(),
      old = editingOf(f.value, f.replaced);
    expect(old.canEdit()).toBe(true);
    const replacing = f.peer.initial(f.successor, f.next);
    const reopened = await f.socketAt(2),
      fresh = host(reopened, f.value, 2),
      late = document("LATE");
    expect(f.socket.listenerCount).toBe(0);
    expect(
      f.value.seed(
        encodeLiveFrameSync(
          {
            binding: f.next,
            hostVector: Y.encodeStateVector(late),
            missingStateUpdate: Y.encodeStateAsUpdate(late),
          },
          limits().provider.frames.receive,
        ),
        9,
      ),
    ).toBe(false);
    reopened.open();
    await fresh.greet();
    await fresh.initial(f.successor, f.next);
    await replacing;
    expect(f.value.state()).toMatchObject({ status: "live", binding: f.next, pendingUpdates: 0 });
    expect(f.value.doc).not.toBe(f.replaced);
    expect(bodySequenceReading(f.value.doc)).toBe(bodySequenceReading(f.successor));
    const refused = vi.fn();
    expect(old.canEdit()).toBe(false);
    expect(old.edit(refused)).toBe(false);
    expect(refused).not.toHaveBeenCalled();
    expect(edit(f.value, " more")).toBe(true);
    const submission = await fresh.submitted();
    Y.applyUpdate(f.successor, submission.bytes);
    expect(bodySequenceReading(f.successor)).toContain("base saved more");
    expect(f.peer.submissions()).toHaveLength(0);
  });

  it("rejects text frames and unnegotiated socket protocols", async () => {
    const f = fixture(),
      connecting = f.value.reconnect(),
      socket = await f.socketAt(0);
    socket.protocol = "";
    socket.open();
    await connecting;
    expect(f.value.state()).toMatchObject({
      status: "quarantined",
      reason: "invalid-socket-protocol",
    });
    expect(socket.frames).toHaveLength(0);
    const second = fixture(),
      starting = second.value.reconnect(),
      next = await second.socketAt(0);
    next.open();
    await starting;
    next.message("unbounded text");
    expect(second.value.state()).toMatchObject({
      status: "quarantined",
      reason: "invalid-socket-message",
    });
  });
  it("bounds an HTTP response before JSON parsing and closes a timed-out attempt", async () => {
    const f = fixture();
    let cancelled = false;
    f.intercept(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(4097));
            },
            cancel() {
              cancelled = true;
            },
          }),
          { headers: { "content-type": "application/json" } },
        ),
    );
    await f.value.reconnect();
    expect(cancelled).toBe(true);
    expect(f.sockets).toHaveLength(0);
    vi.useFakeTimers();
    const g = fixture(),
      entered = deferred<void>();
    g.intercept(() => {
      entered.resolve();
      return new Promise<Response>(() => {});
    });
    const connecting = g.value.reconnect();
    await entered.promise;
    await vi.advanceTimersByTimeAsync(2000);
    await connecting;
    expect(g.value.state()).toMatchObject({ status: "disconnected", reason: "connect-timeout" });
    expect(g.requests[0]!.init.signal?.aborted).toBe(true);
  });
});

// The desktop's editor has its own doc and applies its changes here through edit(), so its
// typing carries the editor's client, not the session's.

it("reconnects automatically with a fresh ticket and preserves the pending delivery", async () => {
  const f = await live();
  vi.useFakeTimers();
  edit(f.value, " draft");
  const first = await f.peer.submitted();
  Y.applyUpdate(f.doc, first.bytes);
  f.socket.close();
  expect(f.value.state().status).toBe("disconnected");
  await vi.advanceTimersByTimeAsync(249);
  expect(f.sockets).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  const socket = await f.socketAt(1),
    peer = host(socket, f.value, 2);
  socket.open();
  await peer.greet();
  await peer.initial(f.doc, binding, 1);
  const retry = await peer.submitted();
  expect(retry.bytes).toEqual(first.bytes);
  expect(retry.begin).toMatchObject(first.begin);
  expect(f.protocols[1]).not.toEqual(f.protocols[0]);
  peer.ack(retry, 1);
  await waitState(f.value, (state) => state.pendingUpdates === 0);
  expect(f.value.state().status).toBe("live");
});
// A link page's ticket answers 503 while the servers restart. The editor comes back by itself.

// A busy live host answers the ticket, then holds the socket until it has woken the file.

// A busy live host also holds the ticket until it has woken the file. Only that wait is the server's.

it("stops editing and automatic recovery after terminal admission refusal", async () => {
  const f = await live();
  vi.useFakeTimers();
  edit(f.value, " draft");
  const item = await f.peer.submitted();
  if (item.begin.purpose !== "submit-update") throw new Error("Expected submit");
  f.peer.send({
    kind: "result",
    result: "refused",
    deliveryId: item.begin.deliveryId,
    updateDigest: item.begin.digest,
    reason: "authority-refused",
  });
  await waitState(f.value, (state) => state.status === "quarantined");
  expect(edit(f.value, " blocked")).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(f.sockets).toHaveLength(1);
  expect(f.socket.listenerCount).toBe(0);
});

// A server restart is over in seconds, and the page must be trying when the server is back.

it("refuses an initial frame bound to another named grant before applying content", async () => {
  const f = fixture(),
    connecting = f.value.reconnect(),
    socket = await f.socketAt(0),
    peer = host(socket, f.value);
  socket.open();
  await connecting;
  await peer.greet();
  await peer.initial(document("OTHER GRANT CONTENT"), {
    ...binding,
    workspaceId: "named:other-grant",
  });
  expect(f.value.state()).toMatchObject({
    status: "quarantined",
    reason: "binding-changed",
    binding: null,
  });
  expect(f.value.doc.getText("sequence").length).toBe(0);
});
// A restarting or busy server answers an invited account's session and ticket requests with the
// same 404 as lost access. The page reads its invitation again to tell them apart.
it("keeps an invited editor trying while its invitation names the file, and stops once the owner removes access", async () => {
  const f = await live();
  vi.useFakeTimers();
  edit(f.value, " draft");
  const first = await f.peer.submitted();
  Y.applyUpdate(f.doc, first.bytes);
  let busy = true;
  f.intercept((path) =>
    busy && path === "/api/live/named-ticket" ? new Response(null, { status: 404 }) : undefined,
  );
  f.socket.close();
  await vi.advanceTimersByTimeAsync(250);
  expect(f.value.state()).toMatchObject({
    status: "disconnected",
    reason: "host-unavailable",
    pendingUpdates: 1,
  });
  await vi.advanceTimersByTimeAsync(500);
  expect(f.value.state()).toMatchObject({ reason: "host-unavailable" });
  expect(f.requests.filter(({ path }) => path === "/api/live/named-documents")).toHaveLength(2);
  busy = false;
  await vi.advanceTimersByTimeAsync(1_000);
  const socket = await f.socketAt(1),
    peer = host(socket, f.value, 2);
  socket.open();
  await peer.greet();
  await peer.initial(f.doc, binding, 1);
  const retry = await peer.submitted();
  expect(retry.bytes).toEqual(first.bytes);
  peer.ack(retry, 1);
  await waitState(f.value, (state) => state.pendingUpdates === 0);
  expect(f.value.state().status).toBe("live");

  f.intercept((path) =>
    path === "/api/live/named-ticket"
      ? new Response(null, { status: 404 })
      : path === "/api/live/named-documents"
        ? Response.json(
            { ok: false, code: "share_access_removed", error: "The owner removed your access." },
            { status: 404 },
          )
        : undefined,
  );
  socket.close();
  await vi.advanceTimersByTimeAsync(250);
  expect(f.value.state()).toMatchObject({ status: "disconnected", reason: "access-removed" });
  const asked = f.requests.length;
  await vi.advanceTimersByTimeAsync(20_000);
  expect(f.requests).toHaveLength(asked);
  expect(vi.getTimerCount()).toBe(0);
});

describe("a retrying page keeps its session", () => {
  // Try again can start at any point while the attempt it replaces reads the account.

  it("asks for a new session once the page's session has expired", async () => {
    const f = fixture();
    f.sessionLifetime(60_000);
    const connecting = f.value.reconnect(),
      first = await f.socketAt(0),
      peer = host(first, f.value),
      doc = document("base");
    first.open();
    await connecting;
    await peer.greet();
    await peer.initial(doc);
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(60_000);
    first.close();
    await vi.advanceTimersByTimeAsync(250);
    await f.socketAt(1);
    expect(f.issued()).toBe(2);
  });

  // The provider can end a live route itself. The five minutes start when the file was last open.
});

it("opens the owner's page live on the binding the relay's owner socket sends, and takes an edit", async () => {
  const lineageClaimId = "c".repeat(64),
    sockets: Socket[] = [],
    urls: string[] = [];
  vi.stubGlobal("location", { origin: "https://share.example", host: "share.example" });
  vi.stubGlobal(
    "WebSocket",
    class extends Socket {
      constructor(url: string) {
        super();
        sockets.push(this);
        urls.push(url);
      }
    },
  );
  cleanup.push(() => vi.unstubAllGlobals());
  const opened = memberDocument({
    target: { workspaceId: "ws-1" },
    path: "document.md",
    accountId: "owner",
    admission: {
      kind: "owner",
      objectId: "document",
      lineageClaimId,
      token: "ab".repeat(32),
      limits: limits(),
    },
    onRefused: () => undefined,
  });
  cleanup.push(() => opened.close());
  const connecting = opened.session.reconnect();
  await vi.waitFor(() => expect(sockets).toHaveLength(1));
  const socket = sockets[0]!,
    peer = host(socket, opened.session);
  socket.open();
  await connecting;
  await peer.greet();
  // The owner's socket sends the page's own workspace, as it does to the owner's phone.
  await peer.initial(document("base"), { ...binding, workspaceId: "ws-1" });
  expect(urls).toEqual([
    `wss://share.example/api/live/owner?workspaceId=ws-1&objectId=document&lineageClaimId=${lineageClaimId}`,
  ]);
  expect(opened.session.state()).toMatchObject({ status: "live", reason: null });
  expect(edit(opened.session, " draft")).toBe(true);
  await peer.submitted();
});

it("stops on a socket the server closed because the note is in the old format, and never reconnects by itself", async () => {
  vi.useFakeTimers();
  const f = fixture(),
    connecting = f.value.reconnect(),
    socket = await f.socketAt(0);
  socket.open();
  await connecting;
  const event = new Event("close");
  Object.assign(event, { code: 1013, reason: "note_format_old" });
  socket.dispatchEvent(event);
  expect(f.value.state()).toMatchObject({ status: "disconnected", reason: "note-format-old" });
  expect(socket.listenerCount).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});
