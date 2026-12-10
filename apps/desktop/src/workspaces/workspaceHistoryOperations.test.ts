import * as filesystem from "node:fs/promises";
import { mkdir, rm, readFile, readdir, rename, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createTestScratch } from "./testTemp";
import { deleteWorkspacePathByHand, moveWorkspacePathByHand } from "./workspaceFileMoves";
import {
  readWorkspaceHistoryOperation,
  undoWorkspaceHistoryOperation,
  type OperationHistory,
} from "./workspaceHistoryOperations";
import { withStaleSensitiveWorkspaceOperation } from "./workspaceAssets";
import { deferred } from "../testing/deferred";
import { readDeleteRecovery } from "./workspaceDeleteRecovery";
import { readMoveRecovery } from "./workspaceMoveRecovery";
import { readWorkspaceEnginePolicy } from "./workspaceEnginePolicyFile";
import type { PathChangeOptions } from "./workspaceFileMoves";
import { openedLocalState } from "../testing/preparedLocalState";
import { readLocalStateFrom } from "./workspaceLocalState";

vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return { ...actual, readdir: vi.fn(actual.readdir) };
});
const person = { kind: "human", humanId: "local:owner" } as const;
const agent = { kind: "agent", agentId: "test-agent", onBehalfOf: "local:owner" } as const;
const otherId = "dohc-operation:11111111-1111-4111-8111-111111111111";
const refused = (reason: string) => ({ ok: false, reason, refusal: { code: "unexplained" } });
async function fixture(trackedPaths = ["folder/tracked.txt"]) {
  const rootPath = await createTestScratch("history-operation-floor-");
  const write = async (path: string, body = "bytes") => {
    await mkdir(join(rootPath, path, ".."), { recursive: true });
    await writeFile(join(rootPath, path), body);
  };
  await mkdir(join(rootPath, ".dohc"));
  await write("folder/tracked.txt");
  await write("folder/assets/plain.txt");
  const operation = {
    workspace: { workspaceId: "owner", rootPath, shareView: undefined as unknown, readOnly: false },
    signal: new AbortController().signal,
    assertCurrent: vi.fn(),
  };
  await openedLocalState(operation.workspace);
  const capture: PathChangeOptions["capture"] = {
    changePathsAs: async (_paths, _authored, work) =>
      work({
        policy: await readWorkspaceEnginePolicy(rootPath),
        recordDisk: async () => trackedPaths,
        delete: vi.fn(async () => "delete-moment"),
      } as never),
  };
  const readHistoryPage = vi.fn<OperationHistory["readHistoryPage"]>(async (input) => {
    const offset = input.cursor?.text?.momentOrder ?? 0,
      end = Math.min(offset + 50, trackedPaths.length);
    return {
      moments: trackedPaths.slice(offset, end).map((path, index) => ({
        momentId: offset + index === 0 ? "delete-moment" : `delete-moment-${offset + index}`,
        operation: "delete",
        path,
        beforePath: path,
      })),
      protectedMoments: [],
      nextCursor:
        end < trackedPaths.length
          ? {
              format: 1,
              engineUuid: "fixture",
              workspaceId: "owner",
              versionId: "main",
              objectId: null,
              operationId: input.operationId,
              pathPrefix: null,
              textFence: trackedPaths.length,
              protectedFence: -1,
              markerFence: -1,
              text: { recordedAtMs: 0, momentOrder: end },
              protected: null,
              marker: null,
            }
          : null,
    } as never;
  });
  const undoHistoryOperation = vi.fn<OperationHistory["undoHistoryOperation"]>(async (input) => {
    for (let start = 0; start < trackedPaths.length; start += 100)
      await Promise.all(trackedPaths.slice(start, start + 100).map((path) => write(path)));
    return {
      operationId: input.operationId,
      versionId: "main",
      momentCount: 1,
      notRestored: [],
      compensationOperationId: otherId,
      deduped: false,
      materialized: true,
    };
  });
  const history = {
    resolveFiles: vi.fn(async () => ({ versionId: "main", results: [] })),
    readHistoryOperation: vi.fn(async (input: { operationId: string }) => ({
      operationId: input.operationId,
      versionId: "main",
      momentCount: 0,
      kind: null,
    })),
    readHistoryPage,
    undoHistoryOperation,
  };
  const remove = async () => {
    const result = await deleteWorkspacePathByHand(operation, "folder", person, {
      capture,
      requestId: "delete",
      trashItem: async () => {
        throw new Error("OS refused");
      },
      markDeleted: vi.fn(),
    });
    expect(result.undo).toEqual({ available: true });
    return result.operationId!;
  };
  const undo = (operationId: string, byAgent = false) =>
    undoWorkspaceHistoryOperation(operation, { operationId }, byAgent ? agent : person, {
      history,
      agent: byAgent,
    });
  return { rootPath, write, operation, history, remove, undo };
}
it.each([".env", "link"])(
  "refuses the entire agent Undo when staged descendants contain %s",
  async (hidden) => {
    const f = await fixture();
    if (hidden === "link") {
      const outside = await createTestScratch("history-link-destination-");
      await symlink(
        outside,
        join(f.rootPath, "folder/assets/link"),
        process.platform === "win32" ? "junction" : "dir",
      );
    } else await f.write(`folder/assets/${hidden}`);
    const id = await f.remove();
    const sidecar = join(
      f.rootPath,
      ".dohc/local/trash",
      (await readdir(join(f.rootPath, ".dohc/local/trash"))).find((name) =>
        name.endsWith(".json"),
      )!,
    );
    const before = await readFile(sidecar, "utf8");
    const result = await f.undo(id, true);
    expect(result).toMatchObject({
      ok: false,
      reason: expect.stringContaining("contains a link or a reserved, secret, or excluded path"),
    });
    expect(JSON.stringify(result)).not.toContain(`folder/assets/${hidden}`);
    expect(f.history.readHistoryPage).not.toHaveBeenCalled();
    expect(f.history.undoHistoryOperation).not.toHaveBeenCalled();
    expect(await readFile(sidecar, "utf8")).toBe(before);
    await expect(stat(join(f.rootPath, "folder"))).rejects.toMatchObject({ code: "ENOENT" });
  },
);
it("checks beforePath on later History pages before Undo", async () => {
  const f = await fixture();
  const id = await f.remove();
  const cursor = {
    workspaceId: "owner",
    operationId: id,
    objectId: null,
    pathPrefix: null,
    versionId: "main",
  };
  f.history.readHistoryPage
    .mockResolvedValueOnce({ moments: [], protectedMoments: [], nextCursor: cursor } as never)
    .mockResolvedValueOnce({
      moments: [
        { momentId: "hidden", operation: "delete", path: "folder/tracked.txt", beforePath: ".env" },
      ],
      protectedMoments: [],
      nextCursor: null,
    } as never);
  expect(await f.undo(id, true)).toMatchObject({ ok: false });
  expect(f.history.readHistoryPage).toHaveBeenCalledTimes(2);
  expect(f.history.undoHistoryOperation).not.toHaveBeenCalled();
});
it.each(["readOnly", "shareView"] as const)(
  "refuses both operations in %s workspaces before engine calls",
  async (kind) => {
    const f = await fixture();
    if (kind === "readOnly") f.operation.workspace.readOnly = true;
    else f.operation.workspace.shareView = {};
    expect(await f.undo(otherId)).toMatchObject({
      ok: false,
      reason: "History operations require the owning workspace. Open it to continue.",
    });
    expect(
      await readWorkspaceHistoryOperation(f.operation, { operationId: otherId }, f.history, {
        agent: true,
      }),
    ).toMatchObject({ ok: false });
    expect(f.history.readHistoryPage).not.toHaveBeenCalled();
    expect(f.history.undoHistoryOperation).not.toHaveBeenCalled();
  },
);

