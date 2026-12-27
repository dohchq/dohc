import * as filesystem from "node:fs/promises";
import { mkdir, readFile, readdir, rename, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createTestScratch, writeTestFile } from "./testTemp";
import { deleteWorkspacePathByHand } from "./workspaceFileMoves";
import {
  readWorkspaceHistoryOperation,
  undoWorkspaceHistoryOperation,
  type OperationHistory,
} from "./workspaceHistoryOperations";
import { readWorkspaceEnginePolicy } from "./workspaceEnginePolicyFile";
import type { PathChangeOptions } from "./workspaceFileMoves";
import { openedLocalState } from "../testing/preparedLocalState";

const person = { kind: "human", humanId: "local:owner" } as const;
const agent = { kind: "agent", agentId: "test-agent", onBehalfOf: "local:owner" } as const;
const otherId = "dohc-operation:11111111-1111-4111-8111-111111111111";
const refused = (reason: string) => ({ ok: false, reason, refusal: { code: "unexplained" } });

async function fixture() {
  const rootPath = await createTestScratch("history-operation-floor-");
  const write = (path: string) => writeTestFile(rootPath, path, "bytes");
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
        recordDisk: async () => ["folder/tracked.txt"],
        hasPath: async () => false,
        delete: vi.fn(async () => "delete-moment"),
      } as never),
  };
  const history = {
    resolveFiles: vi.fn<OperationHistory["resolveFiles"]>(),
    readHistoryOperation: vi.fn<OperationHistory["readHistoryOperation"]>(),
    readHistoryPage: vi.fn<OperationHistory["readHistoryPage"]>(),
    undoHistoryOperation: vi.fn<OperationHistory["undoHistoryOperation"]>(),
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
    const trash = join(rootPath, ".dohc/local/trash");
    const records = (await readdir(trash)).filter((name) => name.endsWith(".json"));
    expect(records).toHaveLength(1);
    return { id: result.operationId!, trash, sidecar: join(trash, records[0]!) };
  };
  const undo = (operationId: string, byAgent = false) =>
    undoWorkspaceHistoryOperation(operation, { operationId }, byAgent ? agent : person, {
      history,
      agent: byAgent,
    });
  const expectNoHistoryCalls = () => {
    for (const method of Object.values(history)) expect(method).not.toHaveBeenCalled();
  };
  return { rootPath, write, operation, history, remove, undo, expectNoHistoryCalls };
}

it("refuses the entire agent Undo when staged descendants contain .env", async () => {
  const f = await fixture();
  await f.write("folder/assets/.env");
  const { id, sidecar } = await f.remove();
  const before = await readFile(sidecar, "utf8");
  const result = await f.undo(id, true);
  expect(result).toMatchObject({
    ok: false,
    reason: expect.stringContaining("contains a link or a reserved, secret, or excluded path"),
  });
  expect(JSON.stringify(result)).not.toContain("folder/assets/.env");
  f.expectNoHistoryCalls();
  expect(await readFile(sidecar, "utf8")).toBe(before);
  await expect(stat(join(f.rootPath, "folder"))).rejects.toMatchObject({ code: "ENOENT" });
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
    f.expectNoHistoryCalls();
  },
);

it("refuses hostile recovery paths before walking", async () => {
  const hostile = "/x";
  const f = await fixture();
  const { id, sidecar } = await f.remove();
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
  f.expectNoHistoryCalls();
});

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
    const f = await fixture();
    const { id, sidecar, trash } = await f.remove();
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
    f.expectNoHistoryCalls();
    await expect(stat(join(f.rootPath, "folder"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readdir(elsewhere, { recursive: true })).toEqual(before);
  },
);
