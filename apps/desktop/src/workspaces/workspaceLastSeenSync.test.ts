import { describe, expect, it, vi } from "vitest";
import type { WorkspaceLastSeenCursor } from "@dohc/workspace-contracts/last-seen";
import { fakeLocalStateOpens } from "../testing/preparedLocalState";
import { createTestScratch } from "./testTemp";
import {
  createWorkspaceLastSeenSync,
  type LastSeenSession,
  type LastSeenWorkspace,
} from "./workspaceLastSeenSync";

const engine = fakeLocalStateOpens();
let count = 0;

async function openedWorkspace(
  overrides: Partial<LastSeenWorkspace> = {},
): Promise<LastSeenWorkspace> {
  count += 1;
  const workspace: LastSeenWorkspace = {
    workspaceId: `ws-${count}`,
    rootPath: await createTestScratch("dohc-last-seen-sync-"),
    ...overrides,
  };
  await engine.open(workspace);
  return workspace;
}

describe("workspaceLastSeenSync", () => {
  it("works completely offline for local-only workspaces without calling the relay", async () => {
    let now = 10_000;
    const workspace = await openedWorkspace();
    const sync = createWorkspaceLastSeenSync({
      session: async () => null,
      onChanged: vi.fn(),
      onError: vi.fn(),
      nowMs: () => now,
      pushDebounceMs: 10,
    });

    const initial = await sync.getLastSeen(workspace);
    expect(initial).toEqual({
      cursor: { version: 1, workspaceSeenAtMs: 10_000, objects: {} },
      actorUserId: null,
    });

    now = 15_000;
    const marked = await sync.markLastSeen(workspace, {
      kind: "object",
      key: "file:notes/todo.md",
      atMs: 15_000,
    });
    expect(marked).toEqual({
      version: 1,
      workspaceSeenAtMs: 10_000,
      objects: { "file:notes/todo.md": 15_000 },
    });

    expect(await sync.getLastSeen(workspace)).toEqual({ cursor: marked, actorUserId: null });
  });

  it("initializes a local baseline when a synced workspace opens offline or against a 404 server", async () => {
    const onChanged = vi.fn();
    let online = false;
    const fetchMock = vi.fn<typeof fetch>(async () => {
      if (!online) throw new TypeError("offline");
      return new Response(
        JSON.stringify({
          ok: true,
          workspaceId: "ws-offline",
          cursor: {
            version: 1,
            workspaceSeenAtMs: 18_000,
            objects: { "file:notes/remote.md": 19_000 },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    const session: LastSeenSession = {
      credentials: {
        serverUrl: "https://drive.dohc.app",
        relayUrl: "https://relay.dohc.app",
        userId: "alice",
        email: "alice@dohc.test",
        token: "tok",
      },
      relay: { baseUrl: "https://relay.dohc.app", token: "tok", fetch: fetchMock },
      unauthorized: vi.fn(async () => {}),
    };
    const workspace = await openedWorkspace({
      workspaceId: "ws-offline",
      remote: { serverUrl: "https://drive.dohc.app", ownerUserId: "alice" },
    });
    const sync = createWorkspaceLastSeenSync({
      session: async () => session,
      onChanged,
      onError: vi.fn(),
      nowMs: () => 15_000,
      pushDebounceMs: 5,
    });

    expect(await sync.getLastSeen(workspace)).toEqual({ cursor: null, actorUserId: "alice" });
    await sync.flush();

    expect(onChanged).toHaveBeenCalledWith("ws-offline");
    expect(await sync.getLastSeen(workspace, { refresh: false })).toEqual({
      cursor: { version: 1, workspaceSeenAtMs: 15_000, objects: {} },
      actorUserId: "alice",
    });

    // When the relay becomes reachable later, its newer cursor merges monotonically.
    online = true;
    await sync.getLastSeen(workspace);
    await sync.flush();
    expect(await sync.getLastSeen(workspace, { refresh: false })).toEqual({
      cursor: {
        version: 1,
        workspaceSeenAtMs: 18_000,
        objects: { "file:notes/remote.md": 19_000 },
      },
      actorUserId: "alice",
    });
  });

  it("merges remote cursor on synced owned workspace and pushes local advances", async () => {
    let now = 20_000;
    const onChanged = vi.fn();
    let relayCursor: WorkspaceLastSeenCursor | null = {
      version: 1,
      workspaceSeenAtMs: 12_000,
      objects: { "file:notes/a.md": 14_000 },
    };
    const requests: { method: string; url: string; body?: unknown }[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ method, url, body });
      if (method === "PUT" && body && typeof body === "object" && "cursor" in body) {
        relayCursor = body.cursor as WorkspaceLastSeenCursor;
      }
      return new Response(
        JSON.stringify({ ok: true, workspaceId: "ws-owned", cursor: relayCursor }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    const session: LastSeenSession = {
      credentials: {
        serverUrl: "https://drive.dohc.app",
        relayUrl: "https://relay.dohc.app",
        userId: "alice",
        email: "alice@dohc.test",
        token: "tok",
      },
      relay: { baseUrl: "https://relay.dohc.app", token: "tok", fetch: fetchMock },
      unauthorized: vi.fn(async () => {}),
    };
    const workspace = await openedWorkspace({
      workspaceId: "ws-owned",
      remote: { serverUrl: "https://drive.dohc.app", ownerUserId: "alice" },
    });
    const sync = createWorkspaceLastSeenSync({
      session: async () => session,
      onChanged,
      onError: vi.fn(),
      nowMs: () => now,
      pushDebounceMs: 5,
    });

    expect(await sync.getLastSeen(workspace)).toEqual({ cursor: null, actorUserId: "alice" });
    await sync.flush();

    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      "GET https://relay.dohc.app/sync/account/workspaces/ws-owned/last-seen",
    ]);
    expect(onChanged).toHaveBeenCalledWith("ws-owned");
    expect(await sync.getLastSeen(workspace, { refresh: false })).toEqual({
      cursor: relayCursor,
      actorUserId: "alice",
    });

    now = 25_000;
    await sync.markLastSeen(workspace, {
      kind: "object",
      key: "file:notes/b.md",
      atMs: 25_000,
    });
    await sync.flush();

    expect(requests[1]).toMatchObject({
      method: "PUT",
      url: "https://relay.dohc.app/sync/account/workspaces/ws-owned/last-seen",
      body: {
        cursor: {
          version: 1,
          workspaceSeenAtMs: 12_000,
          objects: { "file:notes/a.md": 14_000, "file:notes/b.md": 25_000 },
        },
      },
    });
  });

  it("syncs joined workspace members against membersWorkspaceId without touching ended shares", async () => {
    const fetchMock = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            ok: true,
            workspaceId: "owner-ws",
            cursor: { version: 1, workspaceSeenAtMs: 5_000, objects: {} },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    const session: LastSeenSession = {
      credentials: {
        serverUrl: "https://drive.dohc.app",
        relayUrl: "https://relay.dohc.app",
        userId: "ben",
        email: "ben@dohc.test",
        token: "tok",
      },
      relay: { baseUrl: "https://relay.dohc.app", token: "tok", fetch: fetchMock },
      unauthorized: vi.fn(async () => {}),
    };
    const workspace = await openedWorkspace({
      workspaceId: "local-share-ws",
      shareView: {
        shareId: "share-1",
        granterEmail: "ana@dohc.test",
        genericChatWritable: true,
        grantedSelector: { paths: [], versionId: null, access: "edit", wholeWorkspace: true },
        relayUrl: "https://relay.dohc.app",
        recipientUserId: "ben",
        role: "member",
        membersWorkspaceId: "owner-ws",
      },
    });
    const sync = createWorkspaceLastSeenSync({
      session: async () => session,
      onChanged: vi.fn(),
      onError: vi.fn(),
      nowMs: () => 30_000,
      pushDebounceMs: 5,
    });

    await sync.getLastSeen(workspace);
    await sync.flush();

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(String(fetchMock.mock.calls[0]![0])).toBe(
      "https://relay.dohc.app/sync/account/workspaces/owner-ws/last-seen",
    );
    expect(await sync.getLastSeen(workspace, { refresh: false })).toEqual({
      cursor: { version: 1, workspaceSeenAtMs: 5_000, objects: {} },
      actorUserId: "ben",
    });
  });
});