it.each(["/x", "C:/", "\\\\host\\share\\x"])(
  "refuses hostile recovery paths before walking (%s)",
  async (hostile) => {
    const f = await fixture();
    const id = await f.remove();
    const sidecar = join(
      f.rootPath,
      ".dohc/local/trash",
      (await readdir(join(f.rootPath, ".dohc/local/trash"))).find((name) =>
        name.endsWith(".json"),
      )!,
    );
    const original = JSON.parse(await readFile(sidecar, "utf8"));
    for (const patch of [
      { base: hostile },
      { paths: [hostile] },
      { emptyFolders: [hostile] },
      { copies: [{ path: hostile, dev: 0, ino: 0, birthtimeMs: 0, size: 0, tag: "" }] },
      {
        result: {
          ok: true,
          tracked: { state: "restored", momentCount: 1 },
          restored: [hostile],
          remaining: [],
        },
      },
    ]) {
      const body = JSON.stringify({ ...original, ...patch });
      await writeFile(sidecar, body);
      expect(await f.undo(id, true)).toEqual(
        refused("Cannot undo the delete. Its recovery paths are invalid."),
      );
      expect(
        await readWorkspaceHistoryOperation(f.operation, { operationId: id }, f.history, {
          agent: true,
        }),
      ).toEqual({
        ok: false,
        reason: "Cannot read this operation. Its recovery paths are invalid.",
      });
      expect(await readFile(sidecar, "utf8")).toBe(body);
    }
    expect(f.history.readHistoryPage).not.toHaveBeenCalled();
    expect(f.history.undoHistoryOperation).not.toHaveBeenCalled();
  },
);
it.each(["{", "directory", "invalid staged"])(
  "never exposes corrupt sidecar parser errors (%s)",
  async (body) => {
    const f = await fixture();
    const id = await f.remove();
    const sidecar = join(
      f.rootPath,
      ".dohc/local/trash",
      (await readdir(join(f.rootPath, ".dohc/local/trash"))).find((name) =>
        name.endsWith(".json"),
      )!,
    );
    if (body === "directory") {
      await rm(sidecar);
      await mkdir(sidecar);
    } else if (body === "wrong id" || body === "invalid staged") {
      const record = JSON.parse(await readFile(sidecar, "utf8"));
      await writeFile(
        sidecar,
        JSON.stringify({
          ...record,
          ...(body === "wrong id" ? { operationId: otherId } : { staged: "nested/staged" }),
        }),
      );
    } else await writeFile(sidecar, body);
    expect(await f.undo(id, true)).toEqual(
      refused(
        "Cannot undo the delete. Its recovery record is invalid. Restore files from History, the system trash, or .dohc/local/trash.",
      ),
    );
    expect(
      await readWorkspaceHistoryOperation(f.operation, { operationId: id }, f.history, {
        agent: true,
      }),
    ).toEqual({ ok: false, reason: "Cannot read this operation. Its recovery record is invalid." });
    expect(f.history.readHistoryPage).not.toHaveBeenCalled();
    expect(f.history.undoHistoryOperation).not.toHaveBeenCalled();
  },
);

