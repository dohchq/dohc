import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SharedFileReadOnlyError } from "@dohc/workspace-contracts/relay";
import {
  createShareViewFiles,
  signedInAccountFrom,
  type ShareViewAccount,
  type ResolvedShareViewFilesTarget,
  type ShareViewFilesDependencies,
  type ShareViewFilesStore,
} from "./shareViewFiles";
import { CredentialSessionCache } from "./credentialSessionCache";
import type { ShareViewFilesOwnerCapability } from "./shareViewFilesOwner";
import { withShareViewRefreshLifecycleLock } from "./sharedView";
import { withStaleSensitiveWorkspaceOperation } from "./workspaceAssets";
import { createTestScratch } from "./testTemp";
import { JOINED_BY_ANOTHER_ACCOUNT } from "../ipc/joinedAccountWords";
import { readLocalStateFrom } from "./workspaceLocalState";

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
  it("rechecks the recipient session after save preparation and before journaling", async () => {
    const rootPath = await workspaceRoot();
    const path = "notes/stock.txt";
    const text = "Original";
    await mkdir(join(rootPath, "notes"), { recursive: true });
    await writeFile(join(rootPath, path), text);
    let current = true;
    const store = mutableTextStore({
      initial: [{ path, text }],
      afterMetadataRead: () => {
        current = false;
      },
    });
    const view = {
      ...target(rootPath),
      grantedSelector: { paths: ["notes"], access: "edit" as const, versionId: null },
    };
    const files = createShareViewFiles({
      ...unusedReconcilePorts,
      resolveTarget: () => view,
      openStore: () => store,
    });
    const assertCurrent = () => {
      if (!current) throw new Error("The shared file session changed.");
    };
    await expect(
      withStaleSensitiveWorkspaceOperation(rootPath, (lease) =>
        files.change(
          lease,
          { kind: "standalone", workspaceId: "workspace-a" },
          {
            kind: "save",
            path,
            text: "After",
            expectedContentHash: createHash("sha256").update(text).digest("hex"),
          },
          assertCurrent,
        ),
      ),
    ).rejects.toThrow("session changed");
    expect(store.writeTextFile).not.toHaveBeenCalled();
    expect(await readFile(join(rootPath, path), "utf8")).toBe(text);
  });

  it("refuses to save over a shared file that isn't UTF-8", async () => {
    const rootPath = await workspaceRoot();
    const path = "notes/names.csv";
    const bytes = Buffer.from([0x6e, 0x0a, 0x4a, 0x6f, 0x73, 0xe9, 0x0a]);
    const contentHash = createHash("sha256").update(bytes).digest("hex");
    const store = mutableTextStore();
    vi.mocked(store.readTextFile).mockResolvedValue({
      path,
      contentKind: "binary",
      text: "",
      sha256: contentHash,
    } as never);
    vi.mocked(store.readBinaryFile).mockResolvedValue(bytes);
    const files = createShareViewFiles({
      ...unusedReconcilePorts,
      resolveTarget: () => ({
        ...target(rootPath),
        grantedSelector: { paths: ["notes"], access: "edit" as const, versionId: null },
      }),
      openStore: () => store,
    });
    const save = (expectedContentHash: string) =>
      withStaleSensitiveWorkspaceOperation(rootPath, (lease) =>
        files.change(
          lease,
          { kind: "standalone", workspaceId: "workspace-a" },
          { kind: "save", path, text: "n\nJos\uFFFD\nAna\n", expectedContentHash },
        ),
      );
    await expect(save(contentHash)).rejects.toThrow("UTF-8");
    await expect(save("0".repeat(64))).resolves.toMatchObject({
      value: { status: "conflict", currentContentHash: contentHash },
    });
    vi.mocked(store.readBinaryFile).mockResolvedValue(null);
    await expect(save(contentHash)).resolves.toMatchObject({ value: { status: "conflict" } });
    expect(store.writeTextFile).not.toHaveBeenCalled();
  });

  it("saves over a shared file stored as binary whose bytes are UTF-8", async () => {
    const rootPath = await workspaceRoot();
    const path = "notes/names.csv";
    const text = "n\nJos\u00e9\n";
    await mkdir(join(rootPath, "notes"), { recursive: true });
    await writeFile(join(rootPath, path), text);
    const contentHash = createHash("sha256").update(text).digest("hex");
    const store = mutableTextStore({ initial: [{ path, text }] });
    vi.mocked(store.readTextFile).mockResolvedValueOnce({
      path,
      contentKind: "binary",
      text: "",
      sha256: contentHash,
    } as never);
    vi.mocked(store.readBinaryFile).mockResolvedValue(Buffer.from(text));
    const files = createShareViewFiles({
      ...unusedReconcilePorts,
      resolveTarget: () => ({
        ...target(rootPath),
        grantedSelector: { paths: ["notes"], access: "edit" as const, versionId: null },
      }),
      openStore: () => store,
    });
    await expect(
      withStaleSensitiveWorkspaceOperation(rootPath, (lease) =>
        files.change(
          lease,
          { kind: "standalone", workspaceId: "workspace-a" },
          { kind: "save", path, text: `${text}Ana\n`, expectedContentHash: contentHash },
        ),
      ),
    ).resolves.toMatchObject({ value: { status: "written" } });
    expect(await readFile(join(rootPath, path), "utf8")).toBe(`${text}Ana\n`);
  });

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
    const records = join(rootPath, ".dohc", "local", "share-refresh");
    await mkdir(records, { mode: 0o700 });
    await writeFile(
      join(records, "share-collision-record.json"),
      JSON.stringify({ shareId: "share-a", paths: ["notes/a.md"] }),
      { mode: 0o600 },
    );
    const view = { kind: "standalone", workspaceId: "workspace-a" } as const;
    expect((await files.list(view, { projectedOnly: true })).files).toEqual([]);
    expect((await files.list(view)).files).toHaveLength(1);
  });

  it("lists the same paths without reading a file when no icons are asked for", async () => {
    const rootPath = await workspaceRoot();
    const store = readStore({
      text: "unused",
      paths: [
        { path: "canvas/a.md", text: "---\nicon: 📄\n---\nA\n" },
        { path: "canvas/b.md", text: "---\nicon: 🧭\n---\nB\n" },
        { path: "canvas/collided.md", text: "---\nicon: 🧨\n---\nC\n" },
        { path: ".env", text: "SECRET=not-shared\n" },
      ],
    });
    const records = join(rootPath, ".dohc", "local", "share-refresh");
    await mkdir(records, { mode: 0o700 });
    await writeFile(
      join(records, "share-collision-record.json"),
      JSON.stringify({ shareId: "share-a", paths: ["canvas/collided.md"] }),
      { mode: 0o600 },
    );
    const files = createShareViewFiles({
      ...unusedReconcilePorts,
      resolveTarget: () => target(rootPath),
      openStore: () => store,
    });
    const view = { kind: "standalone", workspaceId: "workspace-a" } as const;

    const paths = await files.list(view, { projectedOnly: true, includeIcons: false });
    expect(paths).toEqual({
      files: [
        { path: "canvas/a.md", kind: "file" },
        { path: "canvas/b.md", kind: "file" },
      ],
      folders: ["canvas"],
    });
    expect(store.readTextFile).not.toHaveBeenCalled();

    // The same listing with its icons reads each page it lists, once.
    const withIcons = await files.list(view, { projectedOnly: true });
    expect(withIcons).toEqual({
      files: [
        { path: "canvas/a.md", kind: "file", icon: "📄" },
        { path: "canvas/b.md", kind: "file", icon: "🧭" },
      ],
      folders: ["canvas"],
    });
    expect(store.readTextFile).toHaveBeenCalledTimes(2);
    // Icons a listing already read stay out of one that asks for none.
    expect(await files.list(view, { projectedOnly: true, includeIcons: false })).toEqual(paths);
    expect(store.readTextFile).toHaveBeenCalledTimes(2);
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

  // At startup the saved sign-in is not read yet. A change waits for that
  // read, which needs no network, and a read that finds nobody keeps the
  // change on this computer.
  it.each([
    ["the account that received it", "recipient-a", true],
    ["another account", "someone-else", false],
    ["nobody", null, true],
  ] as const)(
    "waits at startup for the saved sign-in, then answers for %s",
    async (_who, userId, writes) => {
      const rootPath = await workspaceRoot();
      const relayUrl = "https://relay.example";
      const cache = new CredentialSessionCache<ShareViewAccount>();
      const saved = Promise.withResolvers<ShareViewAccount | null>();
      const files = createShareViewFiles({
        ...unusedReconcilePorts,
        signedInAccount: signedInAccountFrom(cache, () => cache.warm(() => saved.promise)),
        resolveTarget: () => ({
          ...target(rootPath),
          relayUrl,
          grantedSelector: { paths: ["ideas"], versionId: null, access: "edit" },
        }),
        openStore: () => mutableTextStore({ initial: [] }),
      });
      let settled = false;
      const change = withStaleSensitiveWorkspaceOperation(rootPath, (lease) =>
        files.change(
          lease,
          { kind: "standalone", workspaceId: "workspace-a" },
          { kind: "create", path: "ideas/new.md", initialText: "Idea\n" },
        ),
      ).finally(() => (settled = true));
      change.catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(settled).toBe(false);
      saved.resolve(userId === null ? null : { userId, relayUrl });
      if (writes) await expect(change).resolves.toMatchObject({ status: "committed" });
      else await expect(change).rejects.toThrow(JOINED_BY_ANOTHER_ACCOUNT);
    },
  );

  it("writes nothing in a copy left from a membership, whoever is signed in", async () => {
    const rootPath = await workspaceRoot();
    const store = mutableTextStore({ initial: [] });
    const relayUrl = "https://relay.example";
    for (const account of [
      { userId: "recipient-a", relayUrl },
      { userId: "someone-else", relayUrl },
      null,
    ]) {
      const files = createShareViewFiles({
        ...unusedReconcilePorts,
        signedInAccount: { settle: async () => undefined, current: () => account },
        resolveTarget: () => ({
          ...target(rootPath),
          relayUrl,
          grantedSelector: { paths: [], versionId: null, access: "edit", wholeWorkspace: true },
        }),
        openStore: () => store,
      });
      await expect(
        withStaleSensitiveWorkspaceOperation(rootPath, (lease) =>
          files.change(
            lease,
            { kind: "standalone", workspaceId: "workspace-a" },
            { kind: "create", path: "ideas/new.md", initialText: "Idea\n" },
          ),
        ),
      ).rejects.toBeInstanceOf(SharedFileReadOnlyError);
    }
    expect(store.writeTextFile).not.toHaveBeenCalled();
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
