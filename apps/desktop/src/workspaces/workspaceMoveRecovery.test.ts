import { DaemonRefusalError } from "@dohc/workspace-engine-client";
import * as filesystem from "node:fs/promises";
import * as recovery from "./workspaceDeleteRecovery";
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createTestScratch } from "./testTemp";
import { prepareMoveWorkspacePathAs, type PathChangeOptions } from "./workspaceFileMoves";
import { createWorkspaceFileMutationOwner } from "./workspaceFileMutationOwner";
import {
  readWorkspaceHistoryOperation,
  undoWorkspaceHistoryOperation,
  type OperationHistory,
} from "./workspaceHistoryOperations";
import { readWorkspaceEnginePolicy } from "./workspaceEnginePolicyFile";
import { deferred } from "../testing/deferred";
import { readMoveRecovery } from "./workspaceMoveRecovery";
import { openedLocalState } from "../testing/preparedLocalState";

vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return { ...actual, readdir: vi.fn(actual.readdir) };
});
afterEach(() => vi.restoreAllMocks());
const person = { kind: "human", humanId: "local:move-owner" } as const;
const agent = { kind: "agent", agentId: "move-agent", onBehalfOf: "local:move-owner" } as const;
const id = "dohc-operation:11111111-1111-4111-8111-111111111111";
const refused = (reason: string) => ({ ok: false, reason, refusal: { code: "unexplained" } });
const linkReceipt = {
  documents: 3,
  links: 3,
  unchecked: ["adopted.md"],
  uncheckedCount: 1,
  complete: true,
};
const cancelledPassError = () =>
  new DaemonRefusalError({ code: "CANCELLED", message: "Cancelled", retry: "no" }, undefined);