it("admits new files and folders while reading without superseding their writes", async () => {
  const f = await fixture(),
    entered = deferred<void>(),
    release = deferred<void>();
  const page = {
    moments: [{ momentId: "m", operation: "delete", path: "folder/tracked.txt" }],
    nextCursor: null,
  };
  f.history.readHistoryPage.mockImplementation(async () => {
    entered.resolve();
    await release.promise;
    return page as never;
  });
  const reading = readWorkspaceHistoryOperation(f.operation, { operationId: otherId }, f.history, {
    agent: true,
  });
  await entered.promise;
  let writes = 0;
  const writing = withStaleSensitiveWorkspaceOperation(f.rootPath, async () => {
    await f.write("new-file.txt");
    await mkdir(join(f.rootPath, "new-folder"));
    writes++;
  });
  // Observe rejection immediately too, so a failing lock regression cannot leak it.
  const outcome = writing.then(
    () => "written",
    (error) => error.message,
  );
  try {
    await vi.waitFor(() => expect(writes).toBe(1));
  } finally {
    release.resolve();
    await reading;
  }
  expect(await outcome).toBe("written");
});

it.each([".", "nested\\name"])(
  "refuses a staged name that is not one safe path component (%s)",
  async (staged) => {
    const f = await fixture(),
      id = await f.remove();
    const sidecar = join(
      f.rootPath,
      ".dohc/local/trash",
      (await readdir(join(f.rootPath, ".dohc/local/trash"))).find((name) =>
        name.endsWith(".json"),
      )!,
    );
    const record = JSON.parse(await readFile(sidecar, "utf8"));
    await writeFile(sidecar, JSON.stringify({ ...record, staged }));
    expect(await f.undo(id)).toEqual(
      refused(
        "Cannot undo the delete. Its recovery record is invalid. Restore files from History, the system trash, or .dohc/local/trash.",
      ),
    );
  },
);

it("successfully undoes a saved file move through operation History", async () => {
  const f = await fixture([]);
  await f.write("before.txt", "kept edits");
  const moved = await moveWorkspacePathByHand(
    f.operation,
    { fromPath: "before.txt", toPath: "after.txt" },
    person,
    { capture: null, requestId: "move", trashItem: async () => undefined, markDeleted: vi.fn() },
  );
  expect(await f.undo(moved.operationId!)).toMatchObject({
    ok: true,
    restored: ["before.txt"],
    remaining: [],
  });
  expect(await readFile(join(f.rootPath, "before.txt"), "utf8")).toBe("kept edits");
});

