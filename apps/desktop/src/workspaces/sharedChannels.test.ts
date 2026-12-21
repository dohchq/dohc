import { rm } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { ShareUnavailableError, SharedChannelReadOnlyError } from "@dohc/workspace-contracts/relay";
import { CHATS_METHOD, type Request } from "@dohc/workspace-engine-client";
import { ChatsLoopbackEngine, ScriptedTransport } from "@dohc/workspace-engine-client/testing";
import { EngineWorkspaceSessions } from "@dohc/workspace-engine-client/daemon";
import {
  assertSharedChannelWritable,
  endJoinedChannel,
  joinedSharedChannelForTarget,
  mergeJoinedChannel,
  relayFetchWithTimeout,
  scopeJoinedChannels,
  syncJoinedSharedChannels,
} from "./sharedChannels";
import type { JoinedSharedChannel } from "./registryStore";
import { createLiveLinkedChatStore } from "./liveLinkedChatStore";
import { createTestScratch } from "./testTemp";

const RELAY = { baseUrl: "http://relay.test", token: "token" };

async function makeChats(workspaceId: string): Promise<{
  store: ReturnType<typeof createLiveLinkedChatStore>;
  root: string;
  seed: (request: Omit<Request, "id" | "workspace">) => Promise<void>;
}> {
  const root = await createTestScratch("dohc-shared-channel-");
  const loopback = new ChatsLoopbackEngine();
  const client = new ScriptedTransport(loopback, { openWorkspaces: true });
  const sessions = new EngineWorkspaceSessions({ currentClient: () => client });
  const store = createLiveLinkedChatStore({ workspaceId, rootPath: root }, sessions);
  let nextRequestId = 1;
  return {
    store,
    root,
    seed: async (request) => {
      await loopback.sendRequest({ ...request, id: nextRequestId++, workspace: workspaceId });
    },
  };
}

function joined(overrides: Partial<JoinedSharedChannel> = {}): JoinedSharedChannel {
  const shareId = overrides.shareId ?? "share-1";
  return {
    shareId,
    // One row is one channel, so the wire id follows the share id unless a test
    // deliberately models two grants for the same channel.
    channelWireId: `wire-${shareId.replace(/^share-/u, "")}`,
    access: "read-write",
    granterEmail: "owner@example.com",
    relayUrl: "http://relay.test",
    ...overrides,
    recipientUserId: overrides.recipientUserId ?? "member-1",
  };
}

// The desktop hands the pass two views of the registry, and every test uses the
// same split: the full ordered rows fix the rotation's positions, and the work
// set is what is left after ended rows drop out (main.ts:runSharedChannelSyncPass).
// Passing one array for both is what let a cursor pin certify inputs production
// never sends.
function passOver(rows: readonly JoinedSharedChannel[]): {
  channels: JoinedSharedChannel[];
  registryOrder: readonly JoinedSharedChannel[];
} {
  return {
    channels: rows.filter((row) => row.ended !== true),
    registryOrder: rows,
  };
}

function pullResult(applied = 0) {
  return { fetched: applied, applied, skipped: 0, nextCursor: applied };
}

