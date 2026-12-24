import { describe, expect, it, vi } from "vitest";
import { queryWorkspaceSearchDaemon } from "./workspaceSearchDaemon";

describe("queryWorkspaceSearchDaemon", () => {
  it("reads bounded daemon pages and preserves the renderer result contract", async () => {
    const queryPage = vi
      .fn()
      .mockResolvedValueOnce({
        results: [
          {
            surface: "file",
            path: "notes/first.md",
            title: "notes/first.md",
            line: 2,
            preview: "é needle",
            matchStart: 3,
            matchEnd: 9,
            threadId: null,
            objectId: "object-first",
          },
        ],
        nextCursor: "page-2",
        versionId: "main",
        restartRequired: false,
      })
      .mockResolvedValueOnce({
        results: [
          {
            surface: "chat",
            path: "chat/thread-1",
            title: "Thread one",
            line: 1,
            preview: "needle",
            matchStart: 0,
            matchEnd: 6,
            threadId: "thread-1",
            objectId: null,
          },
        ],
        nextCursor: null,
        versionId: "main",
        restartRequired: false,
      });

    const results = await queryWorkspaceSearchDaemon({
      daemon: { queryPage },
      query: "needle",
      limit: 50,
      isCurrent: () => true,
    });

    expect(results).toHaveLength(2);
    expect(results?.[0]).toMatchObject({
      path: "notes/first.md",
      matchStart: 2,
      matchEnd: 8,
    });
    expect(queryPage).toHaveBeenNthCalledWith(1, { query: "needle", limit: 50 });
    expect(queryPage).toHaveBeenNthCalledWith(2, { query: "needle", limit: 50, cursor: "page-2" });
  });

  it("restarts from page one when the active version changes", async () => {
    const queryPage = vi
      .fn()
      .mockResolvedValueOnce({
        results: [
          {
            surface: "file",
            path: "first.md",
            title: "first.md",
            line: 1,
            preview: "needle",
            matchStart: 0,
            matchEnd: 6,
            threadId: null,
            objectId: "first",
          },
        ],
        nextCursor: "old-generation",
        versionId: "main",
        restartRequired: false,
      })
      .mockResolvedValueOnce({
        results: [],
        nextCursor: null,
        versionId: "feature",
        restartRequired: true,
      })
      .mockResolvedValueOnce({
        results: [
          {
            surface: "file",
            path: "replacement.md",
            title: "replacement.md",
            line: 1,
            preview: "needle",
            matchStart: 0,
            matchEnd: 6,
            threadId: null,
            objectId: "replacement",
          },
        ],
        nextCursor: null,
        versionId: "feature",
        restartRequired: false,
      });

    const results = await queryWorkspaceSearchDaemon({
      daemon: { queryPage },
      query: "needle",
      limit: 50,
      isCurrent: () => true,
    });

    expect(results?.map((result) => result.path)).toEqual(["replacement.md"]);
    expect(queryPage).toHaveBeenNthCalledWith(3, { query: "needle", limit: 50 });
  });
});