async function fixture(rewriteHistoryLinks?: NonNullable<OperationHistory["rewriteHistoryLinks"]>) {
  const rootPath = await createTestScratch("move-undo-");
  const write = async (path: string, text = path) => {
    await mkdir(dirname(join(rootPath, path)), { recursive: true });
    await writeFile(join(rootPath, path), text);
  };
  const retirement = new AbortController();
  const operation = {
    workspace: {
      rootPath,
      workspaceId: "move-test",
      attachmentId: Symbol("move-test"),
      readOnly: false,
      shareView: undefined as unknown,
    },
    signal: retirement.signal,
    state: {},
    assertCurrent: vi.fn(),
  };
  await openedLocalState(operation.workspace);
  const members: {
    path: string;
    beforePath: string;
    operation: "rename" | "write";
    momentId: string;
    objectId?: string;
  }[] = [];
  const objects = new Map<string, string>();
  let activeOperationId = "",
    compensationCount = 0,
    placed = false,
    restoring = false;
  const capture: PathChangeOptions["capture"] &
    Pick<
      import("./workspaceEngineCapture").WorkspaceEngineCapture,
      "beginFileRename" | "writeAuthoredFile" | "withVersionLock" | "listVersions"
    > = {
    withVersionLock: async (work) => work(),
    listVersions: async () => ({ versions: [], activeVersionId: "main" }),
    beginFileRename: async () => async () => undefined,
    writeAuthoredFile: async () => {
      throw new Error("unexpected authored write");
    },
    changePathsAs: async (_paths, authored, work) => {
      activeOperationId = authored.operationId;
      return work({
        policy: await readWorkspaceEnginePolicy(rootPath),
        readDuplicate: async () => null,
        hasPath: async () => false,
        duplicateFile: async () => {
          throw new Error("unexpected Duplicate");
        },
        recordDisk: async (_base, files) => files.filter((path) => !path.endsWith("oversized.bin")),
        rename: async (from, to) => {
          objects.set(to, objects.get(from) ?? `object:${from}`);
          objects.delete(from);
          members.push({
            path: to,
            beforePath: from,
            operation: "rename",
            momentId: `moment:${from}`,
          });
        },
        moveFile: async () => false,
        delete: async () => "deleted",
        undoDelete: async () => undefined,
      });
    },
  };
  const readHistoryPage = vi.fn<OperationHistory["readHistoryPage"]>(
    async (input) =>
      ({
        moments: input.operationId === activeOperationId ? members : [],
        nextCursor: null,
      }) as never,
  );
  const undoHistoryOperation = vi.fn<OperationHistory["undoHistoryOperation"]>(async (input) => {
    const deduped = compensationCount > 0;
    if (!deduped) compensationCount++;
    if (!restoring && !placed) {
      for (const member of members) {
        if (member.operation !== "rename") continue;
        await mkdir(dirname(join(rootPath, member.beforePath)), { recursive: true });
        await rename(join(rootPath, member.path), join(rootPath, member.beforePath));
        objects.set(member.beforePath, objects.get(member.path)!);
        objects.delete(member.path);
      }
      placed = true;
    }
    return {
      operationId: input.operationId,
      versionId: "main",
      notRestored: [],
      compensationOperationId: id,
      momentCount: members.length,
      deduped,
      materialized: !restoring,
    };
  });
  const resolveFiles = vi.fn<OperationHistory["resolveFiles"]>(async (input) => ({
    versionId: "main",
    results: input.targets.map((target) => {
      const path = [...objects].find(
        ([, id]) => "objectId" in target && id === target.objectId,
      )?.[0];
      return path
        ? { status: "found" as const, objectId: "objectId" in target ? target.objectId : "", path }
        : { status: "absent" as const };
    }),
  }));
  const history = {
    resolveFiles,
    readHistoryOperation: vi.fn(async (input: { operationId: string }) => ({
      operationId: input.operationId,
      versionId: "main",
      momentCount: 0,
      kind: null,
    })),
    readHistoryPage,
    undoHistoryOperation,
    ...(rewriteHistoryLinks ? { rewriteHistoryLinks } : {}),
  };
  const options = {
    capture,
    requestId: "move",
    trashItem: async () => {
      throw new Error("OS trash refused");
    },
    markDeleted: vi.fn(),
    ...(rewriteHistoryLinks
      ? {
          linkRewrites: {
            workspaceId: "move-test",
            signal: retirement.signal,
            history: { rewriteHistoryLinks },
          },
        }
      : {}),
  };
  const logError = vi.fn();
  let afterMutation = () => {};
  const owner = createWorkspaceFileMutationOwner({
    historyFor: () => history,
    assertTrustedSender: () => undefined,
    withRendererWorkspaceOperation: async (_event, _id, work) => {
      const result = await work({
        ...operation,
        authorityId: Symbol.for("move-owner"),
        capture,
        yDocSessions: {
          withDocumentUnowned: async (_id, _path, work) => work(),
          markDeletedUnderPath: vi.fn(),
        },
      });
      afterMutation();
      return result;
    },
    shareViewFiles: {
      change: async () => {
        throw new Error("Unexpected share change");
      },
    },
    localPerson: async () => person,
    trashItem: options.trashItem,
    notifyRenderer: vi.fn(),
    shareViewEdited: vi.fn(),
    logError,
  });
  const move = (fromPath: string, toPath: string) =>
    owner.movePath({}, { workspaceId: "move-test", fromPath, toPath });
  const undo = (operationId = activeOperationId, byAgent = false) =>
    undoWorkspaceHistoryOperation(operation, { operationId }, byAgent ? agent : person, {
      history,
      agent: byAgent,
    });
  const recordPath = () =>
    join(
      rootPath,
      ".dohc/local/trash",
      `move-${createHash("sha256").update(activeOperationId).digest("hex")}.json`,
    );
  const moveAsAgent = async (fromPath: string, toPath: string) => {
    const result = await (
      await prepareMoveWorkspacePathAs(operation, { fromPath, toPath }, agent, options)
    )();
    if (!result.ok) throw new Error(result.reason);
    return { ...result, path: result.toPath };
  };
  return {
    rootPath,
    write,
    operation,
    retirement,
    options,
    capture,
    members,
    objects,
    history,
    move,
    moveAsAgent,
    undo,
    recordPath,
    logError,
    afterMutation: (work: () => void) => {
      afterMutation = work;
    },
    compensationCount: () => compensationCount,
    restoring: (value: boolean) => {
      restoring = value;
    },
  };
}