describe("syncJoinedSharedChannels", () => {
  // The write that triggered a pass must not have to wait for the rotation:
  // closing Chats stops the poll, so a send can be the last pass for minutes.
  it("always covers the share that triggered the pass, even outside the window", async () => {
    const calls: string[] = [];
    const push = vi.fn(async (input: { shareId: string }) => {
      calls.push(`push:${input.shareId}`);
      return { pushed: 1 };
    });
    const pull = vi.fn(async (input: { shareId: string }) => {
      calls.push(`pull:${input.shareId}`);
      return pullResult(0);
    });
    const channels = Array.from({ length: 20 }, (_, index) =>
      joined({ shareId: `share-${index + 1}` }),
    );
    const result = await syncJoinedSharedChannels({
      rootDir: "/tmp/ws",
      workspaceId: "ws-1",
      relay: RELAY,
      ...passOver(channels),
      passRows: 16,
      // Rotation alone would cover share-5 .. share-20 — never share-1.
      resumeAfterChannelWireId: "wire-4",
      priorityChannelWireId: "wire-1",
      pull,
      push,
    });
    expect(calls.slice(0, 2)).toEqual(["push:share-1", "pull:share-1"]);
    expect(calls).toHaveLength(34);
    expect(pull.mock.calls.map(([input]) => input.shareId)).toEqual([
      "share-1",
      ...Array.from({ length: 16 }, (_, index) => `share-${index + 5}`),
    ]);
    expect(result.resumeAfterChannelWireId).toBe("wire-20");
    expect(result.uncovered).toBe(3);
  });

  it("pushes then pulls read-write channels and only pulls read-only ones", async () => {
    const calls: string[] = [];
    const push = vi.fn(async (input: { shareId: string }) => {
      calls.push(`push:${input.shareId}`);
      return { pushed: 1 };
    });
    const pull = vi.fn(async (input: { shareId: string }) => {
      calls.push(`pull:${input.shareId}`);
      return pullResult(1);
    });
    const result = await syncJoinedSharedChannels({
      rootDir: "/tmp/ws",
      workspaceId: "ws-1",
      relay: RELAY,
      ...passOver([joined(), joined({ shareId: "share-ro", access: "read-only" })]),
      passRows: 2,
      pull,
      push,
    });
    // Push precedes pull per share (local sends land before echoes replay),
    // and the read-only share never attempts an append.
    expect(calls).toEqual(["push:share-1", "pull:share-1", "pull:share-ro"]);
    expect(result).toEqual({
      endedShareIds: [],
      readOnlyShareIds: [],
      changed: true,
      uncovered: 0,
      failedRows: 0,
      resumeAfterChannelWireId: "wire-ro",
    });
  });

  it("reports a revoked share as ended and keeps syncing the others", async () => {
    const push = vi.fn(async () => ({ pushed: 0 }));
    const pull = vi.fn(async (input: { shareId: string }) => {
      if (input.shareId === "share-revoked") throw new ShareUnavailableError();
      return pullResult(2);
    });
    const result = await syncJoinedSharedChannels({
      rootDir: "/tmp/ws",
      workspaceId: "ws-1",
      relay: RELAY,
      ...passOver([joined({ shareId: "share-revoked" }), joined({ shareId: "share-live" })]),
      passRows: 2,
      pull,
      push,
    });
    expect(result.endedShareIds).toEqual(["share-revoked"]);
    expect(result.changed).toBe(true);
    expect(result.uncovered).toBe(0);
    expect(result.resumeAfterChannelWireId).toBe("wire-live");
    expect(pull).toHaveBeenCalledTimes(2);
  });
});

describe("relayFetchWithTimeout", () => {
  it("keeps the share-detail deadline and lets the caller stop first", async () => {
    const stalled: typeof fetch = (_input, init) =>
      new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    const url = "https://relay.test/sync/shares/canvas";
    const caller = new AbortController();
    const request = relayFetchWithTimeout(25, stalled);
    const stopped = request(url, { signal: caller.signal });
    caller.abort(Error("Stopped"));
    await expect(stopped).rejects.toThrow("Stopped");
    const waiting = new AbortController();
    await expect(request(url, { signal: waiting.signal })).rejects.toMatchObject({
      name: "TimeoutError",
    });
    expect(waiting.signal.aborted).toBe(false);
  }, 2000);

  it("aborts a hung relay fetch after the timeout instead of blocking the caller forever", async () => {
    const hungFetch: typeof fetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(init.signal?.reason ?? new Error("aborted")),
        );
      });
    const fetchWithTimeout = relayFetchWithTimeout(25, hungFetch);
    await expect(fetchWithTimeout("http://relay.test/sync/shares")).rejects.toThrow();
  });
});

// The joined lane is answered for the channels a caller is SHOWING.
// This is what replaced the join gate — the response no longer carries the
// registry's history, so nothing about the read needs a join to be refused,
// and tombstones can stay for as long as the write gate needs them.
describe("scopeJoinedChannels", () => {
  it("answers null for a channel it holds no grant for, and the row for one it does", () => {
    const rows = [
      joined({ shareId: "share-live", channelWireId: "wire-live" }),
      joined({ shareId: "share-ro", channelWireId: "wire-ro", access: "read-only" }),
      joined({ shareId: "share-left", channelWireId: "wire-left", ended: true }),
    ];
    const answers = scopeJoinedChannels(rows, ["wire-live", "wire-ro", "wire-left", "wire-local"]);
    expect(answers).toEqual([
      {
        channelWireId: "wire-live",
        joined: {
          shareId: "share-live",
          channelWireId: "wire-live",
          access: "read-write",
          granterEmail: "owner@example.com",
          ended: false,
        },
      },
      {
        channelWireId: "wire-ro",
        joined: {
          shareId: "share-ro",
          channelWireId: "wire-ro",
          access: "read-only",
          granterEmail: "owner@example.com",
          ended: false,
        },
      },
      {
        channelWireId: "wire-left",
        joined: {
          shareId: "share-left",
          channelWireId: "wire-left",
          access: "read-write",
          granterEmail: "owner@example.com",
          ended: true,
        },
      },
      // A plain local channel: asked about, and this workspace holds no grant
      // for it. Different from a channel nobody asked about, which is absent
      // and reads as unknown.
      { channelWireId: "wire-local", joined: null },
    ]);
  });
});

