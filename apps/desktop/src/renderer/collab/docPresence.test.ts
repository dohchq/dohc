import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from "y-protocols/awareness";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import * as Y from "yjs";
import { bindDocPresence, joinNotePresence, notePaneAwareness } from "./docPresence";
import {
  resolvePeerDisplayName,
  type PresencePeer,
  type PresenceSnapshot,
  type PresenceTransport,
} from "./presenceChannel";

const lastNames = (onPeers: Mock) =>
  (onPeers.mock.calls.at(-1)?.[0] as PresencePeer[]).map(resolvePeerDisplayName);

function sharedRelay() {
  const entries = new Map<string, PresencePeer>();
  let version = 0;
  const waiters = new Set<(s: PresenceSnapshot) => void>();
  function snapshot(clientId?: string): PresenceSnapshot {
    return {
      version,
      peers: [...entries.values()].map((e) => ({
        ...e,
        isSelf: e.sessionToken === clientId,
      })),
    };
  }
  function bump() {
    version += 1;
    const snap = snapshot();
    for (const w of [...waiters]) w(snap);
    waiters.clear();
  }
  function make(): PresenceTransport {
    return {
      async publish({ clientId, state }) {
        entries.set(clientId, {
          faceToken: clientId,
          sessionToken: clientId,
          isSelf: false,
          displayName: clientId === "a" ? "Alice" : "Bob",
          paletteSlot: 0,
          state,
          updatedAtMs: 0,
        });
        bump();
        return snapshot(clientId);
      },
      async leave({ clientId }) {
        if (entries.delete(clientId)) bump();
      },
      poll({ clientId, since, signal }) {
        if (version !== since) return Promise.resolve(snapshot(clientId));
        return new Promise((resolve) => {
          const w = (s: PresenceSnapshot) =>
            resolve({
              ...s,
              peers: s.peers.map((peer) => ({
                ...peer,
                isSelf: peer.sessionToken === clientId,
              })),
            });
          waiters.add(w);
          signal.addEventListener("abort", () => resolve(snapshot(clientId)), {
            once: true,
          });
        });
      },
    };
  }
  return { make, entries };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

describe("bindDocPresence", () => {
  it("binds a Yjs Awareness to the doc and shares peer names over the transport", async () => {
    const relay = sharedRelay();
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    const namesA = vi.fn();
    const namesB = vi.fn();

    const a = bindDocPresence({
      doc: docA,
      transport: relay.make(),
      topic: "notes/a.md",
      clientId: "a",
      user: { name: "Alice" },
      onPeers: namesA,
    });
    const b = bindDocPresence({
      doc: docB,
      transport: relay.make(),
      topic: "notes/a.md",
      clientId: "b",
      user: { name: "Bob" },
      onPeers: namesB,
    });

    await flush();

    expect(a.awareness.getStates().size).toBeGreaterThanOrEqual(2);
    expect(a.awareness.getStates().get(docB.clientID)?.user).toEqual({
      name: "Bob",
      sessionToken: "b",
      paletteSlot: 0,
    });
    expect(lastNames(namesA)).toEqual(["Bob"]);
    expect(lastNames(namesB)).toEqual(["Alice"]);
    const probeDoc = new Y.Doc();
    const probe = new Awareness(probeDoc);
    const published = relay.entries.get("a")!.state as { update: string };
    applyAwarenessUpdate(probe, Buffer.from(published.update, "base64"), "test");
    expect(probe.getStates().get(docA.clientID)).not.toHaveProperty("user");
    probe.destroy();
    probeDoc.destroy();

    a.destroy();
    b.destroy();
  });

  it("prunes a departed editor's awareness state when they leave", async () => {
    const relay = sharedRelay();
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    const namesA = vi.fn();
    const namesB = vi.fn();

    const a = bindDocPresence({
      doc: docA,
      transport: relay.make(),
      topic: "notes/a.md",
      clientId: "a",
      user: { name: "Alice" },
      onPeers: namesA,
    });
    const b = bindDocPresence({
      doc: docB,
      transport: relay.make(),
      topic: "notes/a.md",
      clientId: "b",
      user: { name: "Bob" },
      onPeers: namesB,
    });
    await flush();
    expect(lastNames(namesA)).toContain("Bob");

    b.destroy();
    await flush();
    expect(lastNames(namesA)).toEqual([]);
    expect(a.awareness.getStates().has(docB.clientID)).toBe(false);

    a.destroy();
  });

  it("rejects forged awareness updates: a peer cannot claim another slot or ours", async () => {
    // y-protocols applies whatever clientIDs an update embeds — it never
    // validates ownership. These are the client-side guards: (1) a yc slot is
    // bound to the first server-authenticated presence entry that claimed it,
    // (2) no remote peer may claim our clientID, (3) an update embedding any
    // id other than the claimed yc is rejected wholesale.
    const forgedUpdate = (targetYc: number, name: string): string => {
      const doc = new Y.Doc();
      doc.clientID = targetYc;
      const aw = new Awareness(doc);
      // Bump the clock well past the honest peer's so, unguarded, this forgery
      // would win the awareness merge.
      for (let i = 0; i < 5; i += 1) aw.setLocalState({ user: { name, color: "#000" } });
      const update = Buffer.from(encodeAwarenessUpdate(aw, [targetYc])).toString("base64");
      aw.destroy();
      doc.destroy();
      return update;
    };

    const aliceDoc = new Y.Doc();
    const aliceAw = new Awareness(aliceDoc);
    aliceAw.setLocalState({ user: { name: "Alice", color: "#f00" } });
    const aliceYc = aliceAw.clientID;
    const alicePeer: PresencePeer = {
      faceToken: "alice",
      sessionToken: "pa",
      isSelf: false,
      displayName: "Alice",
      paletteSlot: 0,
      state: {
        yc: aliceYc,
        update: Buffer.from(encodeAwarenessUpdate(aliceAw, [aliceYc])).toString("base64"),
      },
      updatedAtMs: 0,
    };

    // A controllable transport so each snapshot arrives after we know yc ids.
    let notify: ((s: PresenceSnapshot) => void) | null = null;
    let version = 0;
    const push = async (peers: PresencePeer[]): Promise<void> => {
      for (let i = 0; i < 5 && !notify; i += 1) await Promise.resolve();
      version += 1;
      const fire = notify;
      notify = null;
      fire?.({ version, peers });
      await flush();
    };
    const onPeers = vi.fn();
    const doc = new Y.Doc();
    const binding = bindDocPresence({
      doc,
      transport: {
        async publish() {
          return { version, peers: [] };
        },
        async leave() {},
        poll: ({ signal }) =>
          new Promise((resolve) => {
            notify = resolve;
            signal.addEventListener("abort", () => resolve({ version, peers: [] }), {
              once: true,
            });
          }),
      },
      topic: "notes/a.md",
      clientId: "me",
      user: { name: "Me" },
      onPeers,
    });
    await flush();
    const localYc = binding.awareness.clientID;

    await push([alicePeer]);
    expect(lastNames(onPeers)).toContain("Alice");

    // (1) Mallory claims ALICE's yc with a higher clock: dropped, Alice intact.
    await push([
      alicePeer,
      {
        faceToken: "mallory",
        sessionToken: "pm",
        isSelf: false,
        displayName: null,
        paletteSlot: 0,
        state: { yc: aliceYc, update: forgedUpdate(aliceYc, "Impostor") },
        updatedAtMs: 0,
      },
    ]);
    const aliceState = binding.awareness.getStates().get(aliceYc) as {
      user?: { name?: string };
    };
    expect(aliceState?.user?.name).toBe("Alice");
    expect(lastNames(onPeers)).not.toContain("Impostor");

    await push([
      alicePeer,
      {
        faceToken: "mallory",
        sessionToken: "pm",
        isSelf: false,
        displayName: null,
        paletteSlot: 0,
        state: { yc: localYc, update: forgedUpdate(localYc, "Impostor") },
        updatedAtMs: 0,
      },
    ]);
    const localState = binding.awareness.getLocalState() as {
      user?: { name?: string };
    };
    expect(localState?.user?.name).toBe("Me");

    const smuggleDoc = new Y.Doc();
    smuggleDoc.clientID = 424242;
    const smuggleAw = new Awareness(smuggleDoc);
    smuggleAw.setLocalState({ user: { name: "Mallory", color: "#000" } });
    applyAwarenessUpdate(smuggleAw, Buffer.from(forgedUpdate(aliceYc, "Clone"), "base64"), "test");
    const smuggled = Buffer.from(encodeAwarenessUpdate(smuggleAw, [424242, aliceYc])).toString(
      "base64",
    );
    await push([
      alicePeer,
      {
        faceToken: "mallory",
        sessionToken: "pm",
        isSelf: false,
        displayName: null,
        paletteSlot: 0,
        state: { yc: 424242, update: smuggled },
        updatedAtMs: 0,
      },
    ]);
    const aliceAfter = binding.awareness.getStates().get(aliceYc) as {
      user?: { name?: string };
    };
    expect(aliceAfter?.user?.name).toBe("Alice");
    expect(binding.awareness.getStates().has(424242)).toBe(false);
    expect(lastNames(onPeers)).not.toContain("Mallory");

    binding.destroy();
    smuggleAw.destroy();
    smuggleDoc.destroy();
    aliceAw.destroy();
    aliceDoc.destroy();
    doc.destroy();
  });

  it("tolerates malformed peer state: bad yc/update are skipped, and carets take the relay's name", async () => {
    const rogueDoc = new Y.Doc();
    const rogueAwareness = new Awareness(rogueDoc);
    rogueAwareness.setLocalState({
      user: { name: { evil: true }, color: "#000" },
    });
    const rogueUpdate = Buffer.from(
      encodeAwarenessUpdate(rogueAwareness, [rogueAwareness.clientID]),
    ).toString("base64");

    const malformedPeers: PresencePeer[] = [
      // Non-numeric yc / non-string update: skipped entirely.
      {
        faceToken: "p1",
        sessionToken: "p1",
        isSelf: false,
        displayName: null,
        paletteSlot: 0,
        state: { yc: "not-a-number", update: 42 },
        updatedAtMs: 0,
      },
      // Garbage update payload: applyAwarenessUpdate throws, caught locally.
      {
        faceToken: "p2",
        sessionToken: "p2",
        isSelf: false,
        displayName: null,
        paletteSlot: 0,
        state: { yc: 7, update: "%%%not-base64%%%" },
        updatedAtMs: 0,
      },
      // Null state: skipped.
      {
        faceToken: "p3",
        sessionToken: "p3",
        isSelf: false,
        displayName: null,
        paletteSlot: 0,
        state: null,
        updatedAtMs: 0,
      },
      {
        faceToken: "p4",
        sessionToken: "p4",
        isSelf: false,
        displayName: null,
        paletteSlot: 0,
        state: { yc: rogueAwareness.clientID, update: rogueUpdate },
        updatedAtMs: 0,
      },
    ];

    const onPeers = vi.fn();
    const doc = new Y.Doc();
    const binding = bindDocPresence({
      doc,
      transport: {
        async publish() {
          return { version: 1, peers: malformedPeers };
        },
        async leave() {},
        poll: ({ signal }) =>
          new Promise((resolve) => {
            signal.addEventListener("abort", () => resolve({ version: 1, peers: [] }), {
              once: true,
            });
          }),
      },
      topic: "notes/a.md",
      clientId: "me",
      user: { name: "Me" },
      onPeers,
    });
    await flush();

    expect(lastNames(onPeers)).toEqual(["Someone", "Someone", "Someone", "Someone"]);
    expect(binding.awareness.getStates().get(rogueAwareness.clientID)?.user.name).toBe("Someone");
    expect(binding.awareness.getStates().has(7)).toBe(false);

    binding.destroy();
    rogueAwareness.destroy();
    rogueDoc.destroy();
  });
});

it("batches remote changes and skips unchanged snapshots while retaining presentation updates", async () => {
  let notify!: (snapshot: PresenceSnapshot) => void;
  let version = 0;
  const transport: PresenceTransport = {
    async publish() {
      return { version, peers: [] };
    },
    async leave() {},
    poll({ signal }) {
      return new Promise((resolve) => {
        notify = resolve;
        signal.addEventListener("abort", () => resolve({ version, peers: [] }), { once: true });
      });
    },
  };
  const doc = new Y.Doc();
  const onPeers = vi.fn();
  const binding = bindDocPresence({
    doc,
    transport,
    topic: "notes/a.md",
    clientId: "me",
    user: { name: "Me" },
    onPeers,
  });
  await flush();
  const changes = vi.fn();
  binding.awareness.on("change", changes);
  const docs = [new Y.Doc(), new Y.Doc(), new Y.Doc()];
  const awareness = docs.map((doc) => new Awareness(doc));
  const peers: PresencePeer[] = awareness.map((aw, i) => {
    aw.setLocalState({ pointer: { x: i, y: i, tool: "pointer" } });
    return {
      faceToken: "face-" + i,
      sessionToken: "session-" + i,
      isSelf: false,
      displayName: null,
      paletteSlot: i,
      updatedAtMs: 0,
      state: {
        yc: aw.clientID,
        update: Buffer.from(encodeAwarenessUpdate(aw, [aw.clientID])).toString("base64"),
      },
    };
  });
  const push = async (peers: PresencePeer[]) => {
    notify({ version: ++version, peers });
    await flush();
  };
  try {
    await push(peers);
    expect(changes).toHaveBeenCalledTimes(1);
    expect(changes.mock.calls[0]![0].added).toHaveLength(3);
    expect(lastNames(onPeers)).toEqual(["Someone", "Someone", "Someone"]);
    for (const aw of awareness) {
      expect(binding.awareness.getStates().get(aw.clientID)?.user.name).toBe("Someone");
    }
    changes.mockClear();
    await push(peers);
    expect(changes).not.toHaveBeenCalled();
    await push(peers.map((peer) => ({ ...peer, paletteSlot: 6 })));
    expect(changes).toHaveBeenCalledTimes(1);
    expect(changes.mock.calls[0]![0].updated).toHaveLength(3);
    expect(binding.awareness.getStates().get(awareness[0]!.clientID)?.user.paletteSlot).toBe(6);
    changes.mockClear();
    await push(
      peers.map((peer) => ({
        ...peer,
        displayName: "Named editor",
        paletteSlot: 6,
      })),
    );
    expect(changes).toHaveBeenCalledTimes(1);
    expect(changes.mock.calls[0]![0].updated).toHaveLength(3);
    changes.mockClear();
    await push([peers[0]!]);
    expect(changes).toHaveBeenCalledTimes(1);
    expect(changes.mock.calls[0]![0].removed).toHaveLength(2);
    expect(changes.mock.calls[0]![0].updated).toHaveLength(1);
  } finally {
    await binding.destroy();
    doc.destroy();
    awareness.forEach((aw) => aw.destroy());
    docs.forEach((doc) => doc.destroy());
  }
});

it("reports every other session, leaving face grouping to the faces", async () => {
  const onPeers = vi.fn();
  const doc = new Y.Doc();
  const peer = (faceToken: string, sessionToken: string): PresencePeer => ({
    faceToken,
    sessionToken,
    isSelf: false,
    displayName: "Same name",
    paletteSlot: 0,
    updatedAtMs: 0,
    state: {},
  });
  const binding = bindDocPresence({
    doc,
    topic: "notes/a.md",
    clientId: "me",
    user: { name: "Me" },
    onPeers,
    transport: {
      async publish() {
        return {
          version: 1,
          peers: [peer("a", "a1"), peer("a", "a2"), peer("b", "b1")],
        };
      },
      async leave() {},
      poll({ signal }) {
        return new Promise((resolve) =>
          signal.addEventListener("abort", () => resolve({ version: 1, peers: [] }), {
            once: true,
          }),
        );
      },
    },
  });
  await flush();
  expect(
    (onPeers.mock.calls.at(-1)?.[0] as PresencePeer[]).map((peer) => peer.sessionToken),
  ).toEqual(["a1", "a2", "b1"]);
  await binding.destroy();
  doc.destroy();
});

function controlledRelay() {
  let notify: ((snapshot: PresenceSnapshot) => void) | null = null;
  let version = 0;
  let current: PresencePeer[] = [];
  const transport = {
    publish: vi.fn(async () => ({ version, peers: current })),
    leave: vi.fn(async () => {}),
    poll: ({ signal }: { signal: AbortSignal }) =>
      new Promise<PresenceSnapshot>((resolve) => {
        notify = resolve;
        signal.addEventListener(
          "abort",
          () => {
            if (notify === resolve) notify = null;
            resolve({ version, peers: current });
          },
          { once: true },
        );
      }),
  } satisfies PresenceTransport;
  const push = async (peers: PresencePeer[]) => {
    for (let i = 0; i < 5 && !notify; i += 1) await Promise.resolve();
    current = peers;
    const fire = notify;
    notify = null;
    fire?.({ version: ++version, peers });
    await flush();
  };
  return { transport, push };
}

const remotes: Awareness[] = [];
function remoteAwareness(state: Record<string, unknown>): Awareness {
  const awareness = new Awareness(new Y.Doc());
  awareness.setLocalState(state);
  remotes.push(awareness);
  return awareness;
}

function framePeer(awareness: Awareness, overrides: Partial<PresencePeer> = {}): PresencePeer {
  return {
    faceToken: `face-${awareness.clientID}`,
    sessionToken: `session-${awareness.clientID}`,
    isSelf: false,
    displayName: "Bob",
    paletteSlot: 1,
    updatedAtMs: 0,
    state: {
      yc: awareness.clientID,
      update: Buffer.from(encodeAwarenessUpdate(awareness, [awareness.clientID])).toString(
        "base64",
      ),
    },
    ...overrides,
  };
}

const cursor = { anchor: { tname: "body" }, head: { tname: "body" } };

describe("doc presence state", () => {
  afterEach(() => {
    for (const awareness of remotes.splice(0)) awareness.doc.destroy();
  });

  async function bound() {
    const relay = controlledRelay();
    const doc = new Y.Doc();
    const onPeers = vi.fn();
    const binding = bindDocPresence({
      doc,
      transport: relay.transport,
      topic: "notes/a.md",
      clientId: "me",
      user: { name: "Me" },
      onPeers,
    });
    await flush();
    return {
      relay,
      onPeers,
      binding,
      remote: (yc: number) => binding.awareness.getStates().get(yc),
      async [Symbol.asyncDispose]() {
        await binding.destroy();
        doc.destroy();
      },
    };
  }

  it("emits no change for its own state, but still publishes it", async () => {
    await using presence = await bound();
    const changes = vi.fn();
    presence.binding.awareness.on("change", changes);
    presence.binding.awareness.setLocalStateField("cursor", cursor);
    await flush();
    expect(changes).not.toHaveBeenCalled();
    expect(presence.relay.transport.publish).toHaveBeenCalledTimes(2);
    await presence.relay.push([framePeer(remoteAwareness({ cursor }))]);
    expect(changes).toHaveBeenCalledTimes(1);
  });

  it("keeps a departed peer's clock, so the same frame does not bring their caret back", async () => {
    await using presence = await bound();
    const bob = remoteAwareness({ cursor });
    const frame = framePeer(bob);
    await presence.relay.push([frame]);
    await presence.relay.push([]);
    expect(presence.remote(bob.clientID)).toBeUndefined();
    await presence.relay.push([frame]);
    expect(presence.remote(bob.clientID)).toBeUndefined();
    expect(lastNames(presence.onPeers)).toEqual(["Bob"]);
  });

  it("refreshes a peer's colour only from a frame at the clock it holds", async () => {
    await using presence = await bound();
    const bob = remoteAwareness({ cursor });
    const older = framePeer(bob);
    bob.setLocalState({ cursor });
    await presence.relay.push([framePeer(bob, { paletteSlot: 2 })]);
    await presence.relay.push([{ ...older, paletteSlot: 3 }]);
    expect(presence.remote(bob.clientID)?.user.paletteSlot).toBe(2);
    await presence.relay.push([framePeer(bob, { paletteSlot: 3 })]);
    expect(presence.remote(bob.clientID)?.user.paletteSlot).toBe(3);
  });

  it.each([null, {}, { type: null, tname: null, item: null, assoc: 0 }])(
    "drops a cursor end of %j, which the editor cannot decode, and keeps the face",
    async (end) => {
      await using presence = await bound();
      const bob = remoteAwareness({ cursor: { anchor: end, head: end } });
      await presence.relay.push([framePeer(bob)]);
      expect(presence.remote(bob.clientID)?.cursor).toBeNull();
      expect(lastNames(presence.onPeers)).toEqual(["Bob"]);
    },
  );

  it("throttles rapid local cursor updates with leading+trailing flush and clears timer on destroy", async () => {
    vi.useFakeTimers();
    try {
      const published: Array<{ state: { update: string } }> = [];
      const transport: PresenceTransport = {
        async publish(input) {
          published.push(input as { state: { update: string } });
          return { version: published.length, peers: [] };
        },
        async leave() {},
        poll: ({ signal }) =>
          new Promise((resolve) => {
            signal.addEventListener("abort", () => resolve({ version: 0, peers: [] }), {
              once: true,
            });
          }),
      };
      const doc = new Y.Doc();
      const binding = bindDocPresence({
        doc,
        transport,
        topic: "notes/a.md",
        clientId: "me",
        user: { name: "Me" },
        onPeers: vi.fn(),
      });
      await flush();
      expect(published).toHaveLength(1);

      const move = (clock: number) => ({
        anchor: { tname: "body", item: { client: 1, clock } },
        head: { tname: "body", item: { client: 1, clock } },
      });
      // Leading edge fires immediately.
      binding.awareness.setLocalStateField("cursor", move(1));
      await flush();
      expect(published).toHaveLength(2);

      // Burst inside 100ms coalesces without extra publishes.
      await vi.advanceTimersByTimeAsync(20);
      binding.awareness.setLocalStateField("cursor", move(2));
      await vi.advanceTimersByTimeAsync(30);
      binding.awareness.setLocalStateField("cursor", move(3));
      await flush();
      expect(published).toHaveLength(2);

      // Trailing edge flushes the latest cursor at 100ms.
      await vi.advanceTimersByTimeAsync(50);
      await flush();
      expect(published).toHaveLength(3);
      const probeDoc = new Y.Doc();
      const probe = new Awareness(probeDoc);
      applyAwarenessUpdate(probe, Buffer.from(published[2]!.state.update, "base64"), "test");
      expect(probe.getStates().get(doc.clientID)?.cursor).toEqual(move(3));
      probe.destroy();
      probeDoc.destroy();

      // Pending trailing timer is cancelled on destroy.
      binding.awareness.setLocalStateField("cursor", move(4));
      await binding.destroy();
      await vi.advanceTimersByTimeAsync(200);
      expect(published).toHaveLength(3);
      doc.destroy();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("note presence", () => {
  afterEach(() => {
    for (const awareness of remotes.splice(0)) awareness.doc.destroy();
  });

  const options = (transport: PresenceTransport) => ({
    transport,
    topic: "notes/a.md",
    clientId: "me",
    user: { name: "Me" },
  });

  it("lets only the pane that set the cursor clear it, and leaves the local state out of a pane's view", () => {
    const doc = new Y.Doc();
    const left = notePaneAwareness(doc);
    const right = notePaneAwareness(doc);
    left.setLocalStateField("cursor", cursor);
    left.setLocalStateField("user", { name: null, color: null });
    right.setLocalStateField("cursor", null);
    expect(right.getLocalState()).toEqual({ cursor });
    expect(right.getStates().has(right.clientID)).toBe(false);
    const moved = { ...cursor, head: { tname: "moved" } };
    right.setLocalStateField("cursor", moved);
    left.setLocalStateField("cursor", null);
    expect(left.getLocalState()?.cursor).toEqual(moved);
    right.setLocalStateField("cursor", null);
    expect(left.getLocalState()?.cursor).toBeNull();
    doc.destroy();
    expect(left.getLocalState()).toBeNull();
  });

  it("shares one binding between a note's panes and leaves with the last", async () => {
    const relay = controlledRelay();
    const doc = new Y.Doc();
    const first = vi.fn();
    const second = vi.fn();
    const leaveFirst = joinNotePresence(doc, options(relay.transport), first);
    await flush();
    await relay.push([framePeer(remoteAwareness({ cursor }))]);
    const leaveSecond = joinNotePresence(doc, options(relay.transport), second);
    expect(lastNames(second)).toEqual(["Bob"]);
    expect(relay.transport.publish).toHaveBeenCalledTimes(1);
    leaveFirst();
    const firstCalls = first.mock.calls.length;
    await relay.push([]);
    expect(first).toHaveBeenCalledTimes(firstCalls);
    expect(second).toHaveBeenLastCalledWith([]);
    expect(relay.transport.leave).not.toHaveBeenCalled();
    leaveSecond();
    await vi.waitFor(() => expect(relay.transport.leave).toHaveBeenCalledTimes(1));
    doc.destroy();
  });

  it("leaves the local state and clears every remote trace, so a rejoin reapplies a same-clock peer", async () => {
    const relay = controlledRelay();
    const doc = new Y.Doc();
    const pane = notePaneAwareness(doc);
    pane.setLocalStateField("cursor", cursor);
    const bob = framePeer(remoteAwareness({ cursor }));
    let leave = joinNotePresence(doc, options(relay.transport), vi.fn());
    await flush();
    await relay.push([bob]);
    expect(pane.getStates().size).toBe(1);
    leave();
    await vi.waitFor(() => expect(relay.transport.leave).toHaveBeenCalledTimes(1));
    expect(pane.getStates().size).toBe(0);
    expect([...pane.meta.keys()]).toEqual([pane.clientID]);
    expect(pane.getLocalState()?.cursor).toEqual(cursor);
    leave = joinNotePresence(doc, options(relay.transport), vi.fn());
    await relay.push([bob]);
    expect(pane.getStates().size).toBe(1);
    leave();
    doc.destroy();
  });

  it("reaches a peer that kept our clock when we rejoin with the same cursor", async () => {
    const relay = sharedRelay();
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    notePaneAwareness(docA).setLocalStateField("cursor", cursor);
    const join = () =>
      joinNotePresence(
        docA,
        { transport: relay.make(), topic: "notes/a.md", clientId: "a", user: { name: "Alice" } },
        vi.fn(),
      );
    let leave = join();
    const b = bindDocPresence({
      doc: docB,
      transport: relay.make(),
      topic: "notes/a.md",
      clientId: "b",
      user: { name: "Bob" },
      onPeers: vi.fn(),
    });
    const seen = () => b.awareness.getStates().get(docA.clientID)?.cursor;
    await vi.waitFor(() => expect(seen()).toEqual(cursor));
    leave();
    await vi.waitFor(() => expect(seen()).toBeUndefined());
    leave = join();
    await vi.waitFor(() => expect(seen()).toEqual(cursor));
    leave();
    await b.destroy();
    docA.destroy();
    docB.destroy();
  });
});
