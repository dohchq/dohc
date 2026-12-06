import { afterEach, describe, expect, it, vi } from "vitest";
import type { AccountWorkspace } from "../server/api";
import { createCacheRows, type CacheRows, type SavedView } from "../server/cacheRows";
import { keptDisk } from "../server/testKeptDisk";
import { cacheScope, createReadCache, views } from "../server/workspaceData";
import type { ChatGroup } from "../server/workspaceReads";
import {
  buildOtherWorkspaceSections,
  otherChatWorkspaces,
  readOtherWorkspaceChats,
} from "./otherWorkspaceChats";

const made: CacheRows[] = [];
afterEach(async () => {
  for (const files of made.splice(0)) await files.flush();
});

function workspace(
  workspaceId: string,
  name: string,
  overrides: Partial<AccountWorkspace> = {},
): AccountWorkspace {
  return {
    workspaceId,
    name,
    role: "owner",
    showOnPhone: true,
    canOpen: true,
    ...overrides,
  };
}

function group(
  id: string,
  name: string,
  kind: ChatGroup["kind"] = "group",
  overrides: Partial<ChatGroup> = {},
): ChatGroup {
  return {
    id,
    name,
    kind,
    threadIds: [`t-${id}`],
    unreadCount: 0,
    unreadThreadIds: [],
    unreadByThread: {},
    messagesByThread: {},
    ...overrides,
  };
}

const savedChats = (groups: readonly ChatGroup[]): SavedView => ({
  id: views.chats.id,
  value: groups,
  cursor: "0.3.1",
  stale: false,
});

