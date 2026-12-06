import { workspaceWords } from "@dohc/interface-words/workspace";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AccountWorkspace } from "../server/api";
import { createCacheRows, type CacheRows, type SavedView } from "../server/cacheRows";
import { keptDisk } from "../server/testKeptDisk";
import { cacheScope, createReadCache, views } from "../server/workspaceData";
import type { ChatGroup } from "../server/workspaceReads";
import {
  buildChatsListItems,
  buildOtherWorkspaceSections,
  otherChatWorkspaces,
  readOtherWorkspaceChats,
} from "./otherWorkspaceChats";
import type { ChatRowData } from "./types";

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

const toRow = (g: ChatGroup, workspaceId: string): ChatRowData => ({
  id: g.id,
  kind: g.kind === "dm" ? "person" : g.kind,
  name: g.name,
  unread: g.unreadCount > 0,
  ...(g.unreadCount > 0 ? { count: g.unreadCount } : {}),
  workspaceId,
});

describe("mobile cross-workspace chats strictly from cache.db", () => {
  it("reads other showOnPhone && canOpen workspaces strictly from cache.db with zero network calls, strips unread counts, and omits legacy DMs", async () => {
    const disk = keptDisk();
    const files = createCacheRows(disk.cache.launch(), { now: () => 100 });
    made.push(files);

    const signIn = { origin: "https://relay.example", userId: "user-1", isCurrent: () => true };
    const wsA = workspace("ws-a", "Alpha");
    const wsB = workspace("ws-b", "Beta");
    const wsC = workspace("ws-c", "Gamma");
    const wsHidden = workspace("ws-hidden", "Hidden", { showOnPhone: false });
    const wsClosed = workspace("ws-closed", "NotSynced", { canOpen: false });
    const wsJoined = workspace("ws-joined", "SharedTeam", { role: "member" });
    const list = [wsA, wsB, wsC, wsHidden, wsClosed, wsJoined];

    files.write(cacheScope(signIn, "ws-b"), () => ({
      views: [
        savedChats([
          group("g-agent", "Assistant", "agent", { unreadCount: 4 }),
          group("g-dm", "Legacy Person", "dm", { unreadCount: 6 }),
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
      expect([...read!.keys()].sort()).toEqual(
        [cacheScope(signIn, "ws-b"), cacheScope(signIn, "ws-joined", "member")].sort(),
      );

      const sections = buildOtherWorkspaceSections(signIn, list, "ws-a", read!, toRow);
      expect(sections.map((s) => s.title)).toEqual(["Beta", "Gamma", "SharedTeam"]);
      expect(sections.every((s) => s.defaultCollapsed && s.workspaceId)).toBe(true);

      // Beta: Groups then Agents, archived & legacy dm excluded, unread & count stripped.
      expect(sections[0]?.rows).toEqual([
        { id: "g-design", kind: "group", name: "design", unread: false, workspaceId: "ws-b" },
        { id: "g-agent", kind: "agent", name: "Assistant", unread: false, workspaceId: "ws-b" },
      ]);

      // Gamma: uncached for this account -> rows: null ("Open to load chats").
      expect(sections[1]?.rows).toBeNull();

      // SharedTeam: member scope matched, unread stripped.
      expect(sections[2]?.rows).toEqual([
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

  it("B4: does not read rows that exist only in in-memory ReadCache and are not persisted in cache.db", async () => {
    const disk = keptDisk();
    const files = createCacheRows(disk.cache.launch(), { now: () => 100 });
    made.push(files);
    const memoryCache = createReadCache(files);

    const signIn = { origin: "https://relay.example", userId: "user-1", isCurrent: () => true };
    const wsA = workspace("ws-a", "Alpha");
    const wsB = workspace("ws-b", "Beta");

    // Put ws-b into memory ReadCache WITHOUT flushing to cache.db.
    memoryCache.set(cacheScope(signIn, "ws-b"), {
      view: views.chats,
      value: [group("g-mem", "unflushed-chat", "group", { unreadCount: 5 })],
      cursor: "0.1.0",
      stale: false,
    });

    const beforeFlush = await readOtherWorkspaceChats({
      signIn,
      workspaces: [wsA, wsB],
      currentWorkspaceId: "ws-a",
      cacheRows: files,
    });
    expect(beforeFlush?.size).toBe(0);
    expect(
      buildOtherWorkspaceSections(signIn, [wsA, wsB], "ws-a", beforeFlush!, toRow)[0]?.rows,
    ).toBeNull();

    // Once flushed to cache.db, ws-b IS read from cache.db.
    await files.flush();
    const afterFlush = await readOtherWorkspaceChats({
      signIn,
      workspaces: [wsA, wsB],
      currentWorkspaceId: "ws-a",
      cacheRows: files,
    });
    expect(
      buildOtherWorkspaceSections(signIn, [wsA, wsB], "ws-a", afterFlush!, toRow)[0]?.rows?.map(
        (r) => r.name,
      ),
    ).toEqual(["unflushed-chat"]);
  });

  it("B3: keying by full cacheScope immediately hides old-role rows synchronously on role downgrade before SQLite re-reads", async () => {
    const disk = keptDisk();
    const files = createCacheRows(disk.cache.launch(), { now: () => 100 });
    made.push(files);
    const signIn = { origin: "https://relay.example", userId: "user-1", isCurrent: () => true };

    const wsA = workspace("ws-a", "Alpha");
    const wsTeamAdmin = workspace("ws-team", "Team", { role: "admin" });
    const wsTeamMember = workspace("ws-team", "Team", { role: "member" });

    files.write(cacheScope(signIn, "ws-team", "admin"), () => ({
      views: [savedChats([group("g-admin", "admin-only", "group")])],
    }));
    await files.flush();

    // Initial read while role is admin caches under the admin scope.
    const adminMap = await readOtherWorkspaceChats({
      signIn,
      workspaces: [wsA, wsTeamAdmin],
      currentWorkspaceId: "ws-a",
      cacheRows: files,
    });
    expect(
      buildOtherWorkspaceSections(
        signIn,
        [wsA, wsTeamAdmin],
        "ws-a",
        adminMap!,
        toRow,
      )[0]?.rows?.map((r) => r.name),
    ).toEqual(["admin-only"]);

    // Role downgrades to member BEFORE the replacement SQLite read finishes:
    // passing the previous adminMap with wsTeamMember immediately misses synchronously!
    expect(
      buildOtherWorkspaceSections(signIn, [wsA, wsTeamMember], "ws-a", adminMap!, toRow)[0]?.rows,
    ).toBeNull();
  });

  it("fences against sign-out and account-switch races via SignIn.isCurrent()", async () => {
    let current = true;
    const signIn = { origin: "https://relay.example", userId: "user-1", isCurrent: () => current };
    const wsA = workspace("ws-a", "Alpha");
    const wsB = workspace("ws-b", "Beta");

    let resolveRead!: (saved: SavedView | null) => void;
    const cacheRows: Pick<CacheRows, "readView"> = {
      readView: () =>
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

    current = false;
    resolveRead(savedChats([group("g-1", "stale")]));
    await expect(pending).resolves.toBeNull();

    const spy = vi.fn();
    await expect(
      readOtherWorkspaceChats({
        signIn,
        workspaces: [wsA, wsB],
        currentWorkspaceId: "ws-a",
        cacheRows: { readView: spy },
      }),
    ).resolves.toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });

  it("B5: preserves active loading/error/empty state alongside Other workspaces label and sections", () => {
    const signIn = { origin: "https://relay.example", userId: "user-1" };
    const wsA = workspace("ws-a", "Alpha");
    const wsB = workspace("ws-b", "Beta");
    const wsEmpty = workspace("ws-empty", "Empty");
    const byScope = new Map<string, readonly ChatGroup[]>([[cacheScope(signIn, "ws-empty"), []]]);
    const otherSections = buildOtherWorkspaceSections(
      signIn,
      [wsA, wsB, wsEmpty],
      "ws-a",
      byScope,
      toRow,
    );

    // 1. Active workspace has groups = [] (sections = []): keeps { type: "state" } (No chats) AND renders "Other workspaces" label + sections.
    const emptyActive = buildChatsListItems({
      sections: [],
      otherSections,
      toggled: new Set(["ws:ws-b", "ws:ws-empty"]),
    });
    expect(emptyActive.map((item) => item.type)).toEqual([
      "state",
      "groupLabel",
      "header",
      "openAction",
      "header",
      "emptySection",
    ]);
    expect(emptyActive[1]).toEqual({
      type: "groupLabel",
      key: "other-workspaces",
      title: workspaceWords.otherWorkspaces,
    });
    expect(emptyActive[3]).toEqual({
      type: "openAction",
      key: "open-ws-b",
      workspaceId: "ws-b",
    });

    // 2. Active workspace loading or failed (sections = null): keeps { type: "state" } (HoldRow / RetryRow) AND renders "Other workspaces".
    const failedActive = buildChatsListItems({
      sections: null,
      otherSections,
      toggled: new Set(),
    });
    expect(failedActive.map((item) => item.type)).toEqual([
      "state",
      "groupLabel",
      "header",
      "header",
    ]);

    // 3. Zero-workspace state (current === null, no eligible workspaces).
    expect(otherChatWorkspaces([], null)).toEqual([]);
    expect(buildOtherWorkspaceSections(signIn, [], null, new Map(), toRow)).toEqual([]);

    // 4. Sol polish: active workspace loading/empty alongside non-empty directSection preserves { type: "state" }.
    const directSection = {
      key: "direct-people",
      title: workspaceWords.people,
      rows: [
        { id: "dm-1", kind: "person" as const, name: "Alex", unread: false, direct: true as const },
      ],
    };
    const loadingWithDms = buildChatsListItems({
      sections: [directSection],
      otherSections,
      showActiveState: true,
      toggled: new Set(),
    });
    expect(loadingWithDms.map((item) => item.type)).toEqual([
      "header",
      "row",
      "state",
      "groupLabel",
      "header",
      "header",
    ]);
  });

  it("B3: onViewWritten notifies after a deferred cacheRows write commits so B re-reads A's persisted cache.db rows", async () => {
    const disk = keptDisk();
    const files = createCacheRows(disk.cache.launch(), { now: () => 100 });
    made.push(files);
    const memoryCache = createReadCache(files);

    const signIn = { origin: "https://relay.example", userId: "user-1", isCurrent: () => true };
    const wsA = workspace("ws-a", "Alpha");
    const wsB = workspace("ws-b", "Beta");

    // Simulate leaving workspace A while its cacheRows write is still deferred (not yet in cache.db).
    memoryCache.set(cacheScope(signIn, "ws-a"), {
      view: views.chats,
      value: [group("g-alpha", "alpha-group", "group", { unreadCount: 2 })],
      cursor: "0.2.0",
      stale: false,
    });

    let notifications = 0;
    const unsubscribe = files.onViewWritten!(views.chats.id, () => {
      notifications += 1;
    });
    try {
      // Initial read from B while A's write is still deferred: strictly reads cache.db -> rows: null ("Open to load chats").
      const initial = await readOtherWorkspaceChats({
        signIn,
        workspaces: [wsA, wsB],
        currentWorkspaceId: "ws-b",
        cacheRows: files,
      });
      expect(notifications).toBe(0);
      expect(
        buildOtherWorkspaceSections(signIn, [wsA, wsB], "ws-b", initial!, toRow)[0]?.rows,
      ).toBeNull();

      // Once A's deferred cacheRows write commits, onViewWritten fires after the SQLite transaction commits.
      await files.flush();
      expect(notifications).toBe(1);

      const refreshed = await readOtherWorkspaceChats({
        signIn,
        workspaces: [wsA, wsB],
        currentWorkspaceId: "ws-b",
        cacheRows: files,
      });
      expect(
        buildOtherWorkspaceSections(signIn, [wsA, wsB], "ws-b", refreshed!, toRow)[0]?.rows,
      ).toEqual([
        { id: "g-alpha", kind: "group", name: "alpha-group", unread: false, workspaceId: "ws-a" },
      ]);
    } finally {
      unsubscribe();
    }
  });
});
