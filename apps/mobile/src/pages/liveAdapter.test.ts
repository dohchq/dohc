import { createHash } from "node:crypto";
import { parseHostEpoch } from "@dohc/live-session-contract/host-control";
import {
  createLiveFrameSession,
  encodeLiveFrame,
  encodeLiveFrameSync,
  type LiveFrame,
  type LiveFrameBegin,
} from "@dohc/live-session-contract/live-frame";
import type { LiveObjectBinding } from "@dohc/live-session-contract/live-object-binding";
import { markdownToYDoc, yDocToMarkdown } from "@dohc/ydoc-projection";
import { frontmatterMapValues, patchFrontmatter } from "@dohc/ydoc-projection/frontmatter-map";
import {
  createLiveMarkdownJournalValidator,
  WORKER_LIVE_VALIDATION_POLICY,
} from "@dohc/ydoc-projection/live-journal-validation";
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { createLiveAdapter, type LiveProvider } from "../../editor/liveAdapter";
import {
  fromBase64,
  outgoing,
  toBase64,
  type FromPage,
  type LiveFacts,
  type ToPage,
} from "./liveBridge";
import { liveLimits } from "./liveFixtures";

// A test can hand the page a provider it drives by hand; every other test runs the real one.
const providers = vi.hoisted(() => ({ next: null as null | (() => LiveProvider) }));
vi.mock("@dohc/ydoc-projection/named-live-provider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@dohc/ydoc-projection/named-live-provider")>();
  return {
    ...actual,
    createNamedLiveProvider: (...args: Parameters<typeof actual.createNamedLiveProvider>) => {
      const make = providers.next;
      providers.next = null;
      return make ? make() : actual.createNamedLiveProvider(...args);
    },
  };
});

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

