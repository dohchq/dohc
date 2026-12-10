import { createHash } from "node:crypto";
import * as fsPromises from "node:fs/promises";
import { lstat, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SharedFileReadOnlyError } from "@dohc/workspace-contracts/relay";
import {
  createShareViewFiles,
  type ResolvedShareViewFilesTarget,
  type PreparedShareViewFilesMount,
  type ShareViewFileChange,
  type ShareViewFilesDependencies,
  type ShareViewFilesStore,
  type ShareViewFilesTarget,
} from "./shareViewFiles";
import type { ShareViewFilesOwnerCapability } from "./shareViewFilesOwner";
import { readSharedViewProjectionDebt, withShareViewRefreshLifecycleLock } from "./sharedView";
import { mountRootFor } from "./shareMounts";
import {
  type WorkspaceOperationLease,
  withExclusiveWorkspaceOperation,
  withStaleSensitiveWorkspaceOperation,
} from "./workspaceAssets";
import { createTestScratch } from "./testTemp";
import { readLocalStateFrom } from "./workspaceLocalState";
import { deferred } from "../testing/deferred";

let sidecarRenameFailure: { path: string; error: Error } | null = null;
let sidecarRemoveFailure: { path: string; error: Error } | null = null;
let afterMaterializationWrite: { path: string; run: () => void } | null = null;

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    writeFile: (async (
      path: Parameters<typeof writeFile>[0],
      data: Parameters<typeof writeFile>[1],
      options?: Parameters<typeof writeFile>[2],
    ) => {
      const result = await actual.writeFile(path, data, options);
      const afterWrite = afterMaterializationWrite;
      if (afterWrite !== null && String(path) === afterWrite.path) {
        afterMaterializationWrite = null;
        afterWrite.run();
      }
      return result;
    }) as typeof writeFile,
    rename: (async (
      oldPath: Parameters<typeof rename>[0],
      newPath: Parameters<typeof rename>[1],
    ) => {
      const failure = sidecarRenameFailure;
      if (failure !== null && String(newPath) === failure.path) {
        sidecarRenameFailure = null;
        throw failure.error;
      }
      return actual.rename(oldPath, newPath);
    }) as typeof rename,
    rm: (async (path: Parameters<typeof rm>[0], options?: Parameters<typeof rm>[1]) => {
      const failure = sidecarRemoveFailure;
      if (failure !== null && String(path) === failure.path) {
        sidecarRemoveFailure = null;
        throw failure.error;
      }
      return actual.rm(path, options);
    }) as typeof rm,
  };
});

// Writers of `.dohc/local` ask the engine's open. Here every view counts as
// opened once its `.dohc/local` exists.
const OPENED = { localStateReady: true };
beforeEach(() => {
  readLocalStateFrom({
    currentBinding: () => OPENED,
    localStateOpenAt: async () => ({ current: () => true }),
  });
});

async function workspaceRoot(): Promise<string> {
  const root = join(await createTestScratch("share-view-files-"), "workspace");
  await mkdir(join(root, ".dohc", "local"), { recursive: true, mode: 0o700 });
  return root;
}

function recordsDir(rootPath: string): string {
  return join(rootPath, ".dohc", "local", "share-refresh");
}

async function writeRecord(rootPath: string, name: string, content: string): Promise<string> {
  await mkdir(recordsDir(rootPath), { recursive: true, mode: 0o700 });
  const path = join(recordsDir(rootPath), name);
  await writeFile(path, content, { encoding: "utf8", mode: 0o600 });
  return path;
}

async function seedPendingMaterializationPaths(
  rootPath: string,
  paths: readonly string[],
): Promise<void> {
  await writeRecord(
    rootPath,
    "pending-materialization.json",
    JSON.stringify({
      counts: Object.fromEntries([...new Set(paths)].map((path) => [path, 1])),
    }),
  );
}

function target(
  rootPath: string,
  access: "view" | "comment" | "edit" = "edit",
): ResolvedShareViewFilesTarget {
  return {
    kind: "standalone",
    workspaceId: "workspace-a",
    storeWorkspaceId: "workspace-a",
    schedulingRootPath: rootPath,
    rootPath,
    shareId: "share-a",
    recipientUserId: "recipient-a",
    granterEmail: "granter@example.com",
    grantedSelector: { paths: [], versionId: "main", access },
    ended: false,
  };
}

function mountTarget(rootPath: string): ResolvedShareViewFilesTarget {
  return {
    ...target(rootPath, "view"),
    kind: "mount",
    workspaceId: "host-a",
    storeWorkspaceId: "host-a:share-a",
    schedulingRootPath: rootPath,
    mountLabel: "granter",
  };
}

function readStore(input: {
  text: string;
  paths?: Array<{ path: string; text: string }>;
}): ShareViewFilesStore {
  const rows = input.paths ?? [{ path: "notes/a.md", text: input.text }];
  return {
    listUnconfirmedSharePaths: vi.fn(async () => ({
      paths: rows.map((row) => row.path),
      unchecked: false,
      checked: 0,
    })),
    ensureMainVersion: vi.fn(async () => ({ id: "main" })),
    readTextFile: vi.fn(async ({ path }: { path: string }) => {
      const row = rows.find((entry) => entry.path === path);
      if (!row) return null;
      const bytes = Buffer.from(row.text, "utf8");
      return {
        path,
        contentKind: "text",
        text: row.text,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      };
    }),
    readBinaryFile: vi.fn(async () => null),
    listTextFileMetadata: vi.fn(async () =>
      rows.map((row, index) => ({
        path: row.path,
        objectId: `object-${index}`,
        contentKind: "text" as const,
        byteLength: Buffer.byteLength(row.text),
        sha256: createHash("sha256").update(row.text).digest("hex"),
        updatedAtMs: 1,
        latestMomentId: `moment-${index}`,
        hasYdocMarker: false,
      })),
    ),
  } as unknown as ShareViewFilesStore;
}

