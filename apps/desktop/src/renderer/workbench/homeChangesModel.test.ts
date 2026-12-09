import { describe, expect, it, vi } from "vitest";
import { markObjectSeen, markWorkspaceSeen } from "@dohc/workspace-contracts/last-seen";
import type {
  EngineMomentRecord,
  ListHistoryResult,
  TimelineEntry,
} from "../../ipc/bridgeContract";
import {
  MAX_HOME_CHANGES_SHOWN,
  MAX_HOME_HISTORY_PAGES,
  deriveHomeChanges,
  readHomeHistoryEntries,
  tabPathToLastSeenKey,
} from "./homeChangesModel";

function fileEntry(overrides: Partial<EngineMomentRecord> = {}): TimelineEntry {
  return {
    kind: "file",
    moment: {
      id: "m-1",
      versionId: "main",
      path: "notes/plan.md",
      recordedAtMs: 2_000,
      operation: "write",
      origin: "api",
      agentAuthorName: "Claude",
      authors: [{ kind: "agent", agentId: "claude", agentName: "Claude" }],
      authorPresentations: [{ group: "agent", hue: "teal", self: false, agentId: "claude" }],
      momentOrder: 1,
      ...overrides,
    },
  };
}

function collectionEntry(
  overrides: Partial<Extract<TimelineEntry, { kind: "collection" }>> = {},
): TimelineEntry {
  return {
    kind: "collection",
    datasetId: "11111111-1111-4111-8111-111111111111",
    name: "Tasks",
    sortAtMs: 2_500,
    change: {
      revision: 3,
      operation: "createTask",
      callerReference: null,
      recordedAtMs: 2_500,
      approvedRevisionHash: "a".repeat(64),
      changesetBytes: 120,
      attachmentCount: 0,
      actor: { kind: "agent", agentId: "claude" },
      by: { kind: "agent", name: "Claude" },
    },
    ...overrides,
  };
}

