import { describe, expect, it, vi } from "vitest";
import {
  createPresenceChannel,
  createRelayPresenceTransport,
  type PresenceSnapshot,
  type PresenceTransport,
} from "./presenceChannel";

function fakeTransport() {
  const publishes: Array<{
    topic: string;
    clientId: string;
    incarnationId: string;
    state: unknown;
  }> = [];
  const leaves: Array<{
    topic: string;
    clientId: string;
    incarnationId: string;
  }> = [];
  let pendingPoll: {
    resolve: (s: PresenceSnapshot) => void;
    reject: (e: unknown) => void;
    signal: AbortSignal;
  } | null = null;
  const transport: PresenceTransport = {
    async publish(input) {
      publishes.push(input);
      return {
        version: publishes.length,
        peers: [
          {
            faceToken: "me",
            sessionToken: input.clientId,
            isSelf: true,
            displayName: null,
            paletteSlot: 0,
            state: input.state,
            updatedAtMs: 0,
          },
        ],
      };
    },
    async leave(input) {
      leaves.push(input);
    },
    poll(input) {
      return new Promise((resolve, reject) => {
        pendingPoll = { resolve, reject, signal: input.signal };
      });
    },
  };
  return {
    transport,
    publishes,
    leaves,
    async resolvePoll(snapshot: PresenceSnapshot) {
      // Wait a tick for the loop to register the poll.
      for (let i = 0; i < 5 && !pendingPoll; i += 1) await Promise.resolve();
      pendingPoll?.resolve(snapshot);
      pendingPoll = null;
    },
    pollAborted(): boolean {
      return pendingPoll?.signal.aborted ?? false;
    },
  };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

describe("createPresenceChannel", () => {
  it("stops cleanly: aborts the poll, leaves, and never repaints after stop", async () => {
    const f = fakeTransport();
    const peers = vi.fn();
    const channel = createPresenceChannel({
      transport: f.transport,
      topic: "general",
      clientId: "c1",
      initialState: {},
      onPeers: peers,
    });
    await flush();
    peers.mockClear();
    // pollController.abort() happens synchronously inside stop(), before it
    // awaits any in-flight publish — but leave() no
    // longer dispatches synchronously, so it is checked after a flush, not
    // synchronously. stop()'s own returned promise is not awaited here: it
    // additionally waits on loopDone, which (in this fake) only settles once
    // resolvePoll runs below — awaiting it here would deadlock the test.
    void channel.stop();
    expect(f.pollAborted()).toBe(true);
    await flush();
    expect(f.leaves).toEqual([
      {
        topic: "general",
        clientId: "c1",
        incarnationId: f.publishes[0]?.incarnationId,
      },
    ]);
    await f.resolvePoll({
      version: 99,
      peers: [
        {
          faceToken: "x",
          sessionToken: "cx",
          isSelf: false,
          displayName: null,
          paletteSlot: 0,
          state: {},
          updatedAtMs: 0,
        },
      ],
    });
    await flush();
    expect(peers).not.toHaveBeenCalled();
  });
});

describe("createRelayPresenceTransport", () => {
  it("builds the workspace presence URL and sends the bearer token", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fakeFetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ ok: true, version: 1, peers: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const transport = createRelayPresenceTransport({
      baseUrl: "http://relay.test",
      token: "tok",
      scope: { kind: "workspace", workspaceId: "w" },
      fetch: fakeFetch,
    });
    await transport.publish({
      topic: "notes/a.md",
      clientId: "c",
      state: { x: 1 },
    });
    expect(calls[0]?.url).toContain("/sync/w/presence?topic=notes%2Fa.md");
    expect((calls[0]?.init.headers as Record<string, string>).authorization).toBe("Bearer tok");
  });
});