function mutableTextStore(input?: {
  initial?: Array<{ path: string; text: string; pending?: boolean }>;
  afterWrite?: (path: string) => void;
  beforeDelete?: (path: string) => void;
  afterRename?: (fromPath: string, toPath: string) => void;
  afterMetadataRead?: (read: number) => void | Promise<void>;
}): ShareViewFilesStore {
  const rows = new Map<
    string,
    {
      text: string;
      objectId: string;
      latestMomentId: string;
      accepted: boolean;
    }
  >();
  let nextId = 1;
  let metadataReads = 0;
  const moments = new Map<
    string,
    { payload: { before: null; after: { path: string; text: string } } }
  >();
  for (const initial of input?.initial ?? []) {
    const id = nextId++;
    rows.set(initial.path, {
      text: initial.text,
      objectId: `object-${id}`,
      latestMomentId: `moment-${id}`,
      accepted: !initial.pending,
    });
  }
  const snapshots = () =>
    [...rows.entries()].map(([path, row]) => ({
      objectId: row.objectId,
      versionId: "main",
      path,
      contentKind: "text" as const,
      sha256: createHash("sha256").update(row.text).digest("hex"),
      byteLength: Buffer.byteLength(row.text),
      text: row.text,
      updatedAtMs: nextId,
      latestMomentId: row.latestMomentId,
      metadata: { origin: "local-file" as const },
    }));
  return {
    listUnconfirmedSharePaths: vi.fn(async () => ({
      paths: [...rows.entries()].filter(([, row]) => !row.accepted).map(([path]) => path),
      unchecked: false,
      checked: 0,
    })),
    ensureMainVersion: vi.fn(async () => ({ id: "main" })),
    listTextFileMetadata: vi.fn(async () => {
      const rows = snapshots().map(({ text: _text, metadata: _metadata, ...row }) => row);
      metadataReads += 1;
      await input?.afterMetadataRead?.(metadataReads);
      return rows;
    }),
    getMoment: vi.fn(
      async ({ momentId }: { momentId: string }) =>
        moments.get(momentId) ?? { payload: { before: null } },
    ),
    readTextFile: vi.fn(async ({ path }: { path: string }) => {
      return snapshots().find((row) => row.path === path) ?? null;
    }),
    readBinaryFile: vi.fn(async () => null),
    writeTextFile: vi.fn(
      async ({
        path,
        text,
        metadata,
      }: {
        path: string;
        text: string;
        metadata?: { origin: string };
      }) => {
        const existing = rows.get(path);
        const id = nextId++;
        moments.set(`moment-${id}`, { payload: { before: null, after: { path, text } } });
        rows.set(path, {
          text,
          objectId: existing?.objectId ?? `object-${id}`,
          latestMomentId: `moment-${id}`,
          accepted: metadata?.origin === "sync",
        });
        input?.afterWrite?.(path);
        return {};
      },
    ),
    deleteTextFile: vi.fn(async ({ path }: { path: string }) => {
      input?.beforeDelete?.(path);
      rows.delete(path);
      return {};
    }),
    renameTextFile: vi.fn(async ({ fromPath, toPath }: { fromPath: string; toPath: string }) => {
      const row = rows.get(fromPath);
      if (!row) throw new Error(`Missing source: ${fromPath}`);
      rows.delete(fromPath);
      rows.set(toPath, {
        ...row,
        latestMomentId: `moment-${nextId++}`,
        accepted: false,
      });
      input?.afterRename?.(fromPath, toPath);
      return {};
    }),
  } as unknown as ShareViewFilesStore;
}

const unusedReconcilePorts: Pick<
  ShareViewFilesDependencies,
  | "resolveRelay"
  | "pull"
  | "recordRefusals"
  | "markEnded"
  | "updateUnsavedPaths"
  | "retireTarget"
  | "assertProjectionRoot"
  | "createMount"
  | "removeMount"
  | "signedInAccount"
> = {
  signedInAccount: { settle: async () => undefined, current: () => null },
  resolveRelay: async () => null,
  pull: async () => {
    throw new Error("Unexpected pull");
  },
  recordRefusals: async () => undefined,
  markEnded: async () => undefined,
  updateUnsavedPaths: async () => undefined,
  retireTarget: async () => undefined,
  assertProjectionRoot: async () => undefined,
  createMount: async () => undefined,
  removeMount: async () => ({ folderLeft: false }),
};