it.each([false, true])(
  "undoes Duplicate through the engine ledger with a stable request, agent=%s",
  async (byAgent) => {
    const f = await fixture();
    f.history.readHistoryOperation.mockResolvedValue({
      operationId: otherId,
      versionId: "main",
      momentCount: 1,
      kind: "file-duplicate",
    } as never);
    f.history.readHistoryPage.mockResolvedValue({
      moments: [{ momentId: "copy", operation: "write", path: "folder/tracked.txt" }],
      nextCursor: null,
    } as never);
    f.history.undoHistoryOperation.mockResolvedValue({
      operationId: otherId,
      versionId: "main",
      momentCount: 1,
      notRestored: [],
      compensationOperationId: otherId,
      deduped: false,
      materialized: true,
    });
    expect(await f.undo(otherId, byAgent)).toMatchObject({
      ok: true,
      tracked: { state: "restored" },
      remaining: [],
    });
    expect(await f.undo(otherId, byAgent)).toMatchObject({ ok: true });
    expect(f.history.undoHistoryOperation.mock.calls.map(([input]) => input.requestId)).toEqual([
      "duplicate-undo:" + otherId,
      "duplicate-undo:" + otherId,
    ]);
    f.history.undoHistoryOperation.mockRejectedValue(
      new Error("Cannot undo folder/tracked.txt: copy changed after Duplicate"),
    );
    expect(await f.undo(otherId, byAgent)).toMatchObject({
      ok: false,
      reason: expect.stringContaining("folder/tracked.txt"),
    });
  },
);