// Acceptance: tombstones are kept for as long as the write gate needs
// them. Nothing reaps them and nothing compacts them, because nothing depends
// on their number any more.
describe("tombstones outlive every revoke-and-grant cycle", () => {
  const wireStore = {
    findThreadChannelId: async () => null,
    getChannelWireId: async () => "wire-1",
  };

  it("keeps one tombstone per channel through any number of cycles, and still refuses writes", async () => {
    let rows: JoinedSharedChannel[] = [];
    for (let cycle = 0; cycle < 1_000; cycle += 1) {
      rows = mergeJoinedChannel(
        rows,
        joined({ shareId: `share-${cycle}`, channelWireId: "wire-1" }),
      );
      rows = endJoinedChannel(rows, `share-${cycle}`);
    }
    expect(rows).toHaveLength(1);
    expect(rows[0]!.ended).toBe(true);
    await expect(
      assertSharedChannelWritable({
        workspaceId: "ws-1",
        sharedChannels: rows,
        store: wireStore,
        target: { channelId: "channel-1" },
      }),
    ).rejects.toBeInstanceOf(SharedChannelReadOnlyError);

    for (let index = 0; index < 500; index += 1) {
      rows = mergeJoinedChannel(
        rows,
        joined({ shareId: `left-${index}`, channelWireId: `wire-left-${index}` }),
      );
      rows = endJoinedChannel(rows, `left-${index}`);
    }
    expect(rows).toHaveLength(501);
    expect(rows.every((row) => row.ended === true)).toBe(true);
    expect(scopeJoinedChannels(rows, ["wire-left-42"])).toHaveLength(1);
  });
});