describe("mobile cross-workspace chats from cache.db", () => {
  it("reads other showOnPhone && canOpen workspaces strictly from cache.db with zero network calls and strips unread counts", async () => {
    const disk = keptDisk();
    const files = createCacheRows(disk.cache.launch(), { now: () => 100 });
    made.push(files);

    const signIn = {
      origin: "https://relay.example",
      userId: "user-1",
      isCurrent: () => true,
    };
    const wsA = workspace("ws-a", "Alpha");
    const wsB = workspace("ws-b", "Beta");
    const wsC = workspace("ws-c", "Gamma");
    const wsHidden = workspace("ws-hidden", "Hidden", { showOnPhone: false });
    const wsClosed = workspace("ws-closed", "NotSynced", { canOpen: false });
    const wsJoined = workspace("ws-joined", "SharedTeam", { role: "member" });
    const list = [wsA, wsB, wsC, wsHidden, wsClosed, wsJoined];

    // Populate cache.db for wsB (with unread counts and an archived chat), wsHidden, wsClosed, wsJoined, and another account.
    files.write(cacheScope(signIn, "ws-b"), () => ({
      views: [
        savedChats([
          group("g-agent", "Assistant", "agent", { unreadCount: 4 }),
          group("g-design", "design", "group", { unreadCount: 9 }),
          group("g-old", "Old Agent", "agent", { unreadCount: 2, archived: true }),
        ]),
      ],
    }));
    files.write(cacheScope(signIn, "ws-hidden"), () => ({
      views: [savedChats([group("g-h", "secret-hidden")])],
    }));
    files.write(cacheScope(signIn, "ws-closed"), () => ({
      views: [savedChats([group("g-cl", "secret-closed")])],
    }));
    files.write(cacheScope(signIn, "ws-joined", "member"), () => ({
      views: [savedChats([group("g-team", "announcements", "group", { unreadCount: 3 })])],
    }));
    // Different account's cache under same workspace ID ws-c must never bleed in.
    files.write(
      cacheScope({ origin: "https://relay.example", userId: "user-other" }, "ws-c"),
      () => ({ views: [savedChats([group("g-leak", "other-account-secret")])] }),
    );
    await files.flush();

    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const read = await readOtherWorkspaceChats({
        signIn,
        workspaces: list,
        currentWorkspaceId: "ws-a",
        cacheRows: files,
      });

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(read).not.toBeNull();
      expect([...read!.keys()].sort()).toEqual(["ws-b", "ws-joined"]);

      const sections = buildOtherWorkspaceSections(list, "ws-a", read!);
      expect(sections.map((s) => s.title)).toEqual(["Beta", "Gamma", "SharedTeam"]);
      expect(sections.every((s) => s.defaultCollapsed && s.otherWorkspace)).toBe(true);

      // Beta: cached Groups then Agents, archived excluded, unread & count stripped.
      const beta = sections[0]!;
      expect(beta.openAction).toBeUndefined();
      expect(beta.rows).toEqual([
        { id: "g-design", kind: "group", name: "design", unread: false, workspaceId: "ws-b" },
        { id: "g-agent", kind: "agent", name: "Assistant", unread: false, workspaceId: "ws-b" },
      ]);
      expect(beta.rows.every((r) => r.unread === false && r.count === undefined)).toBe(true);

      // Gamma: uncached for this account (other account's row ignored) -> "Open to load chats".
      const gamma = sections[1]!;
      expect(gamma.rows).toEqual([]);
      expect(gamma.openAction).toEqual({
        workspaceId: "ws-c",
        label: "Open to load chats",
      });

      // SharedTeam: joined role scope matched, unread stripped.
      const shared = sections[2]!;
      expect(shared.rows).toEqual([
        {
          id: "g-team",
          kind: "group",
          name: "announcements",
          unread: false,
          workspaceId: "ws-joined",
        },
      ]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("reads recently visited workspaces from in-memory ReadCache before debounced SQLite flush", async () => {
    const disk = keptDisk();
    const files = createCacheRows(disk.cache.launch(), { now: () => 100 });
    made.push(files);
    const cache = createReadCache(files);

    const signIn = { origin: "https://relay.example", userId: "user-1", isCurrent: () => true };
    const wsA = workspace("ws-a", "Alpha");
    const wsB = workspace("ws-b", "Beta");

    cache.set(cacheScope(signIn, "ws-b"), {
      view: views.chats,
      value: [group("g-mem", "fresh-chat", "group", { unreadCount: 5 })],
      cursor: "0.1.0",
      stale: false,
    });

    const read = await readOtherWorkspaceChats({
      signIn,
      workspaces: [wsA, wsB],
      currentWorkspaceId: "ws-a",
      cacheRows: files,
      memoryCache: cache,
    });
    expect(read?.get("ws-b")?.map((g) => g.name)).toEqual(["fresh-chat"]);
  });

  it("fences against sign-out and account-switch races via SignIn.isCurrent()", async () => {
    let current = true;
    const signIn = { origin: "https://relay.example", userId: "user-1", isCurrent: () => current };
    const wsA = workspace("ws-a", "Alpha");
    const wsB = workspace("ws-b", "Beta");

    let resolveRead!: (map: ReadonlyMap<string, SavedView>) => void;
    const cacheRows: Pick<CacheRows, "readViews"> = {
      readViews: () =>
        new Promise((resolve) => {
          resolveRead = resolve;
        }),
    };

    const pending = readOtherWorkspaceChats({
      signIn,
      workspaces: [wsA, wsB],
      currentWorkspaceId: "ws-a",
      cacheRows,
    });

    // Sign out while cache.db read is in flight.
    current = false;
    resolveRead(new Map([[cacheScope(signIn, "ws-b"), savedChats([group("g-1", "stale")])]]));

    await expect(pending).resolves.toBeNull();

    // Already signed out before read starts: returns null immediately without reading.
    const spy = vi.fn();
    await expect(
      readOtherWorkspaceChats({
        signIn,
        workspaces: [wsA, wsB],
        currentWorkspaceId: "ws-a",
        cacheRows: { readViews: spy },
      }),
    ).resolves.toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });

  it("handles zero-workspace state, cached-empty workspaces, and role changes cleanly", async () => {
    const disk = keptDisk();
    const files = createCacheRows(disk.cache.launch(), { now: () => 100 });
    made.push(files);
    const signIn = { origin: "https://relay.example", userId: "user-1", isCurrent: () => true };

    // Zero eligible workspaces (current === null).
    expect(otherChatWorkspaces([], null)).toEqual([]);
    expect(buildOtherWorkspaceSections([], null, new Map())).toEqual([]);

    // Cached empty workspace vs role-changed workspace.
    const wsA = workspace("ws-a", "Alpha");
    const wsEmpty = workspace("ws-empty", "Empty");
    const wsChangedRole = workspace("ws-role", "Team", { role: "member" });
    files.write(cacheScope(signIn, "ws-empty"), () => ({ views: [savedChats([])] }));
    // Cached under old role "admin", now "member" -> must not leak admin cache.
    files.write(cacheScope(signIn, "ws-role", "admin"), () => ({
      views: [savedChats([group("g-admin", "admin-only")])],
    }));
    await files.flush();

    const read = await readOtherWorkspaceChats({
      signIn,
      workspaces: [wsA, wsEmpty, wsChangedRole],
      currentWorkspaceId: "ws-a",
      cacheRows: files,
    });
    const sections = buildOtherWorkspaceSections([wsA, wsEmpty, wsChangedRole], "ws-a", read!);
    // Empty cached workspace has no openAction (it IS cached, just empty).
    expect(sections[0]).toMatchObject({ title: "Empty", rows: [] });
    expect(sections[0]?.openAction).toBeUndefined();
    // Role-changed workspace is uncached -> shows "Open to load chats".
    expect(sections[1]).toMatchObject({
      title: "Team",
      rows: [],
      openAction: { workspaceId: "ws-role", label: "Open to load chats" },
    });
  });

  it("readViews does not bump LRU used_at and skips corrupt rows gracefully", async () => {
    let tick = 100;
    const disk = keptDisk();
    const files = createCacheRows(disk.cache.launch(), { now: () => tick });
    made.push(files);
    const scope = cacheScope({ origin: "https://relay.example", userId: "u-1" }, "ws-b");
    const badScope = cacheScope({ origin: "https://relay.example", userId: "u-1" }, "ws-bad");

    files.write(scope, () => ({ views: [savedChats([group("g-1", "general")])] }));
    await files.flush();
    disk.cache.sql(
      "INSERT INTO view_rows (scope, view_id, value, cursor, stale, prefetched, bytes, listing, updated_at) VALUES (?, 'chats', '{corrupt', '0.1.0', 0, 0, 8, 1, 1)",
      badScope,
    );

    tick = 9999;
    const rows = await files.readViews([scope, badScope], views.chats.id);
    expect(rows.has(scope)).toBe(true);
    expect(rows.has(badScope)).toBe(false);

    // Flush another write and verify ws-b's used_at was NOT bumped to 9999 by readViews.
    const otherScope = cacheScope({ origin: "https://relay.example", userId: "u-1" }, "ws-x");
    files.write(otherScope, () => ({ views: [savedChats([])] }));
    await files.flush();
    const [meta] = disk.cache.sql("SELECT used_at FROM scopes WHERE scope = ?", scope);
    expect(Number(meta?.used_at)).toBe(100);
  });
});
