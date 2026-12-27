import { undoWorkspaceHistoryOperation } from "./workspaceHistoryOperations";
import { mkdir, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { existsSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { HistoryUndoResult } from "@dohc/workspace-contracts/engine";
import { createTestScratch } from "./testTemp";
import { readWorkspaceEnginePolicy } from "./workspaceEnginePolicyFile";
import {
  deleteWorkspacePathByHand,
  prepareDeleteWorkspacePathAs,
  type PathChangeOptions,
} from "./workspaceFileMoves";
import { openedLocalState } from "../testing/preparedLocalState";

const faults = vi.hoisted(() => ({
  failRecord: false,
  busyRecord: false,
}));
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rename: async (from: string, to: string) => {
      if (faults.busyRecord && to.endsWith(".json")) {
        faults.busyRecord = false;
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
      }
      if (faults.failRecord && to.endsWith(".json")) {
        faults.failRecord = false;
        throw new Error("Interrupted after engine commit");
      }
      return actual.rename(from, to);
    },
  };
});
const person = { kind: "human", humanId: "local:test" } as const;
const agent = { kind: "agent", agentId: "test-agent", onBehalfOf: "local:test" } as const;
const refused = (reason: string) => ({ ok: false, reason, refusal: { code: "unexplained" } });
async function fixture() {
  const tracked = ["folder/tracked.txt"];
  const root = await createTestScratch("delete-recovery-");
  await mkdir(join(root, ".dohc"));
  const write = async (path: string, body: string) => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), body);
  };
  await write("folder/tracked.txt", "tracked");
  await write("folder/rowless.txt", "not retained");
  const operation = {
    workspace: {
      workspaceId: "test",
      rootPath: root,
      attachmentId: Symbol(),
      readOnly: false,
      shareView: undefined as unknown,
    },
    state: {},
    signal: new AbortController().signal,
    assertCurrent: vi.fn(),
  };
  await openedLocalState(operation.workspace);
  const capture: PathChangeOptions["capture"] = {
    changePathsAs: async (_paths, _authored, work) =>
      work({
        policy: await readWorkspaceEnginePolicy(root),
        recordDisk: vi.fn(async () => tracked),
        hasPath: async () => false,
        delete: vi.fn(async () => "moment"),
        keepsProtectedBytes: async () => true,
      } as never),
  };
  const trashItem = vi.fn(async () => {
    throw new Error("OS refuses");
  });
  const options = { capture, requestId: "caller-request", trashItem, markDeleted: vi.fn() };
  let committed: HistoryUndoResult | undefined;
  let releasePlacement!: () => void;
  const placementGate = new Promise<void>((resolve) => {
    releasePlacement = resolve;
  });
  let placement: Promise<void> | undefined;
  let interrupted = false;
  const history = {
    resolveFiles: vi.fn(async () => ({ versionId: "main", results: [] })),
    readHistoryOperation: vi.fn(async (input: { operationId: string }) => ({
      operationId: input.operationId,
      versionId: "main",
      momentCount: 0,
      kind: null,
    })),
    readHistoryPage: vi.fn(
      async () =>
        ({
          moments: tracked.map((path) => ({ operation: "delete", path })),
          protectedMoments: [],
          nextCursor: null,
        }) as never,
    ),
    undoHistoryOperation: vi.fn(async (input: { operationId: string; requestId: string }) => {
      if (!committed)
        placement = placementGate.then(async () => {
          for (const path of tracked) await write(path, "tracked");
        });
      committed ??= {
        operationId: input.operationId,
        versionId: "main",
        momentCount: tracked.length,
        notRestored: [],
        compensationOperationId: "dohc-operation:undo:one",
        deduped: false,
        materialized: false,
      };
      if (interrupted) {
        interrupted = false;
        faults.failRecord = true;
      }
      return committed;
    }),
  };
  const remove = async (hand = false) =>
    hand
      ? deleteWorkspacePathByHand(operation, "folder", person, options)
      : (await prepareDeleteWorkspacePathAs(operation, "folder", agent, options))();
  const undo = (id: string) =>
    undoWorkspaceHistoryOperation(operation, { operationId: id }, person, {
      agent: false,
      history,
    });
  return {
    root,
    write,
    remove,
    undo,
    operation,
    options,
    history,
    interrupt: () => {
      interrupted = true;
    },
    placeTracked: async () => {
      expect(placement).toBeDefined();
      releasePlacement();
      await placement;
    },
  };
}
function recovery(result: Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>["remove"]>>) {
  expect(result).toMatchObject({
    operationId: expect.stringMatching(/^dohc-operation:/),
    undo: { available: true },
  });
  if (!result.operationId) throw new Error("Delete did not return its operation id");
  return result.operationId;
}

