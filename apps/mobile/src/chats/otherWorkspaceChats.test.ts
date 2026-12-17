import { afterEach, describe, expect, it, vi } from "vitest";
import type { AccountWorkspace } from "../server/api";
import { createCacheRows, type CacheRows, type SavedView } from "../server/cacheRows";
import { keptDisk } from "../server/testKeptDisk";
import { cacheScope, views } from "../server/workspaceData";
import type { ChatGroup } from "../server/workspaceReads";
import { buildOtherWorkspaceSections, readOtherWorkspaceChats } from "./otherWorkspaceChats";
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
});
