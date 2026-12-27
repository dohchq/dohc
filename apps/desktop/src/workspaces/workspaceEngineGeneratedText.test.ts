import { VERSIONED_METHOD, type Request } from "@dohc/workspace-engine-client";
import { VersionedLoopbackEngine } from "@dohc/workspace-engine-client/testing";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { mockLiveSessions } from "../testing/liveEngineSessions";
import { createFakeDaemonCapture } from "../testing/fakeDaemonCapture";
import { createTestScratch } from "./testTemp";
import {
  createDefaultDiskWriter,
  createWorkspaceEngineCapture as createAttachedWorkspaceEngineCapture,
  type WorkspaceEngineCaptureOptions,
} from "./workspaceEngineCapture";
import { formatChatBookmarkProjection } from "./chatBookmarkProjection";
import {
  archiveChatBookmarkProjection,
  writeChatBookmarkProjection,
} from "./chatBookmarkProjectionWrite";

function createWorkspaceEngineCapture(
  options: Omit<WorkspaceEngineCaptureOptions, "attachmentId">,
) {
  return createAttachedWorkspaceEngineCapture({
    ...options,
    attachmentId: Symbol(`test-workspace-attachment:${options.workspaceId}`),
  });
}

const roots: string[] = [];

function mockPublishingSessions(input: {
  rootPath: string;
  workspaceId: string;
  loopback: VersionedLoopbackEngine;
  requests?: Request[];
}) {
  const disk = createFakeDaemonCapture(input);
  const loopback = new Proxy(input.loopback, {
    get(target, property, receiver) {
      if (property !== "sendRequest") return Reflect.get(target, property, receiver);
      return async (request: Request) => {
        if (
          request.method === VERSIONED_METHOD.textWrite ||
          request.method === VERSIONED_METHOD.textWriteBlob
        ) {
          const response = await disk.sendRequest(request);
          if (response) return response;
        }
        return target.sendRequest(request);
      };
    },
  });
  return mockLiveSessions(loopback, input.requests);
}

async function root(): Promise<string> {
  const value = await createTestScratch("dohc-generated-text-");
  roots.push(value);
  return value;
}

async function write(rootPath: string, path: string, text: string): Promise<void> {
  const absolute = join(rootPath, path);
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, text, "utf8");
}