describe("ShareViewFiles", () => {
  it("refuses a change with the shared-view refusal when it can't read the saved list", async () => {
    const rootPath = await workspaceRoot();
    const path = "docs/a.md";
    const text = "shared file\n";
    const registered = {
      ...target(rootPath),
      grantedSelector: { paths: ["docs"], versionId: null, access: "edit" },
    };
    const store = mutableTextStore({ initial: [{ path, text }] });
    await mkdir(join(rootPath, "docs"));
    await writeFile(join(rootPath, path), text);
    const record = await writeRecord(rootPath, "share-collision-record.json", "not json");
    const files = createShareViewFiles({
      ...unusedReconcilePorts,
      resolveTarget: () => registered,
      openStore: () => store,
    });
    const requested = { kind: "standalone" as const, workspaceId: registered.workspaceId };
    const change = {
      kind: "save" as const,
      path,
      text: "changed\n",
      expectedContentHash: createHash("sha256").update(text).digest("hex"),
    };
    const save = () =>
      withStaleSensitiveWorkspaceOperation(rootPath, (lease) =>
        files.change(lease, requested, change),
      );

    await expect(save()).rejects.toMatchObject({ code: "share-collision-record" });
    expect(await readFile(record, "utf8")).toBe("not json");
    expect(store.writeTextFile).not.toHaveBeenCalled();
    const refusal = new Error("store unavailable");
    vi.mocked(store.listTextFileMetadata).mockRejectedValueOnce(refusal);
    await expect(save()).rejects.toBe(refusal);
  });

  // On a disk that ignores case, notes.md owns the one file and Notes.md is
  // held behind it. Saving, deleting or moving Notes.md would write
  // over notes.md's file, so each change is refused and nothing changes.
  it("refuses a change to a spelling held behind another one's file", async (context) => {
    const rootPath = await workspaceRoot();
    await writeFile(join(rootPath, "probe.md"), "");
    const ignoresCase = await lstat(join(rootPath, "PROBE.md")).then(
      () => true,
      () => false,
    );
    await rm(join(rootPath, "probe.md"));
    if (!ignoresCase) context.skip("this disk keeps case apart");
    const registered = target(rootPath);
    const store = mutableTextStore({
      initial: [
        { path: "notes.md", text: "n\n" },
        { path: "Notes.md", text: "N\n" },
      ],
    });
    await writeFile(join(rootPath, "notes.md"), "n\n");
    await writeRecord(
      rootPath,
      "share-collision-record.json",
      JSON.stringify({ shareId: registered.shareId, paths: ["Notes.md"] }),
    );
    const files = createShareViewFiles({
      ...unusedReconcilePorts,
      resolveTarget: () => registered,
      openStore: () => store,
    });
    const requested = { kind: "standalone" as const, workspaceId: registered.workspaceId };
    const changes: ShareViewFileChange[] = [
      {
        kind: "save",
        path: "Notes.md",
        text: "edited\n",
        expectedContentHash: createHash("sha256").update("N\n").digest("hex"),
      },
      { kind: "delete", path: "Notes.md" },
      { kind: "move", fromPath: "Notes.md", toPath: "moved.md" },
    ];
    for (const change of changes) {
      await expect(
        withStaleSensitiveWorkspaceOperation(rootPath, (lease) =>
          files.change(lease, requested, change),
        ),
      ).rejects.toThrow(
        "dohc did not change Notes.md. This machine treats Notes.md and notes.md as the same name.",
      );
    }
    expect(store.writeTextFile).not.toHaveBeenCalled();
    expect(store.deleteTextFile).not.toHaveBeenCalled();
    expect(await readFile(join(rootPath, "notes.md"), "utf8")).toBe("n\n");
  });

  it.each(["end", "narrow"] as const)(
    "captures an on-disk Edit change before %s and keeps it after a later read",
    async (restriction) => {
      const rootPath = await workspaceRoot();
      const path = "tasks/notes.md";
      const registered = {
        ...target(rootPath),
        grantedSelector: { paths: ["tasks"], versionId: null, access: "edit" as "edit" | "view" },
      };
      const store = mutableTextStore({ initial: [{ path, text: "owner version\n" }] });
      await mkdir(join(rootPath, "tasks"), { recursive: true });
      await writeFile(join(rootPath, path), "recipient agent edit\n");
      const markEnded = vi.fn(async () => {
        registered.ended = true;
      });
      const retireTarget = vi.fn(async () => undefined);
      const pull = vi.fn(unusedReconcilePorts.pull);
      const files = createShareViewFiles({
        ...unusedReconcilePorts,
        resolveTarget: () => registered,
        openStore: () => store,
        markEnded,
        retireTarget,
        pull,
      });
      const requested = { kind: "standalone" as const, workspaceId: registered.workspaceId };
      await withStaleSensitiveWorkspaceOperation(rootPath, async (lease) => {
        if (restriction === "end") await files.end(lease, requested, () => undefined);
        else
          await files.narrow(
            lease,
            requested,
            () => undefined,
            async () => {
              registered.grantedSelector.access = "view";
            },
          );
      });
      expect(store.writeTextFile).toHaveBeenCalledWith(
        expect.objectContaining({
          path,
          text: "recipient agent edit\n",
          metadata: { origin: "local-file" },
        }),
      );
      await withStaleSensitiveWorkspaceOperation(rootPath, (lease) =>
        files.reconcile(lease, requested, "settle"),
      );
      expect(await readFile(join(rootPath, path), "utf8")).toBe("recipient agent edit\n");
      expect(
        await store.readTextFile({ workspaceId: registered.workspaceId, versionId: "main", path }),
      ).toMatchObject({ text: "recipient agent edit\n" });
      expect(pull).not.toHaveBeenCalled();
      if (restriction === "end") {
        expect(markEnded.mock.invocationCallOrder[0]).toBeLessThan(
          retireTarget.mock.invocationCallOrder[0]!,
        );
        expect(vi.mocked(store.writeTextFile).mock.invocationCallOrder[0]).toBeLessThan(
          markEnded.mock.invocationCallOrder[0]!,
        );
      }
    },
  );
  it.each(["end", "narrow"] as const)(
    "publishes %s despite unreadable files and retries them after restart and unlock",
    async (restriction) => {
      const rootPath = await workspaceRoot();
      const locked = "tasks/locked.md";
      const good = "tasks/good.md";
      const registered = {
        ...target(rootPath),
        unsavedPaths: undefined as string[] | null | undefined,
        grantedSelector: { paths: ["tasks"], versionId: null, access: "edit" as "edit" | "view" },
      };
      const store = mutableTextStore({
        initial: [locked, good].map((path) => ({ path, text: "owner version\n" })),
      });
      await mkdir(join(rootPath, "tasks"), { recursive: true });
      for (const path of [locked, good]) await writeFile(join(rootPath, path), "recipient edit\n");
      // A pending file's inspection failure must not throw before markEnded.
      await seedPendingMaterializationPaths(rootPath, [locked]);
      const original = fsPromises.lstat;
      const inspect = vi.spyOn(fsPromises, "lstat").mockImplementation((...args) => {
        if (String(args[0]) === join(rootPath, locked))
          return Promise.reject(Object.assign(new Error("locked"), { code: "EACCES" }));
        return original(...args);
      });
      const ports = {
        ...unusedReconcilePorts,
        resolveTarget: () => registered,
        openStore: () => store,
        markEnded: async (
          _target: ResolvedShareViewFilesTarget,
          unsavedPaths?: string[] | null,
        ) => {
          registered.ended = true;
          registered.unsavedPaths = unsavedPaths;
        },
      };
      const files = createShareViewFiles(ports);
      const requested = { kind: "standalone" as const, workspaceId: registered.workspaceId };
      let saved: typeof registered;
      try {
        await withStaleSensitiveWorkspaceOperation(rootPath, async (lease) => {
          if (restriction === "end") await files.end(lease, requested, () => undefined);
          else
            await files.narrow(
              lease,
              requested,
              () => undefined,
              async (unsavedPaths) => {
                registered.grantedSelector.access = "view";
                registered.unsavedPaths = unsavedPaths;
              },
            );
        });
        expect(registered.unsavedPaths).toEqual([locked]);
        expect(store.writeTextFile).toHaveBeenCalledWith(
          expect.objectContaining({ path: good, text: "recipient edit\n" }),
        );
        expect(
          restriction === "end" ? registered.ended : registered.grantedSelector.access === "view",
        ).toBe(true);
        saved = JSON.parse(JSON.stringify(registered)) as typeof registered;
        const restarted = createShareViewFiles({
          ...ports,
          resolveTarget: () => saved,
          updateUnsavedPaths: async (_target, paths) => {
            saved.unsavedPaths = paths;
          },
          resolveRelay: async () => ({ baseUrl: "https://relay.example", token: "token" }),
          pull: async () => ({
            fetched: 1,
            applied: 1,
            skipped: 0,
            refusals: [],
            refusalCount: 0,
            changedPaths: [{ path: locked, operation: "write", contentKind: "text" }],
            nextCursor: 1,
            commitCursor: async () => undefined,
          }),
        });
        for (const text of ["new owner version\n", null, "owner re-added\n"]) {
          if (text === null)
            await store.deleteTextFile({
              workspaceId: saved.workspaceId,
              versionId: "main",
              path: locked,
              metadata: { origin: "local-file" },
            });
          else
            await store.writeTextFile({
              workspaceId: saved.workspaceId,
              versionId: "main",
              path: locked,
              text,
              metadata: { origin: "local-file" },
            });
          await withStaleSensitiveWorkspaceOperation(rootPath, (lease) =>
            restarted.reconcile(lease, requested, "settle"),
          );
          expect(await readFile(join(rootPath, locked), "utf8")).toBe("recipient edit\n");
          await withStaleSensitiveWorkspaceOperation(rootPath, (lease) =>
            restarted.reconcile(lease, requested, "refresh"),
          );
          expect(await readFile(join(rootPath, locked), "utf8")).toBe("recipient edit\n");
          expect(saved.unsavedPaths).toEqual([locked]);
        }
      } finally {
        inspect.mockRestore();
      }
      const restarted = createShareViewFiles({
        ...ports,
        resolveTarget: () => saved,
        updateUnsavedPaths: async (_target, paths) => {
          saved.unsavedPaths = paths;
        },
        resolveRelay: async () => ({ baseUrl: "https://relay.example", token: "token" }),
        pull: async () => {
          await store.writeTextFile({
            workspaceId: saved.workspaceId,
            versionId: "main",
            path: locked,
            text: "later owner update\n",
            metadata: { origin: "local-file" },
          });
          return {
            fetched: 1,
            applied: 1,
            skipped: 0,
            refusals: [],
            refusalCount: 0,
            changedPaths: [{ path: locked, operation: "write", contentKind: "text" }],
            nextCursor: 2,
            commitCursor: async () => undefined,
          };
        },
      });
      await withStaleSensitiveWorkspaceOperation(rootPath, (lease) =>
        restarted.reconcile(lease, requested, "settle"),
      );
      expect(saved!.unsavedPaths).toEqual([]);
      expect(
        await store.readTextFile({
          workspaceId: saved!.workspaceId,
          versionId: "main",
          path: locked,
        }),
      ).toMatchObject({ text: "recipient edit\n" });
      await withStaleSensitiveWorkspaceOperation(rootPath, (lease) =>
        restarted.reconcile(lease, requested, "refresh"),
      );
      expect(await readFile(join(rootPath, locked), "utf8")).toBe(
        restriction === "end" ? "recipient edit\n" : "later owner update\n",
      );
    },
  );

  it("refuses automation saves on mounted shares", async () => {
    const rootPath = await workspaceRoot();
    const initial = "version: 1\nautomations: []\n";
    const store = mutableTextStore({
      initial: [{ path: "Tasks/automations.yaml", text: initial }],
    });
    const registered = {
      ...mountTarget(rootPath),
      grantedSelector: {
        paths: ["Tasks"],
        versionId: null as string | null,
        access: "edit" as "edit" | "view" | "comment",
      },
    };
    const requested = {
      kind: "mount" as const,
      workspaceId: registered.workspaceId,
      shareId: registered.shareId!,
    };
    const files = createShareViewFiles({
      ...unusedReconcilePorts,
      resolveTarget: () => registered,
      openStore: () => store,
    });
    const save = (path: string) =>
      withStaleSensitiveWorkspaceOperation(rootPath, (lease) =>
        files.change(lease, requested, {
          kind: "save",
          path,
          text: initial,
          expectedContentHash: createHash("sha256").update(initial).digest("hex"),
        }),
      );
    await expect(save("Tasks/automations.yaml")).rejects.toBeInstanceOf(SharedFileReadOnlyError);
    await expect(save("Tasks/collection.yaml")).rejects.toBeInstanceOf(SharedFileReadOnlyError);
    for (const access of ["view", "comment"] as const) {
      registered.grantedSelector.access = access;
      await expect(save("Tasks/automations.yaml")).rejects.toBeInstanceOf(SharedFileReadOnlyError);
    }
    registered.grantedSelector.access = "edit";
    registered.grantedSelector.versionId = "saved";
    await expect(save("Tasks/automations.yaml")).rejects.toBeInstanceOf(SharedFileReadOnlyError);
    registered.grantedSelector.versionId = null;
    registered.grantedSelector.paths = ["Tasks/one.md"];
    await expect(save("Tasks/automations.yaml")).rejects.toBeInstanceOf(SharedFileReadOnlyError);
    registered.grantedSelector.paths = ["Tasks"];
    await expect(save("Tasks/automations.yaml")).rejects.toBeInstanceOf(SharedFileReadOnlyError);
    expect(store.writeTextFile).not.toHaveBeenCalled();
  });

  it("does not expose raw share-view mutations and rejects forged ownership", async () => {
    const [sharedView, fileChanges, shareMounts] = await Promise.all([
      import("./sharedView"),
      import("./shareViewFileChanges"),
      import("./shareMounts"),
    ]);
    for (const name of [
      "materializeSharedViewPaths",
      "writeDiskContentToStore",
      "writePendingMaterializationPaths",
      "clearPendingMaterializationPaths",
      "clearPullInFlightMarker",
      "recordCollisionPaths",
      "clearCollisionRecordPaths",
      "captureSharedViewLocalDivergence",
      "captureStandaloneShareViewDivergence",
      "refreshSharedViewOnce",
      "refreshCapturedShareView",
      "reconcileStandaloneShareView",
      "readCollisionRecordPaths",
    ]) {
      expect(sharedView).not.toHaveProperty(name);
    }
    for (const name of [
      "applyShareViewTextWrite",
      "applyShareViewFileCreate",
      "applyShareViewPathMove",
      "applyShareViewPathDelete",
      "applyShareViewFileImport",
    ]) {
      expect(fileChanges).not.toHaveProperty(name);
    }
    for (const name of [
      "createMountDirectory",
      "removeMountFolder",
      "removeShareMountProjection",
    ]) {
      expect(shareMounts).not.toHaveProperty(name);
    }

    const forged = {} as ShareViewFilesOwnerCapability;
    await expect(shareMounts.shareViewFilesMountProjection(forged).create()).rejects.toThrow(
      "ownership admission is inactive",
    );
    const projection = sharedView.shareViewFilesProjection(forged);
    const rootPath = await workspaceRoot();
    expect(() => projection.markPending(rootPath, ["notes/forged.md"])).toThrow(
      "ownership admission is inactive",
    );
    const forgedStore = readStore({ text: "" });
    const lifecycle = sharedView.createShareViewLifecycle(forged);
    expect(() =>
      lifecycle.captureShared({
        rootDir: "unused",
        workspaceId: "unused",
        store: forgedStore,
        journalsAt: () => true,
        shareId: "unused",
      }),
    ).toThrow("ownership admission is inactive");
    expect(() =>
      lifecycle.captureStandaloneRefresh({
        rootDir: "unused",
        workspaceId: "unused",
        store: forgedStore,
        pinnedSelector: { paths: [], versionId: "main", access: "edit" },
        shareId: "unused",
        ended: false,
      }),
    ).toThrow("ownership admission is inactive");
    expect(forgedStore.ensureMainVersion).not.toHaveBeenCalled();

    const forgedChanges = fileChanges.createShareViewFileChanges(forged);
    const store = mutableTextStore({
      initial: [{ path: "notes/existing.md", text: "canonical\n" }],
    });
    await expect(
      forgedChanges.writeText({
        relativePath: "notes/existing.md",
        text: "forged\n",
        expectedContentHash: "not-the-current-hash",
        shareViewStore: () => store,
        assertAdmitted: () => undefined,
      }),
    ).rejects.toThrow("ownership admission is inactive");
    expect(store.ensureMainVersion).not.toHaveBeenCalled();
  });

  it.each([
    ["edit", "pending"],
    ["view", "pending"],
    ["edit", "collision"],
    ["view", "collision"],
  ] as const)(
    "fails closed for a %s share when %s debt persistence fails after pull",
    async (access, failedRecord) => {
      const rootPath = await workspaceRoot();
      const path = "docs/pull-window.md";
      const store = mutableTextStore();
      const resolved = target(rootPath, access);
      const files = createShareViewFiles({
        ...unusedReconcilePorts,
        resolveTarget: () => resolved,
        openStore: () => store,
        resolveRelay: async () => ({
          baseUrl: "https://relay.example",
          token: "test-token",
        }),
        pull: async (_target, _relay, input) => {
          await mkdir(join(rootPath, "docs"), { recursive: true });
          await writeFile(join(rootPath, path), "recipient bytes\n", "utf8");
          await store.writeTextFile!({
            workspaceId: "workspace-a",
            versionId: "main",
            path,
            text: "new canonical\n",
            metadata: { origin: "sync" },
          });
          if (failedRecord === "pending") {
            sidecarRenameFailure = {
              path: join(recordsDir(rootPath), "pending-materialization.json"),
              error: new Error("pending marker persistence failed"),
            };
          }
          await input.recordChangedPaths?.([path]);
          if (failedRecord === "collision") {
            sidecarRenameFailure = {
              path: join(recordsDir(rootPath), "share-collision-record.json"),
              error: new Error("collision persistence failed"),
            };
          }
          await input.recordCollisions?.([path]);
          return {
            fetched: 1,
            applied: 1,
            skipped: 0,
            refusals: [],
            refusalCount: 0,
            changedPaths: [{ path, operation: "write" as const, contentKind: "text" as const }],
            nextCursor: 1,
            commitCursor: async () => undefined,
          };
        },
      });
      const requested = {
        kind: "standalone" as const,
        workspaceId: "workspace-a",
      };

      try {
        const failed = await withStaleSensitiveWorkspaceOperation(rootPath, (lease) =>
          files.reconcile(lease, requested, "refresh"),
        );
        expect(failed).toMatchObject({
          kind: "refresh",
          outcome: { ok: false },
        });

        const repaired = await withStaleSensitiveWorkspaceOperation(rootPath, (lease) =>
          files.reconcile(lease, requested, "repair"),
        );
        expect(repaired).toMatchObject({
          kind: "repair",
          repairedPaths: 0,
          unjournalablePaths: [{ path, reason: "local-collision" }],
        });
        await expect(readFile(join(rootPath, path), "utf8")).resolves.toBe("recipient bytes\n");
        await expect(readSharedViewProjectionDebt(rootPath, "share-a")).resolves.toMatchObject({
          pullInFlight: true,
        });
        await expect(
          store.readTextFile!({
            workspaceId: "workspace-a",
            versionId: "main",
            path,
          }),
        ).resolves.toMatchObject({ text: "new canonical\n" });
      } finally {
        sidecarRenameFailure = null;
      }
    },
  );

  it("rejects cross-target projection claims before touching the other root", async () => {
    const hostRoot = await workspaceRoot();
    const otherRoot = await workspaceRoot();
    const mountLabel = "granter";
    const prepared: PreparedShareViewFilesMount = {
      kind: "mount",
      workspaceId: "host-a",
      storeWorkspaceId: "host-a:share-a",
      schedulingRootPath: hostRoot,
      rootPath: mountRootFor(hostRoot, mountLabel),
      shareId: "share-a",
      mountLabel,
      granterEmail: null,
      grantedSelector: { paths: [], versionId: "main", access: "view" },
      ended: false,
      relayUrl: "https://relay.example",
      recipientEmail: null,
    };
    const files = createShareViewFiles({
      ...unusedReconcilePorts,
      resolveTarget: () => null,
      openStore: () => mutableTextStore(),
      createMount: async (owner) => {
        await import("./sharedView").then((sharedView) =>
          sharedView.shareViewFilesProjection(owner).markPending(otherRoot, ["notes/forged.md"]),
        );
      },
    });

    await expect(
      withExclusiveWorkspaceOperation(hostRoot, (_changed, lease) => files.mount(lease, prepared)),
    ).rejects.toThrow("belongs to another target");
    await expect(lstat(recordsDir(otherRoot))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("rejects a mount lease admitted for another workspace root", async () => {
    const hostRoot = await workspaceRoot();
    const otherRoot = await workspaceRoot();
    const prepared: PreparedShareViewFilesMount = {
      kind: "mount",
      workspaceId: "host-a",
      storeWorkspaceId: "host-a:share-a",
      schedulingRootPath: hostRoot,
      rootPath: mountRootFor(hostRoot, "granter"),
      shareId: "share-a",
      mountLabel: "granter",
      granterEmail: null,
      grantedSelector: { paths: [], versionId: "main", access: "view" },
      ended: false,
      relayUrl: "https://relay.example",
      recipientEmail: null,
    };
    const createMount = vi.fn(async () => undefined);
    const resolveTarget = vi.fn(() => null);
    const files = createShareViewFiles({
      ...unusedReconcilePorts,
      resolveTarget,
      openStore: () => mutableTextStore(),
      createMount,
    });

    await expect(
      withExclusiveWorkspaceOperation(otherRoot, (_changed, lease) => files.mount(lease, prepared)),
    ).rejects.toThrow("Workspace operation lease is inactive or belongs to another root.");
    expect(resolveTarget).not.toHaveBeenCalled();
    expect(createMount).not.toHaveBeenCalled();
  });

  it("rejects an expired lease before resolving any mutation target", async () => {
    const rootPath = await workspaceRoot();
    const mountRoot = join(rootPath, "mount");
    await mkdir(mountRoot, { recursive: true });
    let expiredLease!: WorkspaceOperationLease;
    await withStaleSensitiveWorkspaceOperation(rootPath, async (lease) => {
      expiredLease = lease;
    });
    const exclusiveStarted = deferred();
    const releaseExclusive = deferred();
    const exclusive = withExclusiveWorkspaceOperation(rootPath, async () => {
      exclusiveStarted.resolve();
      await releaseExclusive.promise;
    });
    await exclusiveStarted.promise;

    const mounted = {
      ...mountTarget(mountRoot),
      schedulingRootPath: rootPath,
    };
    const resolveTarget = vi.fn((requested: ShareViewFilesTarget) =>
      requested.kind === "mount" ? mounted : target(rootPath),
    );
    const store = mutableTextStore();
    const removeMount = vi.fn(async () => ({ folderLeft: false }));
    const files = createShareViewFiles({
      ...unusedReconcilePorts,
      resolveTarget,
      openStore: () => store,
      removeMount,
    });
    const standalone = {
      kind: "standalone" as const,
      workspaceId: "workspace-a",
    };
    const mount = {
      kind: "mount" as const,
      workspaceId: "host-a",
      shareId: "share-a",
    };

    try {
      const outcomes = await Promise.all(
        [
          files.change(expiredLease, standalone, {
            kind: "create",
            path: "notes/new.md",
            initialText: "new\n",
          }),
          files.change(expiredLease, standalone, {
            kind: "move",
            fromPath: "notes/same.md",
            toPath: "notes/same.md",
          }),
          files.change(expiredLease, standalone, {
            kind: "import",
            absolutePaths: [],
            screenAgainstRoots: null,
            targetDir: undefined,
          }),
          files.reconcile(expiredLease, mount, "repair"),
          files.unmount(expiredLease, mount),
        ].map(async (attempt) => {
          try {
            await attempt;
            return "resolved";
          } catch (error) {
            return error instanceof Error ? error.message : String(error);
          }
        }),
      );

      expect(outcomes).toEqual(
        Array(5).fill("Workspace operation lease is inactive or belongs to another root."),
      );
      expect(resolveTarget).not.toHaveBeenCalled();
      expect(removeMount).not.toHaveBeenCalled();
    } finally {
      releaseExclusive.resolve();
      await exclusive;
    }
  });

  it("keeps a mounted file apart across refreshes", async () => {
    const rootPath = await workspaceRoot();
    const path = "docs/collision.md";
    await mkdir(join(rootPath, "docs"), { recursive: true });
    await writeFile(join(rootPath, path), "recipient data\n", "utf8");
    await writeRecord(rootPath, "share-collision-record.json", "not json");
    const store = mutableTextStore({
      initial: [{ path, text: "granter old\n" }],
    });
    const files = createShareViewFiles({
      ...unusedReconcilePorts,
      resolveTarget: () => mountTarget(rootPath),
      openStore: () => store,
      resolveRelay: async () => ({
        baseUrl: "https://relay.example",
        token: "test-token",
      }),
      pull: async () => {
        await store.writeTextFile({
          workspaceId: "host-a:share-a",
          versionId: "main",
          path,
          text: "granter new\n",
          metadata: { origin: "sync" },
        });
        return {
          fetched: 1,
          applied: 1,
          skipped: 0,
          refusals: [],
          refusalCount: 0,
          changedPaths: [{ path, operation: "write" as const, contentKind: "text" as const }],
          nextCursor: 1,
          commitCursor: async () => undefined,
        };
      },
    });
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      const result = await withStaleSensitiveWorkspaceOperation(rootPath, (lease) =>
        files.reconcile(
          lease,
          { kind: "mount", workspaceId: "host-a", shareId: "share-a" },
          "refresh",
        ),
      );
      await expect(readFile(join(rootPath, path), "utf8")).resolves.toBe("recipient data\n");
      await expect(
        files.projectionStatus({
          kind: "mount",
          workspaceId: "host-a",
          shareId: "share-a",
        }),
      ).resolves.toEqual({
        state: "pending",
        pendingPathCount: 0,
        pendingPaths: [],
        collisionPathCount: 1,
        collisionPaths: [path],
        heldPathCount: 1,
        heldPaths: [{ path, reason: "local-collision" }],
        pullInFlight: false,
      });
      expect(result).toMatchObject({
        kind: "refresh",
        outcome: {
          status: "updated",
          changedPaths: 1,
          excludedPaths: [path],
          collisionRecordQuarantined: true,
          unjournalablePaths: [{ path, reason: "local-collision" }],
        },
      });

      await withStaleSensitiveWorkspaceOperation(rootPath, (lease) =>
        files.reconcile(
          lease,
          { kind: "mount", workspaceId: "host-a", shareId: "share-a" },
          "repair",
        ),
      );
      await expect(readFile(join(rootPath, path), "utf8")).resolves.toBe("recipient data\n");
      await expect(readSharedViewProjectionDebt(rootPath, "share-a")).resolves.toMatchObject({
        collisionPaths: new Set([path]),
      });
      await expect(
        files.projectionStatus({
          kind: "mount",
          workspaceId: "host-a",
          shareId: "share-a",
        }),
      ).resolves.toEqual({
        state: "pending",
        pendingPathCount: 0,
        pendingPaths: [],
        collisionPathCount: 1,
        collisionPaths: [path],
        heldPathCount: 1,
        heldPaths: [{ path, reason: "local-collision" }],
        pullInFlight: false,
      });

      const refreshed = await withStaleSensitiveWorkspaceOperation(rootPath, (lease) =>
        files.reconcile(
          lease,
          { kind: "mount", workspaceId: "host-a", shareId: "share-a" },
          "refresh",
        ),
      );
      expect(refreshed).toMatchObject({
        kind: "refresh",
        outcome: {
          unjournalablePaths: [{ path, reason: "local-collision" }],
        },
      });
      expect(refreshed).not.toHaveProperty("outcome.collisionRecordQuarantined");
      await expect(readFile(join(rootPath, path), "utf8")).resolves.toBe("recipient data\n");
      await expect(readSharedViewProjectionDebt(rootPath, "share-a")).resolves.toMatchObject({
        collisionPaths: new Set([path]),
      });

      await rm(join(rootPath, path));
      await withStaleSensitiveWorkspaceOperation(rootPath, (lease) =>
        files.reconcile(
          lease,
          { kind: "mount", workspaceId: "host-a", shareId: "share-a" },
          "refresh",
        ),
      );
      await expect(readFile(join(rootPath, path), "utf8")).resolves.toBe("granter new\n");
      await expect(readSharedViewProjectionDebt(rootPath, "share-a")).resolves.toMatchObject({
        collisionPaths: new Set(),
      });
      await expect(
        files.projectionStatus({
          kind: "mount",
          workspaceId: "host-a",
          shareId: "share-a",
        }),
      ).resolves.toEqual({ state: "current" });
    } finally {
      errorLog.mockRestore();
    }
  });

  it("keeps canonical reads and listings on the shared-file security floor", async () => {
    const rootPath = await workspaceRoot();
    const store = readStore({
      text: "unused",
      paths: [
        { path: "notes/a.md", text: "shared\n" },
        { path: ".env", text: "SECRET=not-shared\n" },
      ],
    });
    const files = createShareViewFiles({
      ...unusedReconcilePorts,
      resolveTarget: () => target(rootPath),
      openStore: () => store,
    });

    await expect(
      files.read(
        { kind: "standalone", workspaceId: "workspace-a" },
        { kind: "text", path: ".env" },
      ),
    ).rejects.toBeInstanceOf(SharedFileReadOnlyError);
    await expect(files.list({ kind: "standalone", workspaceId: "workspace-a" })).resolves.toEqual({
      files: [{ path: "notes/a.md", kind: "file" }],
      folders: ["notes"],
    });
  });

  it("refuses a dynamically chosen import path outside the pinned grant", async () => {
    const rootPath = await workspaceRoot();
    const source = join(rootPath, "outside.txt");
    await writeFile(source, "outside\n", "utf8");
    const store = mutableTextStore();
    const scoped = {
      ...target(rootPath),
      grantedSelector: {
        paths: ["notes"],
        versionId: null,
        access: "edit" as const,
      },
    };
    const files = createShareViewFiles({
      ...unusedReconcilePorts,
      resolveTarget: () => scoped,
      openStore: () => store,
    });

    await expect(
      withStaleSensitiveWorkspaceOperation(rootPath, (lease) =>
        files.change(
          lease,
          { kind: "standalone", workspaceId: "workspace-a" },
          {
            kind: "import",
            absolutePaths: [source],
            screenAgainstRoots: null,
            targetDir: undefined,
          },
        ),
      ),
    ).rejects.toBeInstanceOf(SharedFileReadOnlyError);
    expect(store.writeTextFile).not.toHaveBeenCalled();
  });

  it("writes a page in a joined workspace at Edit and refuses a path outside the member's reach", async () => {
    const rootPath = await workspaceRoot();
    const store = mutableTextStore({ initial: [] });
    const joined = {
      ...target(rootPath),
      grantedSelector: {
        paths: [],
        versionId: null,
        access: "edit" as const,
        wholeWorkspace: true as const,
      },
    };
    const files = createShareViewFiles({
      ...unusedReconcilePorts,
      resolveTarget: () => joined,
      openStore: () => store,
    });
    const create = (path: string) =>
      withStaleSensitiveWorkspaceOperation(rootPath, (lease) =>
        files.change(
          lease,
          { kind: "standalone", workspaceId: "workspace-a" },
          { kind: "create", path, initialText: "Idea\n" },
        ),
      );

    await expect(create("ideas/new.md")).resolves.toMatchObject({ status: "committed" });
    await expect(readFile(join(rootPath, "ideas/new.md"), "utf8")).resolves.toBe("Idea\n");
    await expect(create(".env/secret.md")).rejects.toBeInstanceOf(SharedFileReadOnlyError);
  });

  it("validates a mount root before canonical or sidecar access", async () => {
    const rootPath = await workspaceRoot();
    const unsafeRoot = new Error("mount root escaped its host workspace");
    const assertProjectionRoot = vi.fn(async () => {
      throw unsafeRoot;
    });
    const openStore = vi.fn(() => readStore({ text: "must not open" }));
    const files = createShareViewFiles({
      ...unusedReconcilePorts,
      assertProjectionRoot,
      resolveTarget: () => mountTarget(rootPath),
      openStore,
    });
    const requested = {
      kind: "mount" as const,
      workspaceId: "host-a",
      shareId: "share-a",
    };
    const operations: Array<{ name: string; run: () => Promise<unknown> }> = [
      {
        name: "read",
        run: () => files.read(requested, { kind: "text", path: "notes/a.md" }),
      },
      { name: "list", run: () => files.list(requested) },
      {
        name: "projection status",
        run: () => files.projectionStatus(requested),
      },
      {
        name: "reconcile",
        run: () =>
          withStaleSensitiveWorkspaceOperation(rootPath, (lease) =>
            files.reconcile(lease, requested, "repair"),
          ),
      },
    ];

    for (const operation of operations) {
      assertProjectionRoot.mockClear();
      openStore.mockClear();

      await expect(operation.run(), operation.name).rejects.toBe(unsafeRoot);
      expect(assertProjectionRoot, operation.name).toHaveBeenCalledOnce();
      expect(openStore, operation.name).not.toHaveBeenCalled();
    }
  });

  it("honors a canonical commit proved after a lost daemon response", async () => {
    const rootPath = await workspaceRoot();
    const transportError = Object.assign(new Error("daemon timed out"), {
      code: "transport-error",
    });
    const store = mutableTextStore({
      afterWrite: () => {
        throw transportError;
      },
    });
    const files = createShareViewFiles({
      ...unusedReconcilePorts,
      resolveTarget: () => target(rootPath),
      openStore: () => store,
    });

    const outcome = await withStaleSensitiveWorkspaceOperation(rootPath, (lease) =>
      files.change(
        lease,
        { kind: "standalone", workspaceId: "workspace-a" },
        { kind: "create", path: "notes/new.md", initialText: "landed\n" },
      ),
    );

    expect(outcome).toMatchObject({
      status: "committed",
      kind: "create",
      projection: "pending",
      value: "notes/new.md",
    });
    expect(store.writeTextFile).toHaveBeenCalledTimes(1);
    await expect(
      files.read(
        { kind: "standalone", workspaceId: "workspace-a" },
        { kind: "text", path: "notes/new.md" },
      ),
    ).resolves.toMatchObject({ text: "landed\n" });
  });

  it("refuses a move through a physical alias into its source before changing the store", async () => {
    const rootPath = await workspaceRoot();
    const plans = join(rootPath, "docs", "plans");
    await mkdir(plans, { recursive: true });
    await writeFile(join(plans, "a.md"), "a\n", "utf8");
    await symlink(plans, join(rootPath, "docs", "alias"), "junction");
    const store = mutableTextStore({
      initial: [{ path: "docs/plans/a.md", text: "a\n" }],
    });
    const files = createShareViewFiles({
      ...unusedReconcilePorts,
      resolveTarget: () => target(rootPath),
      openStore: () => store,
    });

    await expect(
      withStaleSensitiveWorkspaceOperation(rootPath, (lease) =>
        files.change(
          lease,
          { kind: "standalone", workspaceId: "workspace-a" },
          {
            kind: "move",
            fromPath: "docs/plans",
            toPath: "docs/alias/archive",
          },
        ),
      ),
    ).rejects.toThrow("Cannot move a path into itself: docs/plans");

    expect(store.renameTextFile).not.toHaveBeenCalled();
    await expect(readFile(join(plans, "a.md"), "utf8")).resolves.toBe("a\n");
    await expect(readSharedViewProjectionDebt(rootPath, "share-a")).resolves.toMatchObject({
      pendingPaths: new Set(),
    });
  });
});

it("keeps link reads inside the share target gate and tracked-path floor, including ended local shares", async () => {
  const rootPath = await workspaceRoot();
  const requested = { kind: "standalone" as const, workspaceId: "workspace-a" };
  let current: ResolvedShareViewFilesTarget | null = { ...target(rootPath), ended: true };
  const page = {
    versionId: "main",
    subject: { path: "notes/a.md", objectId: "a" },
    entries: [
      {
        source: "notes/b.md",
        title: "B",
        ordinal: 0,
        span: [0, 5] as [number, number],
        line: 1,
        snippet: "[[a]]",
        highlightStart: 0,
        highlightEnd: 5,
      },
      {
        source: ".env",
        title: "secret",
        ordinal: 0,
        span: [0, 5] as [number, number],
        line: 1,
        snippet: "[[a]]",
        highlightStart: 0,
        highlightEnd: 5,
      },
    ],
    unchecked: ["notes/c.md", ".env"],
    nextCursor: null,
    complete: false,
    indexBuilding: false,
    mountsCovered: true,
  };
  const store = Object.assign(readStore({ text: "" }), {
    incomingLinks: vi.fn(async () => page),
    resolveLinks: vi.fn(async () => ({
      versionId: "main",
      results: [
        { path: "notes/a.md", fragment: null },
        { path: ".env", fragment: null },
        { path: null, create: "notes/new.md", fragment: null },
        { path: null, create: ".env.local", fragment: null },
      ],
      mountsCovered: true,
    })),
  });
  const openStore = vi.fn(() => store);
  const files = createShareViewFiles({
    ...unusedReconcilePorts,
    resolveTarget: () => current,
    openStore,
  });
  expect(await files.linksIn(requested, { subject: { path: "notes/a.md" } })).toMatchObject({
    entries: [page.entries[0]],
    unchecked: ["notes/c.md"],
  });
  expect(
    await files.linksResolve(requested, {
      source: "notes/b.md",
      literals: [
        { kind: "wikilink", literal: "a" },
        { kind: "wikilink", literal: ".env" },
      ],
    }),
  ).toMatchObject({
    results: [
      { path: "notes/a.md", fragment: null },
      null,
      { path: null, create: "notes/new.md", fragment: null },
      null,
    ],
  });
  await expect(
    files.linksResolve(requested, { source: ".env", literals: [] }),
  ).rejects.toBeInstanceOf(SharedFileReadOnlyError);
  await withShareViewRefreshLifecycleLock(rootPath, async () => {
    const pending = files.linksIn(requested, { subject: { path: "notes/a.md" } });
    current = null;
    return { pending };
  }).then(async ({ pending }) => {
    await expect(pending).rejects.toThrow();
  });
  expect(openStore).toHaveBeenCalledTimes(3);
});