describe("homeChangesModel", () => {
  it("groups App edits, includes pages/Collections/deleted files, and hides own edits", () => {
    const cursor = markWorkspaceSeen(null, 1_000);
    const entries: TimelineEntry[] = [
      fileEntry({ id: "m-app-1", path: "apps/budget/src/App.tsx", recordedAtMs: 3_000 }),
      fileEntry({ id: "m-app-2", path: "apps/budget/src/styles.css", recordedAtMs: 2_900 }),
      collectionEntry(),
      fileEntry({
        id: "m-own",
        path: "notes/mine.md",
        recordedAtMs: 2_800,
        origin: "local-file",
        agentAuthorName: undefined,
        personAuthorName: "Ice",
        authors: [{ kind: "human", humanId: "user-ice" }],
        authorPresentations: [{ group: "person", hue: "blue", self: true }],
      }),
      fileEntry({
        id: "m-collab",
        path: "notes/shared.md",
        recordedAtMs: 2_200,
        origin: "sync",
        agentAuthorName: undefined,
        namedAuthor: { userId: "user-sam", label: "Sam" },
        authors: [{ kind: "named", userId: "user-sam", grantId: "grant-1", grantGeneration: 1 }],
        authorPresentations: [{ group: "person", hue: "amber", self: false }],
      }),
      fileEntry({
        id: "m-renamed-or-missing",
        path: "notes/renamed-away.md",
        recordedAtMs: 1_900,
        operation: "write",
      }),
      fileEntry({
        id: "m-deleted",
        path: "notes/old.md",
        recordedAtMs: 1_800,
        operation: "delete",
      }),
      fileEntry({ id: "m-before-cursor", path: "notes/earlier.md", recordedAtMs: 900 }),
    ];

    const feed = deriveHomeChanges({
      entries,
      cursor,
      apps: [{ root: "apps/budget", title: "Budget tracker", icon: "💰" }],
      collectionFolders: new Set(["inbox"]),
      dataCollections: [
        {
          datasetId: "11111111-1111-4111-8111-111111111111",
          datasetPath: "tasks/dataset.json",
          tableId: "tasks",
          name: "Tasks",
        },
      ],
      files: [
        { path: "notes/mine.md", kind: "file" },
        { path: "notes/shared.md", kind: "file" },
      ],
      currentUserId: "user-ice",
    });

    expect(
      feed.items.map((item) => [item.key, item.title, item.subtitle, item.authorLabel]),
    ).toEqual([
      ["app:apps/budget", "Budget tracker", "2 files", "Claude"],
      ["dataset:11111111-1111-4111-8111-111111111111", "Tasks", undefined, "Claude"],
      ["file:notes/shared.md", "shared", "notes", "Sam"],
      ["file:notes/renamed-away.md", "renamed-away", "notes", "Claude"],
      ["file:notes/old.md", "old", "notes", "Claude"],
    ]);
    expect(feed.items[3]?.deleted).toBe(true);
    expect(feed.items[3]?.openTarget).toEqual({
      kind: "moment",
      momentId: "m-renamed-or-missing",
      path: "notes/renamed-away.md",
    });
    expect(feed.items[4]?.deleted).toBe(true);
    expect(feed.items[4]?.openTarget).toEqual({
      kind: "moment",
      momentId: "m-deleted",
      path: "notes/old.md",
    });
    expect(feed.newestUnseenAtMs).toBe(3_000);
  });

  it("clears only the viewed object when marked seen individually", () => {
    const base = markWorkspaceSeen(null, 1_000);
    const viewedOne = markObjectSeen(base, "file:notes/a.md", 2_500);
    const feed = deriveHomeChanges({
      entries: [
        fileEntry({ id: "1", path: "notes/a.md", recordedAtMs: 2_000 }),
        fileEntry({ id: "2", path: "notes/b.md", recordedAtMs: 2_000 }),
      ],
      cursor: viewedOne,
      apps: [],
      collectionFolders: new Set(),
      dataCollections: [],
      files: [
        { path: "notes/a.md", kind: "file" },
        { path: "notes/b.md", kind: "file" },
      ],
    });
    expect(feed.items.map((item) => item.key)).toEqual(["file:notes/b.md"]);
  });

  it("caps shown items, omits Collection entries on received shares, and maps tab paths", () => {
    const entries = Array.from({ length: MAX_HOME_CHANGES_SHOWN + 3 }, (_, i) =>
      fileEntry({ id: `m-${i}`, path: `notes/doc-${i}.md`, recordedAtMs: 5_000 - i * 10 }),
    );
    const feed = deriveHomeChanges({
      entries: [collectionEntry(), ...entries],
      cursor: markWorkspaceSeen(null, 1_000),
      apps: [],
      collectionFolders: new Set(),
      dataCollections: [],
      files: null,
      receivedShare: true,
    });
    expect(feed.items).toHaveLength(MAX_HOME_CHANGES_SHOWN);
    expect(feed.moreCount).toBe(3);
    expect(feed.unseenAtByKey.size).toBe(MAX_HOME_CHANGES_SHOWN + 3);
    expect(feed.items.every((item) => item.kind === "file")).toBe(true);

    expect(tabPathToLastSeenKey("tab://home", { dataCollections: [] })).toBeNull();
    expect(tabPathToLastSeenKey("notes/plan.md", { dataCollections: [] })).toBe(
      "file:notes/plan.md",
    );
  });

  it("pages listHistory up to MAX_HOME_HISTORY_PAGES and stops early once reaching workspaceSeenAtMs", async () => {
    const makePage = (pageNum: number, oldestTs: number, hasNext: boolean): ListHistoryResult => ({
      status: "ready",
      workspaceId: "ws-1",
      versionId: "main",
      entries: [fileEntry({ id: `m-${pageNum}`, path: `p-${pageNum}.md`, recordedAtMs: oldestTs })],
      nextCursor: hasNext
        ? {
            format: 1,
            workspaceId: "ws-1",
            versionId: "main",
            object: null,
            engine: null,
            engineDone: false,
            collections: [],
            omittedSources: 0,
          }
        : null,
      unavailableSources: [],
      omittedSources: 0,
      completeness: "complete",
    });

    const earlyStop = vi
      .fn()
      .mockResolvedValueOnce(makePage(1, 5_000, true))
      .mockResolvedValueOnce(makePage(2, 900, true));
    const stopped = await readHomeHistoryEntries({
      workspaceId: "ws-1",
      workspaceSeenAtMs: 1_000,
      listHistory: earlyStop,
    });
    expect(earlyStop).toHaveBeenCalledTimes(2);
    expect(stopped.truncatedByPageLimit).toBe(false);

    const capped = vi.fn(async () => makePage(1, 5_000, true));
    const hitCap = await readHomeHistoryEntries({
      workspaceId: "ws-1",
      workspaceSeenAtMs: 1_000,
      listHistory: capped,
    });
    expect(capped).toHaveBeenCalledTimes(MAX_HOME_HISTORY_PAGES);
    expect(hitCap.truncatedByPageLimit).toBe(true);
  });
});