it("refuses an agent floor before every inverse and resumes with the same key and mover", async () => {
  const started = deferred<void>(),
    cancelled = deferred<void>(),
    ended = deferred<never>(),
    resumed = deferred<void>(),
    receipt = deferred<typeof linkReceipt>();
  const rewrite = vi.fn<NonNullable<OperationHistory["rewriteHistoryLinks"]>>(async (input) => {
    if (rewrite.mock.calls.length === 1) {
      input.cancelSignal!.addEventListener("abort", () => cancelled.resolve(), { once: true });
      started.resolve();
      return ended.promise;
    }
    resumed.resolve();
    return receipt.promise;
  });
  const f = await fixture(rewrite);
  await f.write("old.md");
  const moved = await f.moveAsAgent("old.md", "new.md");
  await started.promise;
  const undoing = f.undo(undefined, true);
  await cancelled.promise;
  f.members.push({
    path: "private/.env",
    beforePath: "private/.env",
    operation: "write",
    momentId: "secret",
  });
  ended.reject(cancelledPassError());
  expect(await undoing).toMatchObject({
    ok: false,
    reason: expect.stringContaining(
      "private contains a link or a reserved, secret, or excluded path",
    ),
  });
  expect(f.history.undoHistoryOperation).not.toHaveBeenCalled();
  await resumed.promise;
  const [first, second] = rewrite.mock.calls.map((call) => call[0]);
  expect(second).toMatchObject({ requestId: first!.requestId, author: agent });
  expect(await readMoveRecovery(f.rootPath, moved.operationId!)).toHaveProperty(
    "links.state",
    "updating",
  );
  receipt.resolve(linkReceipt);
  await vi.waitFor(
    async () =>
      expect(
        await readWorkspaceHistoryOperation(
          f.operation,
          { operationId: moved.operationId! },
          f.history,
          { agent: false },
        ),
      ).toMatchObject({ ok: true, links: { state: "done" } }),
    { timeout: 30_000 },
  );
  f.retirement.abort();
});

it("refuses an occupied old file path without changing disk, the record or History", async () => {
  const f = await fixture();
  await f.write("a.txt");
  const moved = await f.move("a.txt", "b.txt");
  await recovery.waitForRecovery(moved.operationId!);
  await f.write("a.txt", "occupant");
  const before = await readFile(f.recordPath(), "utf8");
  expect(await f.undo()).toEqual({
    ok: false,
    reason: "Cannot undo the rename. a.txt now occupies the old path. Move it first.",
    refusal: { code: "old-path-occupied", path: "a.txt" },
  });
  expect(f.history.undoHistoryOperation).not.toHaveBeenCalled();
  expect(await readFile(f.recordPath(), "utf8")).toBe(before);
});

it("keeps the committed file and History after a stop loses the pending recovery save", async () => {
  const f = await fixture();
  await f.write("a.txt", "kept");
  const entered = deferred<void>(),
    release = deferred<void>();
  vi.spyOn(recovery, "saveRecoveryRecord").mockImplementationOnce(async () => {
    entered.resolve();
    await release.promise;
    throw new Error("process stopped before save");
  });
  const moved = await f.move("a.txt", "b.txt");
  await entered.promise;
  expect(f.members).toHaveLength(1); // The visible result already includes the engine commit.
  release.resolve();
  await recovery.waitForRecovery(moved.operationId!);
  expect(await readFile(join(f.rootPath, "b.txt"), "utf8")).toBe("kept");
  await expect(readFile(f.recordPath())).rejects.toMatchObject({ code: "ENOENT" });
  expect(await f.undo()).toEqual(
    refused(
      "Cannot undo the rename. Its recovery record is missing or expired. Rename it back yourself.",
    ),
  );
  expect(f.history.undoHistoryOperation).not.toHaveBeenCalled();
});

it("refuses a rowless person's Undo through a replaced parent link", async () => {
  const f = await fixture();
  await f.write("docs/oversized.bin", "original");
  const moved = await f.move("docs/oversized.bin", "archive/oversized.bin");
  await recovery.waitForRecovery(moved.operationId!);
  await rename(join(f.rootPath, "archive"), join(f.rootPath, "saved"));
  await f.write("other/oversized.bin", "unrelated");
  await filesystem.symlink(join(f.rootPath, "other"), join(f.rootPath, "archive"), "junction");
  expect(await f.undo()).toEqual(
    refused("Cannot undo the move. archive/oversized.bin now leads somewhere else."),
  );
  expect(await readFile(join(f.rootPath, "other/oversized.bin"), "utf8")).toBe("unrelated");
  await expect(filesystem.lstat(join(f.rootPath, "docs/oversized.bin"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(f.history.undoHistoryOperation).not.toHaveBeenCalled();
});