function bookmarkProjection(bookmarkId: string, title: string): string {
  return formatChatBookmarkProjection({
    bookmarkId,
    threadId: `thread-${bookmarkId}`,
    title,
    mode: "live",
    updatedAtMs: 1_000,
    messages: [],
  });
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("WorkspaceEngineCapture generated Markdown", () => {
  it("recovers an unclaimed archive across a crash and restores with fresh ownership", async () => {
    const rootPath = await root();
    const requests: Request[] = [];
    const capture = createWorkspaceEngineCapture({
      workspaceId: "generated-bookmark-archive-recovery-test",
      rootPath,
      rustEngineSessions: mockPublishingSessions({
        rootPath,
        workspaceId: "generated-bookmark-archive-recovery-test",
        loopback: new VersionedLoopbackEngine(),
        requests,
      }),
    });
    const legacyBookmark = {
      bookmarkId: "bookmark-disk-only-archive",
      destinationPath: "Bookmarks/Chats/disk-only-archive.md",
    };
    const legacyArchivedPath = "Bookmarks/Chats/Archived/disk-only-archive.md";
    await write(
      rootPath,
      legacyBookmark.destinationPath,
      bookmarkProjection(legacyBookmark.bookmarkId, "Disk-only legacy archive"),
    );
    const legacyArchived = await archiveChatBookmarkProjection({
      bookmark: legacyBookmark,
      archivedPath: legacyArchivedPath,
      capture,
    });
    expect(await capture.fileObjectIdForPath(legacyArchivedPath)).toBe(legacyArchived.objectId);
    await expect(
      readFile(join(rootPath, legacyBookmark.destinationPath), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });

    const bookmark = {
      bookmarkId: "bookmark-archive-recovery",
      destinationPath: "Bookmarks/Chats/recover-archive.md",
    };
    const archivedPath = "Bookmarks/Chats/Archived/recover-archive.md";
    const text = bookmarkProjection(bookmark.bookmarkId, "Before archive");
    const created = await writeChatBookmarkProjection({ bookmark, text, capture });

    // Preserve the local edit in History before archiving the canonical projection.
    const edited = bookmarkProjection(bookmark.bookmarkId, "Edited on disk");
    await write(rootPath, bookmark.destinationPath, edited);
    requests.length = 0;
    const archived = await archiveChatBookmarkProjection({
      bookmark,
      archivedPath,
      capture,
    });
    expect(archived.objectId).toBe(created.objectId);
    expect(requests).toContainEqual(
      expect.objectContaining({
        method: VERSIONED_METHOD.textWrite,
        params: expect.objectContaining({ path: bookmark.destinationPath, text: edited }),
      }),
    );
    expect(await readFile(join(rootPath, archivedPath), "utf8")).toBe(text);
    // Simulate a crash after rename but before markBookmarkReady persisted the
    // recovered object id. Recovery must recognize the archived side.
    requests.length = 0;
    const retried = await archiveChatBookmarkProjection({
      bookmark,
      archivedPath,
      capture,
    });
    expect(retried.objectId).toBe(created.objectId);
    expect(requests.some((request) => request.method === VERSIONED_METHOD.textRename)).toBe(false);

    // Reactivation clears the archived ownership in the store, so the active
    // path is a new projection while the archived object remains untouched.
    const restored = await writeChatBookmarkProjection({
      bookmark,
      text: bookmarkProjection(bookmark.bookmarkId, "Restored projection"),
      capture,
    });
    expect(restored.objectId).not.toBe(created.objectId);
    expect(await capture.fileObjectIdForPath(archivedPath)).toBe(created.objectId);
    expect(await capture.fileObjectIdForPath(bookmark.destinationPath)).toBe(restored.objectId);
    await capture.stop();
  });

  it("refuses unsafe, non-Markdown, and colliding first-create destinations", async () => {
    const rootPath = await root();
    const capture = createWorkspaceEngineCapture({
      workspaceId: "generated-path-test",
      rootPath,
      rustEngineSessions: mockPublishingSessions({
        rootPath,
        workspaceId: "generated-path-test",
        loopback: new VersionedLoopbackEngine(),
      }),
    });

    await expect(
      capture.writeGeneratedTextFile({ path: ".dohc/bookmark.md", text: "nope" }),
    ).rejects.toThrow(/safe visible Markdown path/u);
    await expect(
      capture.writeGeneratedTextFile({ path: "Bookmarks/Chats/bookmark.txt", text: "nope" }),
    ).rejects.toThrow(/safe visible Markdown path/u);

    await write(rootPath, "Bookmarks/Chats/existing.md", "user content\n");
    await expect(
      capture.writeGeneratedTextFile({
        path: "Bookmarks/Chats/existing.md",
        text: "generated content\n",
      }),
    ).rejects.toThrow(/already exists on disk/u);
    expect(await readFile(join(rootPath, "Bookmarks/Chats/existing.md"), "utf8")).toBe(
      "user content\n",
    );

    const input = { path: "Bookmarks/Chats/tracked.md", text: "generated content\n" };
    const existing = await capture.writeGeneratedTextFile(input);
    expect(await capture.writeGeneratedTextFile(input)).toEqual(existing);
    await expect(
      capture.writeGeneratedTextFile({ ...input, text: "different content\n" }),
    ).rejects.toThrow(/destination already exists/u);
    await expect(
      capture.writeGeneratedTextFile({
        ...input,
        expectedObjectId: existing.objectId,
        recoverExistingText: () => true,
      }),
    ).rejects.toThrow(/cannot use both/u);
    expect(await capture.fileObjectIdForPath(existing.path)).toBe(existing.objectId);
    expect(await readFile(join(rootPath, input.path), "utf8")).toBe(input.text);
    await capture.stop();
  });

  it("fails closed when an archive retry finds edited or binary source content", async () => {
    const scenarios: Array<{ name: string; replacement: string | Buffer }> = [
      { name: "edited", replacement: "# User edit after the failed archive\n" },
      { name: "binary", replacement: Buffer.from([0xff, 0x00, 0x01]) },
    ];

    for (const scenario of scenarios) {
      const rootPath = await root();
      const disk = createDefaultDiskWriter(rootPath);
      let failDelete = true;
      const capture = createWorkspaceEngineCapture({
        workspaceId: `generated-archive-${scenario.name}-source-test`,
        rootPath,
        rustEngineSessions: mockPublishingSessions({
          rootPath,
          workspaceId: `generated-archive-${scenario.name}-source-test`,
          loopback: new VersionedLoopbackEngine(),
        }),
        diskWriter: {
          ...disk,
          async deletePath(path) {
            if (failDelete) {
              failDelete = false;
              throw new Error("injected delete failure");
            }
            await disk.deletePath(path);
          },
        },
      });
      const created = await capture.writeGeneratedTextFile({
        path: `Bookmarks/Chats/${scenario.name}.md`,
        text: "# Canonical archive\n",
      });
      const toPath = `Bookmarks/Chats/Archived/${scenario.name}.md`;

      await expect(
        capture.archiveGeneratedTextFile({
          fromPath: created.path,
          toPath,
          expectedObjectId: created.objectId,
        }),
      ).rejects.toThrow(/injected delete failure/u);
      await writeFile(join(rootPath, created.path), scenario.replacement);

      await expect(
        capture.archiveGeneratedTextFile({
          fromPath: created.path,
          toPath,
          expectedObjectId: created.objectId,
        }),
      ).rejects.toThrow(/archive source changed before recovery/u);
      expect(await readFile(join(rootPath, created.path))).toEqual(
        Buffer.from(scenario.replacement),
      );
      expect(await readFile(join(rootPath, toPath), "utf8")).toBe("# Canonical archive\n");
      await capture.stop();
    }
  });
});
