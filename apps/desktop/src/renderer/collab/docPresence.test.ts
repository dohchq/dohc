import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from "y-protocols/awareness";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import * as Y from "yjs";
import { bindDocPresence } from "./docPresence";
import {
  resolvePeerDisplayName,
  type PresencePeer,
  type PresenceSnapshot,
  type PresenceTransport,
} from "./presenceChannel";

const lastNames = (onPeers: Mock) =>
  (onPeers.mock.calls.at(-1)?.[0] as PresencePeer[]).map(resolvePeerDisplayName);

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

describe("bindDocPresence", () => {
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
});

// A relay for one sketch: a wait answers when somebody's state changes, like the real one.
function sketchRelay() {
  const entries = new Map<string, unknown>();
  const waiters = new Set<() => void>();
  let version = 0;
  const bump = (): void => {
    version += 1;
    for (const wake of [...waiters]) wake();
  };
  const snapshot = (self: string): PresenceSnapshot => ({
    version,
    peers: [...entries].map(([id, state]) => ({
      faceToken: "same-person",
      sessionToken: id,
      isSelf: id === self,
      displayName: "Ana",
      paletteSlot: 0,
      state,
      updatedAtMs: 0,
    })),
  });
  const open = (clientId: string, waits: "work" | "fail" = "work") => {
    const sent: string[] = [];
    const transport: PresenceTransport = {
      async publish({ state }) {
        sent.push("check-in");
        const changed = JSON.stringify(entries.get(clientId)) !== JSON.stringify(state);
        entries.set(clientId, state);
        if (changed) bump();
        return snapshot(clientId);
      },
      async leave() {
        sent.push("leave");
        if (entries.delete(clientId)) bump();
      },
      async poll({ since, signal }) {
        if (waits === "fail") throw new Error("wait failed");
        if (since === version) {
          await new Promise<void>((resolve) => {
            waiters.add(resolve);
            signal.addEventListener("abort", () => resolve(), { once: true });
          });
        }
        return snapshot(clientId);
      },
    };
    const doc = new Y.Doc();
    const { awareness, destroy } = bindDocPresence({
      doc,
      transport,
      topic: "sketch",
      clientId,
      user: { name: "Ana" },
      onPeers: () => undefined,
    });
    return {
      sent,
      move: (x: number) => awareness.setLocalStateField("pointer", { x, y: 0, tool: "pointer" }),
      sees: (other: { id: number }) => awareness.getStates().get(other.id)?.pointer?.x,
      id: awareness.clientID,
      close: async () => {
        await destroy();
        doc.destroy();
      },
    };
  };
  return { open };
}

describe("a pointer while nobody else is there", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends only check-ins and the leave while alone", async () => {
    vi.useFakeTimers();
    const first = sketchRelay().open("first");
    for (let x = 1; x <= 250; x += 1) {
      first.move(x);
      await vi.advanceTimersByTimeAsync(100);
    }
    // 25 seconds: the first check-in, then one every 10 seconds.
    expect(first.sent).toEqual(["check-in", "check-in", "check-in"]);
    await first.close();
    expect(first.sent.at(-1)).toBe("leave");
  });

  it("shows a still pointer to the same person's second window, and holds again once it leaves", async () => {
    vi.useFakeTimers();
    const relay = sketchRelay();
    const first = relay.open("first");
    await vi.advanceTimersByTimeAsync(0);
    first.move(1);
    first.move(2);
    await vi.advanceTimersByTimeAsync(500);

    const second = relay.open("second");
    await vi.advanceTimersByTimeAsync(0);
    expect(second.sees(first)).toBe(2);
    first.move(3);
    await vi.advanceTimersByTimeAsync(100);
    expect(second.sees(first)).toBe(3);

    await second.close();
    await vi.advanceTimersByTimeAsync(0);
    const sentBefore = first.sent.length;
    for (let x = 4; x <= 20; x += 1) {
      first.move(x);
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(first.sent.length).toBe(sentBefore);

    const returned = relay.open("second");
    await vi.advanceTimersByTimeAsync(0);
    expect(returned.sees(first)).toBe(20);
    await first.close();
    await returned.close();
  });

  it("notices a second window at the next check-in when waits fail", async () => {
    vi.useFakeTimers();
    const relay = sketchRelay();
    const first = relay.open("first", "fail");
    await vi.advanceTimersByTimeAsync(0);
    first.move(1);
    const second = relay.open("second");
    await vi.advanceTimersByTimeAsync(9_000);
    expect(second.sees(first)).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(second.sees(first)).toBe(1);
    await first.close();
    await second.close();
  });
});