describe("delete recovery", () => {
  it.skipIf(process.platform !== "win32")("keeps Undo after a busy recovery record", async () => {
    const f = await fixture();
    faults.busyRecord = true;
    const id = recovery(await f.remove());
    expect(faults.busyRecord).toBe(false);
    expect(await f.undo(id)).toMatchObject({ ok: true, restored: ["folder/rowless.txt"] });
    await f.placeTracked();
  });
  it("reports skipped tracked members even when they have no manual trash entry", async () => {
    const f = await fixture();
    const id = recovery(await f.remove());
    f.history.undoHistoryOperation.mockResolvedValue({
      operationId: id,
      versionId: "main",
      notRestored: ["folder/tracked.txt"],
      compensationOperationId: "dohc-operation:undo:one",
      momentCount: 0,
      deduped: false,
      materialized: true,
    });
    const result = await f.undo(id);
    expect(result).toMatchObject({
      ok: true,
      remaining: [{ path: "folder/tracked.txt", retry: false }],
    });
    expect(await f.undo(id)).toEqual(result);
  });

  it("restores tracked and rowless files after OS refusal of a hand delete", async () => {
    const f = await fixture();
    const id = recovery(await f.remove(true));
    const result = await f.undo(id);
    expect(result).toMatchObject({
      ok: true,
      tracked: { state: "restoring", momentCount: 1 },
      restored: ["folder/rowless.txt"],
      remaining: [],
    });
    expect(await readFile(join(f.root, "folder/rowless.txt"), "utf8")).toBe("not retained");
    expect(existsSync(join(f.root, "folder/tracked.txt"))).toBe(false);
    await f.placeTracked();
    expect(await readFile(join(f.root, "folder/tracked.txt"), "utf8")).toBe("tracked");
  });
  it("records a person's delete without capture and restores every file", async () => {
    const f = await fixture();
    const result = await deleteWorkspacePathByHand(f.operation, "folder", person, {
      ...f.options,
      capture: null,
    });
    expect(result.undo).toEqual({ available: true });
    expect(await f.undo(result.operationId!)).toMatchObject({ ok: true, restored: ["folder"] });
    expect(f.history.undoHistoryOperation).not.toHaveBeenCalled();
  });
  it("refuses the whole Undo before engine commit when an old path is occupied", async () => {
    const f = await fixture();
    const id = recovery(await f.remove());
    await f.write("folder/rowless.txt", "occupant");
    expect(await f.undo(id)).toEqual({
      ok: false,
      reason:
        "Cannot undo the delete. folder/rowless.txt now occupies the old path. Move it first.",
      refusal: { code: "old-path-occupied", path: "folder/rowless.txt" },
    });
    expect(f.history.undoHistoryOperation).not.toHaveBeenCalled();
    expect(await readFile(join(f.root, "folder/rowless.txt"), "utf8")).toBe("occupant");
    expect(existsSync(join(f.root, "folder/tracked.txt"))).toBe(false);
  });
  it("finishes moves after interruption between engine commit and the recovery receipt", async () => {
    const f = await fixture();
    const id = recovery(await f.remove());
    f.interrupt();
    expect(await f.undo(id)).toEqual(refused("Interrupted after engine commit"));
    expect(existsSync(join(f.root, "folder/rowless.txt"))).toBe(false);
    expect(await f.undo(id)).toMatchObject({ ok: true, restored: ["folder/rowless.txt"] });
    expect(f.history.undoHistoryOperation).toHaveBeenCalledTimes(2);
    expect(f.history.undoHistoryOperation.mock.calls.map(([input]) => input.requestId)).toEqual([
      `delete-undo:${id}`,
      `delete-undo:${id}`,
    ]);
  });
});

describe("recovery durability and path authority", () => {
  it("refuses recovery into a redirected old parent before engine commit", async () => {
    const f = await fixture();
    const id = recovery(await f.remove());
    const outside = await createTestScratch("delete-recovery-outside-");
    await symlink(
      outside,
      join(f.root, "folder"),
      process.platform === "win32" ? "junction" : "dir",
    );
    expect(await f.undo(id)).toMatchObject({
      ok: false,
      reason: expect.stringContaining("now leads somewhere else"),
    });
    expect(f.history.undoHistoryOperation).not.toHaveBeenCalled();
    expect(await readdir(outside)).toEqual([]);
  });
});