/** The page, and the app and relay behind each connection the app opens to it. */
function page(limits = liveLimits()) {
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

  function connect(epoch = 1, workspaceId = "ws-1") {
    const relay = createLiveFrameSession("server", policy);
    const toPage = outgoing<ToPage>(++gen, adapter.receive);
    const mine = gen;
    const frames: LiveFrame[] = [];
    const submissions: { begin: LiveFrameBegin; bytes: Uint8Array }[] = [];
    let vector: Uint8Array | undefined;
    let transfers = 0;
    hear = (message) => {
      if (message.gen !== mine || message.type !== "frame") return;
      const received = relay.receive(fromBase64(message.data));
      frames.push(received.value.frame);
      const transfer = received.value.transfer?.value;
      if (transfer?.begin.purpose === "client-vector") vector = transfer.bytes.slice();
      if (transfer?.begin.purpose === "submit-update")
        submissions.push({ begin: transfer.begin, bytes: transfer.bytes.slice() });
      received.value.transfer?.release();
      received.release();
      toPage({ type: "sent" });
    };
    const send = (frame: LiveFrame) => {
      const lease = relay.send(frame);
      toPage({ type: "frame", data: toBase64(lease.value) });
      lease.release();
    };
    toPage({ type: "connect", limits, workspaceId, objectId: "obj-1" });

    return {
      toPage,
      frames,
      submissions,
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
        await vi.waitFor(() =>
          expect(["live", "quarantined"]).toContain(provider().state().status),
        );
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
  async function replaced(t: ReturnType<typeof page>, typed = "") {
    const first = t.connect();
    await first.sync(document("base"));
    if (typed) {
      type(t.provider(), typed);
      await vi.waitFor(() => expect(first.submissions).toHaveLength(1));
    }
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

  it("stays stopped on the note's new lineage while typing is unsent, and says so", async () => {
    const t = page();
    const old = await replaced(t, " typed");
    expect(t.reported(2)).toMatchObject({
      facts: { status: "quarantined", reason: "lineage-replaced", unsent: true },
    });
    t.connect(3);
    await settled();
    expect(t.provider()).toBe(old);
    expect(t.sentOn(3)).toEqual([
      expect.objectContaining({
        type: "state",
        facts: expect.objectContaining({ status: "quarantined", unsent: true }),
      }),
      expect.objectContaining({ type: "close" }),
    ]);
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

  it("submits live patchFrontmatter updates passing live journal validation and fires observeDeep on remote updates", async () => {
    const t = page();
    const app = t.connect();
    const base = markdownToYDoc("---\nStatus: Todo\n---\nbody\n");
    await app.sync(base);

    const observed: Array<Record<string, unknown>> = [];
    const frontmatter = t.provider().doc.getMap("frontmatter");
    frontmatter.observeDeep(() => observed.push(frontmatterMapValues(frontmatter)));

    const checkpoint = Y.encodeStateAsUpdate(t.provider().doc);
    patchFrontmatter(t.provider().doc, new Map<string, unknown>([["Status", "Done"]]));
    await vi.waitFor(() => expect(app.submissions.length).toBe(1));
    expect(observed.at(-1)).toMatchObject({ Status: "Done" });

    const validate = createLiveMarkdownJournalValidator(WORKER_LIVE_VALIDATION_POLICY);
    const verdict = validate({
      document: {
        workspaceId: binding.workspaceId,
        mainVersionId: binding.mainVersionId,
        objectId: binding.objectId,
        lineageClaimId: binding.lineageClaimId,
      },
      checkpoint,
      suffix: [],
      candidate: app.submissions[0]!.bytes,
      currentPath: binding.currentPath,
    });
    expect(verdict.kind).toBe("accepted");
  });

  it("syncs edits and undo/redo for a joined member bound to named:<grantId>", async () => {
    const t = page();
    const memberWorkspaceId = "named:grant-42";
    const app = t.connect(1, memberWorkspaceId);
    const doc = document("shared start");
    await app.sync(doc, {
      ...binding,
      workspaceId: memberWorkspaceId,
      currentPath: "shared/plan.md",
      selectorPaths: ["shared/plan.md"],
    });
    expect(t.provider().state()).toMatchObject({ status: "live", pendingUpdates: 0 });

    const undo = new Y.UndoManager(t.provider().doc.getText("sequence"), { captureTimeout: 0 });
    const body = { toString: () => yDocToMarkdown(t.provider().doc) };
    type(t.provider(), " + member");
    await vi.waitFor(() => expect(app.submissions).toHaveLength(1));
    app.ack(app.submissions[0]!);
    await vi.waitFor(() => expect(t.provider().state().pendingUpdates).toBe(0));
    expect(body.toString()).toContain("shared start + member");

    undo.undo();
    await vi.waitFor(() => expect(app.submissions).toHaveLength(2));
    app.ack(app.submissions[1]!);
    await vi.waitFor(() => expect(t.provider().state().pendingUpdates).toBe(0));
    expect(body.toString()).not.toContain("+ member");

    undo.redo();
    await vi.waitFor(() => expect(app.submissions).toHaveLength(3));
    app.ack(app.submissions[2]!);
    await vi.waitFor(() => expect(t.provider().state().pendingUpdates).toBe(0));
    expect(body.toString()).toContain("shared start + member");
  });
});

/** A provider whose state the test sets, and whose listeners it wakes. */
function handProvider() {
  type State = Pick<ReturnType<LiveProvider["state"]>, "status" | "reason" | "pendingUpdates">;
  let state: State = { status: "connecting", reason: null, pendingUpdates: 0 };
  // Edits refused before the queue, as the provider keeps them.
  let refused = false;
  const current = () => ({ ...state, unsent: state.pendingUpdates > 0 || refused });
  const listeners = new Set<() => void>();
  const made = {
    doc: new Y.Doc(),
    state: current,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    connect() {
      if (state.status === "quarantined" || state.status === "closed")
        throw new Error("The provider cannot reconnect.");
      return { receive: async () => undefined, disconnect: () => undefined };
    },
    close: () => undefined,
    replacement: () => null,
    unsentText: () => (current().unsent ? { text: "typed" } : null),
  };
  const wake = () => {
    for (const listener of listeners) listener();
  };
  return {
    provider: made as unknown as LiveProvider,
    set(next: Partial<State>) {
      state = { ...state, ...next };
      wake();
    },
    holdUnsentText() {
      refused = true;
      wake();
    },
  };
}

describe("the page's reports to the app", () => {
  function reports() {
    const hand = handProvider();
    providers.next = () => hand.provider;
    const posted: FromPage[] = [];
    const adapter = createLiveAdapter({
      post: (message) => posted.push(message),
      changed: () => undefined,
    });
    const connect = (gen: number) =>
      outgoing<ToPage>(
        gen,
        adapter.receive,
      )({
        type: "connect",
        limits: liveLimits(),
        workspaceId: "ws-1",
        objectId: "obj-1",
      });
    const states = (gen: number) =>
      posted.flatMap((message) =>
        message.gen === gen && message.type === "state" ? [message.facts] : [],
      );
    return { hand, posted, connect, states };
  }
  const reported = (
    status: LiveFacts["status"],
    pendingUpdates: number,
    unsent = pendingUpdates > 0,
    reason: string | null = null,
  ): LiveFacts => ({ status, reason, pendingUpdates, unsent });

  it("reports every change of status, reason and unsent text, with the waiting count as it is", () => {
    const t = reports();
    t.connect(1);
    t.hand.set({ status: "live", pendingUpdates: 3 });
    t.hand.set({ status: "disconnected", reason: "transport-closed" });
    t.hand.set({ pendingUpdates: 2 });
    t.hand.set({ status: "quarantined", reason: "lineage-replaced", pendingUpdates: 0 });
    t.hand.holdUnsentText();
    t.hand.holdUnsentText();
    expect(t.states(1)).toEqual([
      reported("live", 3),
      reported("disconnected", 3, true, "transport-closed"),
      reported("quarantined", 0, false, "lineage-replaced"),
      reported("quarantined", 0, true, "lineage-replaced"),
    ]);
  });
});