describe("assertSharedChannelWritable", () => {
  it("rejects writes into a READ-ONLY joined channel before any durable mutation, leaving other channels writable", async () => {
    const { store: chats, root, seed } = await makeChats("ws-1");
    try {
      await seed({
        method: CHATS_METHOD.channelCreate,
        params: { channelId: "team", name: "team", kind: "channel", nowMs: 1 },
      });
      const teamWire = await chats.getChannelWireId({ workspaceId: "ws-1", channelId: "team" });
      expect(teamWire).not.toBeNull();
      await seed({
        method: CHATS_METHOD.threadStart,
        idempotencyKey: "team-thread:team-message",
        params: {
          channelId: "team",
          threadId: "team-thread",
          messageId: "team-message",
          authorKind: "human",
          authorDisplayName: "Member",
          body: "seeded",
          nowMs: 2,
        },
      });
      await seed({
        method: CHATS_METHOD.channelCreate,
        params: { channelId: "personal", name: "personal", kind: "channel", nowMs: 3 },
      });
      await seed({
        method: CHATS_METHOD.threadStart,
        idempotencyKey: "personal-thread:personal-message",
        params: {
          channelId: "personal",
          threadId: "personal-thread",
          messageId: "personal-message",
          authorKind: "human",
          authorDisplayName: "Member",
          body: "mine",
          nowMs: 4,
        },
      });

      const readOnlyRows = [joined({ channelWireId: teamWire!, access: "read-only" })];
      await expect(
        assertSharedChannelWritable({
          workspaceId: "ws-1",
          sharedChannels: readOnlyRows,
          store: chats,
          target: { threadId: "team-thread" },
        }),
      ).rejects.toBeInstanceOf(SharedChannelReadOnlyError);
      await expect(
        assertSharedChannelWritable({
          workspaceId: "ws-1",
          sharedChannels: readOnlyRows,
          store: chats,
          target: { channelId: "team" },
        }),
      ).rejects.toBeInstanceOf(SharedChannelReadOnlyError);
      const messages = await chats.listMessages({ workspaceId: "ws-1", threadId: "team-thread" });
      expect(messages).toHaveLength(1);

      await expect(
        assertSharedChannelWritable({
          workspaceId: "ws-1",
          sharedChannels: [joined({ channelWireId: teamWire!, access: "read-write" })],
          store: chats,
          target: { threadId: "team-thread" },
        }),
      ).resolves.toBeUndefined();
      await expect(
        assertSharedChannelWritable({
          workspaceId: "ws-1",
          sharedChannels: [
            joined({
              shareId: "share-active",
              channelWireId: teamWire!,
              access: "read-write",
            }),
            joined({
              shareId: "share-ended",
              channelWireId: teamWire!,
              access: "read-write",
              ended: true,
            }),
          ],
          store: chats,
          target: { threadId: "team-thread" },
        }),
      ).rejects.toBeInstanceOf(SharedChannelReadOnlyError);
      await expect(
        assertSharedChannelWritable({
          workspaceId: "ws-1",
          sharedChannels: readOnlyRows,
          store: chats,
          target: { channelId: "personal" },
        }),
      ).resolves.toBeUndefined();
      await expect(
        assertSharedChannelWritable({
          workspaceId: "ws-1",
          sharedChannels: readOnlyRows,
          store: chats,
          target: { threadId: "personal-thread" },
        }),
      ).resolves.toBeUndefined();
      // …and an unknown thread is not this gate's problem (the store's own
      // write path fails it honestly).
      await expect(
        assertSharedChannelWritable({
          workspaceId: "ws-1",
          sharedChannels: readOnlyRows,
          store: chats,
          target: { threadId: "thread-missing" },
        }),
      ).resolves.toBeUndefined();

      // An ended grant rejects writes even when its recorded access is
      // read-write (revocation → "ended means read-only local copy"): the
      // renderer skipping ended composers is honesty, not authorization.
      const endedRows = [joined({ channelWireId: teamWire!, access: "read-write", ended: true })];
      await expect(
        assertSharedChannelWritable({
          workspaceId: "ws-1",
          sharedChannels: endedRows,
          store: chats,
          target: { threadId: "team-thread" },
        }),
      ).rejects.toBeInstanceOf(SharedChannelReadOnlyError);
      await expect(
        assertSharedChannelWritable({
          workspaceId: "ws-1",
          sharedChannels: endedRows,
          store: chats,
          target: { channelId: "team" },
        }),
      ).rejects.toBeInstanceOf(SharedChannelReadOnlyError);
      const afterEnded = await chats.listMessages({
        workspaceId: "ws-1",
        threadId: "team-thread",
      });
      expect(afterEnded).toHaveLength(1);
    } finally {
      await chats.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("joinedSharedChannelForTarget", () => {
  it("resolves a joined channel by channel or thread and ignores local channels", async () => {
    const { store: chats, root, seed } = await makeChats("ws-1");
    try {
      await seed({
        method: CHATS_METHOD.channelCreate,
        params: { channelId: "shared", name: "shared", kind: "channel", nowMs: 1 },
      });
      const sharedWire = await chats.getChannelWireId({
        workspaceId: "ws-1",
        channelId: "shared",
      });
      expect(sharedWire).not.toBeNull();
      await seed({
        method: CHATS_METHOD.threadStart,
        idempotencyKey: "shared-thread:shared-message",
        params: {
          channelId: "shared",
          threadId: "shared-thread",
          messageId: "shared-message",
          authorKind: "human",
          authorDisplayName: "Member",
          body: "seeded",
          nowMs: 2,
        },
      });
      await seed({
        method: CHATS_METHOD.channelCreate,
        params: { channelId: "local", name: "local", kind: "channel", nowMs: 3 },
      });
      const rows = [joined({ channelWireId: sharedWire!, relayUrl: "https://relay.one" })];

      await expect(
        joinedSharedChannelForTarget({
          workspaceId: "ws-1",
          sharedChannels: rows,
          store: chats,
          target: { channelId: "shared" },
        }),
      ).resolves.toEqual(rows[0]);
      await expect(
        joinedSharedChannelForTarget({
          workspaceId: "ws-1",
          sharedChannels: rows,
          store: chats,
          target: { threadId: "shared-thread" },
        }),
      ).resolves.toEqual(rows[0]);
      await expect(
        joinedSharedChannelForTarget({
          workspaceId: "ws-1",
          sharedChannels: rows,
          store: chats,
          target: { channelId: "local" },
        }),
      ).resolves.toBeNull();
    } finally {
      await chats.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
