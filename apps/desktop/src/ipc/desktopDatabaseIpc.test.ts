import { existsSync, realpathSync } from "node:fs";
import { readFile, rm, symlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { emptyRendererRetirement } from "../testing/emptyRendererRetirement";
import { registerDesktopDatabaseIpcHandlers } from "./desktopDatabaseIpc";
import { CHANNELS } from "./channels";
import { createWorkspaceAuthorityOwner } from "../workspaces/workspaceAuthorityOwner";
import { RendererWorkspaceSessionOwner } from "../window/rendererWorkspaceSessionOwner";
import { createRendererWorkspaceOperationRunner } from "../window/rendererWorkspaceOperation";
import { createRegistryStore, type RegistryEntry } from "../workspaces/registryStore";
import type { ShareViewFiles } from "../workspaces/shareViewFiles";
import { workspaceWriteRefusal } from "../workspaces/shareWriteGate";
import { createWorkspaceDatabaseAccess } from "../workspaces/workspaceDatabase";
import { createWorkspaceDatabaseWorkerOwner } from "../workspaces/workspaceDatabaseWorker";
import { createTestScratch } from "../workspaces/testTemp";
import { openedLocalState } from "../testing/preparedLocalState";
import { deleteWorkspacePathByHand } from "../workspaces/workspaceFileMoves";
import { readWorkspaceEnginePolicy } from "../workspaces/workspaceEnginePolicyFile";
import { databaseImportOperations, ImportToDatabaseResult } from "./bridgeContract";

class Sender {
  constructor(readonly id: number) {}
  isDestroyed() {
    return false;
  }
  once(_event: "destroyed", _listener: () => void): this {
    return this;
  }
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

const undoChannel = "desktop:undo-database-import";

const readPayload = { workspaceId: "workspace-a", relativePath: "data.sqlite" };
const editPayload = {
  ...readPayload,
  edit: {
    table: "items",
    op: "update" as const,
    pkColumn: "id",
    rowId: "1",
    payload: { value: "changed" },
  },
};
const importPayload = {
  workspaceId: "workspace-a",
  sourceRelativePath: "data.csv",
  databaseRelativePath: "data.sqlite",
  tableName: "items",
};
const sharedView = {
  shareId: "share-db",
  granterEmail: null,
  genericChatWritable: false,
  grantedSelector: { access: "view" as const, paths: [], versionId: null },
};

async function harness() {
  const rootPath = realpathSync(await createTestScratch("desktop-database-ipc-"));
  const workspace: RegistryEntry = {
    workspaceId: "workspace-a",
    rootPath,
    kind: "personal",
    mode: "local-first",
  };
  await openedLocalState(workspace);
  const registry = createRegistryStore(join(rootPath, "registry.json"));
  registry.register(workspace);
  const authority = createWorkspaceAuthorityOwner({
    findWorkspace: registry.find,
    canonicalizeRoot: (path) => realpathSync(path),
    createState: () => ({}),
  });
  const sender = new Sender(7);
  const lease = authority.acquire(workspace.workspaceId);
  const physical = { ...workspace, attachmentId: lease.binding.attachmentId };
  lease.release();
  const renderers = new RendererWorkspaceSessionOwner<Sender>({
    retirement: emptyRendererRetirement,
  });
  await renderers.open(sender, physical, "document-1");
  const withRendererWorkspaceOperation = createRendererWorkspaceOperationRunner<
    Sender,
    RegistryEntry & { attachmentId: symbol },
    {},
    NonNullable<ReturnType<typeof renderers.current>>
  >({
    currentSession: (value) => renderers.current(value),
    withPhysicalOperation: (id, work) => authority.withOperation(id, work),
  });
  const worker = createWorkspaceDatabaseWorkerOwner();
  cleanups.push(async () => {
    await worker.dispose();
    await authority.close();
  });
  const access = createWorkspaceDatabaseAccess(worker);
  type Dependencies = Parameters<
    typeof registerDesktopDatabaseIpcHandlers<Sender, { sender: Sender }, RegistryEntry>
  >[0];
  const edit = vi.fn(access.editWorkspaceDatabaseInWorker);
  const readOwner = vi.fn<ShareViewFiles["read"]>(async () => ({
    kind: "asset",
    bytes: Buffer.from("id,value\n1,owner value\n"),
    mediaType: "text/csv",
  }));
  const writable = vi.fn((candidate: RegistryEntry) => {
    const refusal = workspaceWriteRefusal(registry.find(candidate.workspaceId)?.shareView);
    if (refusal) throw new Error(refusal);
  });
  const handlers = new Map<
    string,
    (event: { sender: Sender }, payload: unknown) => Promise<unknown>
  >();
  const capture = {
    changePathsAs: vi.fn(async (_paths, _author, work) =>
      work({
        policy: await readWorkspaceEnginePolicy(rootPath),
        recordDisk: async () => ["data.sqlite"],
        delete: async () => undefined,
      }),
    ),
  } as unknown as NonNullable<Parameters<typeof deleteWorkspacePathByHand>[3]["capture"]>;
  const remove = vi.fn<Dependencies["deleteDatabaseImport"]>(
    async (operation, path, markChanged, admit) =>
      deleteWorkspacePathByHand(
        { workspace: operation.workspace, assertCurrent: () => operation.signal.throwIfAborted() },
        path,
        { kind: "human", humanId: "local:test" },
        {
          capture,
          requestId: "undo-import",
          markDeleted: () => undefined,
          trashItem: async () => {
            throw new Error("No system trash in test");
          },
          markChanged,
          admit,
        },
      ),
  );
  registerDesktopDatabaseIpcHandlers<Sender, { sender: Sender }, RegistryEntry>({
    registerHandler: (channel, handler) => {
      if (handlers.has(channel)) throw new Error("Duplicate channel");
      handlers.set(channel, handler);
    },
    assertTrustedSender: (event) => {
      if (event.sender.id === -1) throw new Error("Untrusted renderer");
    },
    withRendererWorkspaceOperation,
    assertWritableWorkspace: writable,
    shareViewFiles: { read: readOwner },
    workerDatabaseReader: access.workerDatabaseReader,
    editWorkspaceDatabaseInWorker: edit,
    deleteDatabaseImport: remove,
  });
  const invoke = (channel: string, payload: unknown) =>
    Promise.resolve().then(() => {
      const handler = handlers.get(channel);
      if (!handler) throw new Error("Unknown channel");
      return handler({ sender }, payload);
    });
  return {
    workspace,
    registry,
    authority,
    renderers,
    sender,
    edit,
    remove,
    readOwner,
    writable,
    invoke,
    seed: async () => {
      await writeFile(join(rootPath, "data.csv"), "id,value\n1,local value\n2,next value\n");
      return invoke(databaseImportOperations.importToDatabase.channel, importPayload);
    },
  };
}

describe("desktop database IPC composition", () => {
  it("refuses shared-view writes before database edit work", async () => {
    const channel = CHANNELS.applyDatabaseEdit;
    const h = await harness();
    h.registry.setShareView(h.workspace.workspaceId, sharedView);
    await expect(h.invoke(channel, editPayload)).rejects.toThrow("shared view");
    expect(h.writable).toHaveBeenCalledTimes(1);
    expect(h.edit).not.toHaveBeenCalled();
    expect(h.readOwner).not.toHaveBeenCalled();
    expect(existsSync(join(h.workspace.rootPath, "data.sqlite"))).toBe(false);
  });

  it("rejects an import escape in sourceRelativePath", async () => {
    const h = await harness();
    const outside = await createTestScratch("desktop-database-ipc-outside-");
    await writeFile(join(outside, "escape.csv"), "id,value\n1,outside\n");
    await expect(
      h.invoke(databaseImportOperations.importToDatabase.channel, {
        ...importPayload,
        sourceRelativePath: `../${basename(outside)}/escape.csv`,
      }),
    ).rejects.toThrow("Invalid asset path");
    expect(existsSync(join(h.workspace.rootPath, "data.sqlite"))).toBe(false);
  });
});

describe("database import Undo", () => {
  const seed = async (h: Awaited<ReturnType<typeof harness>>) =>
    ImportToDatabaseResult.parse(await h.seed());
  const undo = (h: Awaited<ReturnType<typeof harness>>, operationId: string) =>
    h.invoke(undoChannel, {
      workspaceId: h.workspace.workspaceId,
      operationId,
      relativePath: "data.csv",
    });

  it("refuses an alias substituted for the imported file", async () => {
    const h = await harness(),
      result = await seed(h);
    const bytes = await readFile(join(h.workspace.rootPath, result.path));
    await rm(join(h.workspace.rootPath, result.path));
    await writeFile(join(h.workspace.rootPath, "other.sqlite"), bytes);
    await symlink(
      join(h.workspace.rootPath, "other.sqlite"),
      join(h.workspace.rootPath, result.path),
    );
    await expect(undo(h, result.operationId)).rejects.toThrow(
      "dohc could not undo this import. data.sqlite is no longer the imported file. Keep it or delete it yourself.",
    );
  });
});

describe("database import Undo isolation", () => {
  it("refuses an id in another admitted workspace and keeps the original Undo available", async () => {
    const h = await harness();
    const result = ImportToDatabaseResult.parse(await h.seed());
    const otherRoot = await createTestScratch("undo-other-");
    h.registry.register({
      workspaceId: "workspace-b",
      rootPath: otherRoot,
      kind: "personal",
      mode: "local-first",
    });
    const open = async (workspaceId: string) => {
      const lease = h.authority.acquire(workspaceId);
      try {
        await h.renderers.open(
          h.sender,
          { ...h.registry.find(workspaceId)!, attachmentId: lease.binding.attachmentId },
          "document-1",
        );
      } finally {
        lease.release();
      }
    };
    await open("workspace-b");
    await expect(
      h.invoke(undoChannel, { workspaceId: "workspace-b", operationId: result.operationId }),
    ).rejects.toThrow(
      "dohc could not undo this import in another workspace. Open the workspace where you imported it.",
    );
    expect(h.remove).not.toHaveBeenCalled();
    await open("workspace-a");
    await expect(
      h.invoke(undoChannel, { workspaceId: "workspace-a", operationId: result.operationId }),
    ).resolves.toBeDefined();
  });
});