// A recovery record decides where Undo writes and what it puts back, so dohc
// reads it only from `.dohc/local/trash`, and only as a file of this user's
// that no one else can change. Anything else reads as an invalid record or a
// folder to fix: Undo refuses with words and changes nothing.
const untrustedRecords = [
  [
    "writable by others",
    "Cannot undo the delete. Its recovery record is invalid. Restore files from History, the system trash, or .dohc/local/trash.",
  ],
  [
    "hard-linked",
    "Cannot undo the delete. Its recovery record is invalid. Restore files from History, the system trash, or .dohc/local/trash.",
  ],
  [
    "another user's",
    "Cannot undo the delete. This workspace's .dohc belongs to another user. Make it and everything in it yours again, then try again.",
  ],
  [
    "under a linked .dohc/local",
    "Cannot undo the delete. This workspace's .dohc/local is a link. Put what it links to in its place, then try again.",
  ],
  [
    "under a linked trash",
    "Cannot undo the delete. Its recovery record is invalid. Restore files from History, the system trash, or .dohc/local/trash.",
  ],
] as const;
it.skipIf(process.platform === "win32").each(untrustedRecords)(
  "refuses a recovery record %s and changes nothing",
  async (kind, reason) => {
    const f = await fixture(),
      id = await f.remove();
    const trash = join(f.rootPath, ".dohc/local/trash");
    const sidecar = join(
      trash,
      (await readdir(trash)).find((name) => name.endsWith(".json"))!,
    );
    const elsewhere = await createTestScratch("history-untrusted-record-");
    let uid: ReturnType<typeof vi.spyOn> | undefined;
    if (kind === "writable by others") await filesystem.chmod(sidecar, 0o666);
    if (kind === "hard-linked") await filesystem.link(sidecar, join(elsewhere, "second-name.json"));
    if (kind === "another user's")
      uid = vi.spyOn(process, "getuid").mockReturnValue(process.getuid!() + 1);
    const moved =
      kind === "under a linked .dohc/local"
        ? join(f.rootPath, ".dohc/local")
        : kind === "under a linked trash"
          ? trash
          : undefined;
    if (moved) {
      await rename(moved, join(elsewhere, "moved"));
      await symlink(join(elsewhere, "moved"), moved, "dir");
    }
    const before = await readdir(elsewhere, { recursive: true });
    try {
      expect(await f.undo(id)).toEqual(refused(reason));
      expect(
        await readWorkspaceHistoryOperation(f.operation, { operationId: id }, f.history, {
          agent: false,
        }),
      ).toEqual({
        ok: false,
        reason: reason
          .replace("Cannot undo the delete.", "Cannot read this operation.")
          .replace(" Restore files from History, the system trash, or .dohc/local/trash.", ""),
      });
    } finally {
      uid?.mockRestore();
    }
    expect(f.history.undoHistoryOperation).not.toHaveBeenCalled();
    await expect(stat(join(f.rootPath, "folder"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readdir(elsewhere, { recursive: true })).toEqual(before);
  },
);

it("reads delete and move records only from .dohc/local/trash, never an old .dohc/trash", async () => {
  const f = await fixture(),
    id = await f.remove();
  await f.write("before.txt", "kept edits");
  const moved = await moveWorkspacePathByHand(
    f.operation,
    { fromPath: "before.txt", toPath: "after.txt" },
    person,
    { capture: null, requestId: "move", trashItem: async () => undefined, markDeleted: vi.fn() },
  );
  expect(await readMoveRecovery(f.rootPath, moved.operationId!)).toMatchObject({
    from: "before.txt",
    to: "after.txt",
  });
  await rename(join(f.rootPath, ".dohc/local/trash"), join(f.rootPath, ".dohc/trash"));
  expect(await readDeleteRecovery(f.rootPath, id)).toBeUndefined();
  expect(await readMoveRecovery(f.rootPath, moved.operationId!)).toBeUndefined();
  expect(await f.undo(id)).toEqual(
    refused(
      "Cannot undo the delete. Its recovery record is missing or expired. Restore files from History, the system trash, or .dohc/local/trash.",
    ),
  );
  expect(f.history.undoHistoryOperation).not.toHaveBeenCalled();
  await expect(stat(join(f.rootPath, "folder"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("refuses Undo of a delete or rename before the workspace's open prepares .dohc/local, and changes nothing", async () => {
  const f = await fixture(),
    id = await f.remove();
  await f.write("before.txt", "kept edits");
  const moved = await moveWorkspacePathByHand(
    f.operation,
    { fromPath: "before.txt", toPath: "after.txt" },
    person,
    { capture: null, requestId: "move", trashItem: async () => undefined, markDeleted: vi.fn() },
  );
  readLocalStateFrom(null);
  // On Windows nothing in `.dohc/local` is read before the open holds it, so
  // dohc can't yet tell what it would undo.
  const notOpened = (what: string) =>
    process.platform === "win32"
      ? "dohc has not finished opening this workspace. Try again when it opens."
      : `dohc did not undo the ${what} because the workspace has not finished opening. Try again when it opens.`;
  expect(await f.undo(id)).toEqual(refused(notOpened("delete")));
  expect(await f.undo(moved.operationId!)).toEqual(refused(notOpened("rename")));
  expect(f.history.undoHistoryOperation).not.toHaveBeenCalled();
  await expect(stat(join(f.rootPath, "folder"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(join(f.rootPath, "after.txt"), "utf8")).toBe("kept edits");
  // Elsewhere reading needs no open, and the records wait for the next one.
  const read = await readWorkspaceHistoryOperation(f.operation, { operationId: id }, f.history, {
    agent: false,
  });
  expect(read).toMatchObject(
    process.platform === "win32" ? { ok: false } : { ok: true, withoutHistory: ["folder/assets"] },
  );
  await openedLocalState(f.operation.workspace);
  expect(await f.undo(id)).toMatchObject({ ok: true, restored: ["folder/assets"], remaining: [] });
  expect(await f.undo(moved.operationId!)).toMatchObject({
    ok: true,
    restored: ["before.txt"],
    remaining: [],
  });
  expect(await readFile(join(f.rootPath, "before.txt"), "utf8")).toBe("kept edits");
});

describe("an Undo of a page this computer owns live", () => {
  const body = "In Live documents, stop live editing for this page, then try again.";

  it("names the rename it would undo, and changes nothing on disk", async () => {
    const f = await fixture([]);
    await f.write("before.txt", "kept edits");
    const moved = await moveWorkspacePathByHand(
      f.operation,
      { fromPath: "before.txt", toPath: "after.txt" },
      person,
      { capture: null, requestId: "move", trashItem: async () => undefined, markDeleted: vi.fn() },
    );
    const trash = join(f.rootPath, ".dohc/local/trash");
    const sidecar = join(
      trash,
      (await readdir(trash)).find((name) => name.startsWith("move-") && name.endsWith(".json"))!,
    );
    await writeFile(
      sidecar,
      JSON.stringify({ ...JSON.parse(await readFile(sidecar, "utf8")), tracked: true }),
    );
    f.history.readHistoryPage.mockResolvedValue({
      moments: [{ operation: "rename", path: "after.txt", beforePath: "before.txt" }],
      nextCursor: null,
    } as never);
    f.history.undoHistoryOperation.mockRejectedValue(new Error("live-page-owned"));
    expect(await f.undo(moved.operationId!, true)).toEqual({
      ok: false,
      reason: `dohc cannot undo renaming "after.txt" while it has live editing on\n${body}`,
      refusal: { code: "live-page-owned", path: "after.txt" },
    });
    expect(f.history.undoHistoryOperation).toHaveBeenCalledOnce();
    expect(await readFile(join(f.rootPath, "after.txt"), "utf8")).toBe("kept edits");
    await expect(stat(join(f.rootPath, "before.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});
