import { createHash } from "node:crypto";
import {
  chmod,
  link,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createShareViewDaemonHarness,
  type ShareViewDaemonHarness,
} from "../testing/shareViewLoopbackTransport";
import {
  readPendingMaterializationPaths,
  readSharedViewProjectionDebt,
  createShareViewLifecycle,
  withShareViewRefreshLifecycleLock,
} from "./sharedView";
import { SharePinInvalidError, shareViewIdentitySelector } from "./shareViewRecords";
import {
  createShareViewFiles,
  type ResolvedShareViewFilesTarget,
  type ShareViewFileChange,
  type ShareViewFileChangeValue,
} from "./shareViewFiles";
import type { ShareViewFilesOwnerCapability } from "./shareViewFilesOwner";
import { withStaleSensitiveWorkspaceOperation } from "./workspaceAssets";
import {
  SharedFileReadOnlyError,
  type PullShareViewResult,
  type ShareViewRefusal,
} from "@dohc/workspace-contracts/relay";
import { createTestScratch } from "./testTemp";
import type { ImportCopyOutcome } from "./workspaceFiles";
import type { CaptureVersionedTextStore } from "./workspaceEngineCaptureLiveStore";
import { readLocalStateFrom } from "./workspaceLocalState";
import { requireShareViewProposalScope } from "./shareProposals";

// This suite isolates shared-view primitives. Owner admission itself is kept
// real in shareViewFiles.test.ts and every file-operation/mount e2e suite.
vi.mock("./shareViewFilesOwner", () => {
  const resources = new WeakMap<object, Record<string, unknown>>();
  return {
    // Without an owner, the view each call names is its own workspace.
    assertActiveShareViewFilesOwner: (owner: object, expected: { rootPath?: string } = {}) =>
      resources.get(owner) ?? {
        kind: "standalone",
        workspaceId: "test-workspace",
        storeWorkspaceId: "test-workspace",
        schedulingRootPath: expected.rootPath ?? "unused",
        rootPath: "unused",
        shareId: "test-share",
        ...expected,
      },
    withActiveShareViewFilesOwnerOperation: (
      _owner: unknown,
      _expected: unknown,
      operation: () => Promise<unknown>,
    ) => operation(),
    withShareViewFilesOwner: async (
      input: { resource: Record<string, unknown> },
      run: (owner: ShareViewFilesOwnerCapability) => Promise<unknown>,
    ) => {
      const owner = {} as ShareViewFilesOwnerCapability;
      resources.set(owner, input.resource);
      try {
        return await run(owner);
      } finally {
        resources.delete(owner);
      }
    },
  };
});

const testLifecycle = createShareViewLifecycle({} as ShareViewFilesOwnerCapability);
const captureSharedViewLocalDivergence = (
  rootDir: string,
  workspaceId: string,
  store: CaptureVersionedTextStore,
  allowLocalJournaling: boolean,
  shareId: string,
  options?: {
    beforeCaptureWrite?: (path: string) => Promise<void>;
    paths?: readonly string[];
    workspaceLease?: Parameters<typeof testLifecycle.captureShared>[0]["workspaceLease"];
  },
) =>
  testLifecycle.captureShared({
    rootDir,
    workspaceId,
    store,
    journalsAt: () => allowLocalJournaling,
    shareId,
    ...options,
  });
const captureStandaloneShareViewDivergence = testLifecycle.captureStandalone;
const captureStandaloneShareViewRefresh = testLifecycle.captureStandaloneRefresh;
const reconcileStandaloneShareView = testLifecycle.reconcileStandalone;
const refreshSharedViewOnceWithPull = testLifecycle.refreshOnce;

async function readCollisionRecordPaths(rootDir: string, shareId: string): Promise<Set<string>> {
  return (await readSharedViewProjectionDebt(rootDir, shareId)).collisionPaths;
}

let readdirCalls: string[] = [];
let realpathOverride: ((path: string, resolved: string) => string | null) | null = null;
let failRenameToPathOnce: { path: string; error: Error } | null = null;
let failReaddirPathOnce: { path: string; error: Error } | null = null;
let beforeOpen: ((path: string) => Promise<void>) | null = null;
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readdir: (async (path: Parameters<typeof readdir>[0], options?: unknown) => {
      readdirCalls.push(String(path));
      const failure = failReaddirPathOnce;
      if (failure !== null && String(path) === failure.path) {
        failReaddirPathOnce = null;
        throw failure.error;
      }
      return actual.readdir(path as string, options as never);
    }) as typeof readdir,
    realpath: (async (path: Parameters<typeof actual.realpath>[0], options?: unknown) => {
      const resolved = await actual.realpath(path, options as never);
      return realpathOverride?.(String(path), String(resolved)) ?? resolved;
    }) as typeof actual.realpath,
    rename: (async (
      oldPath: Parameters<typeof actual.rename>[0],
      newPath: Parameters<typeof actual.rename>[1],
    ) => {
      const failure = failRenameToPathOnce;
      if (failure !== null && String(newPath) === failure.path) {
        failRenameToPathOnce = null;
        throw failure.error;
      }
      return actual.rename(oldPath, newPath);
    }) as typeof actual.rename,
    open: (async (...args: Parameters<typeof actual.open>) => {
      await beforeOpen?.(String(args[0]));
      return actual.open(...args);
    }) as typeof actual.open,
  };
});

// Another process changes a dropped folder after the screen and before the
// import reads it. A test can also forge what the screen recorded.

// These tests drive the pull with the selector a share record pins. It is a
// real selector — no paths and no version selects nothing at all, which the
// engine refuses.
const PINNED_SELECTOR = {
  paths: ["docs"],
  versionId: null,
  access: "view",
} as const;

const WORKSPACE = "shared-view-ws";
const SHARE_ID = "share-1";
const TOKEN = "test:recipient";

function reconcileStandaloneForTest(
  input: Omit<Parameters<typeof reconcileStandaloneShareView>[0], "captured"> & { ended: boolean },
) {
  return withShareViewRefreshLifecycleLock(input.rootDir, async () => {
    const { ended, ...refreshInput } = input;
    const capture = await captureStandaloneShareViewRefresh({
      rootDir: input.rootDir,
      workspaceId: input.workspaceId,
      store: input.store,
      pinnedSelector: input.pinnedSelector,
      shareId: input.shareId,
      ended,
      preservedPaths: input.preservedPaths,
    });
    if (!capture.ok) return capture;
    return reconcileStandaloneShareView({ ...refreshInput, captured: capture.captured });
  });
}

function stubStore(
  readTextFile: () => Promise<{ text: string }>,
): Parameters<typeof materializeSharedViewPaths>[3] {
  return {
    ensureMainVersion: async () => ({ id: "main" }),
    readTextFile,
    readBinaryFile: async () => {
      throw new Error("stubStore: binary reads are not part of these two tests");
    },
    close: async () => undefined,
  } as unknown as Parameters<typeof materializeSharedViewPaths>[3];
}

let harnesses: ShareViewDaemonHarness[] = [];

// Writers of `.dohc/local` ask the engine's open. Here a view counts as opened
// once its `.dohc/local` exists, as the loopback's open leaves it, unless a
// test closes it or opens it without keeping `.dohc/local` out of iCloud.
const OPENED = { localStateReady: true };
const NOT_EXCLUDED = { localStateReady: false };
const closedViews = new Set<string>();
const unexcludedViews = new Set<string>();

function recordsDir(rootDir: string): string {
  return join(rootDir, ".dohc", "local", "share-refresh");
}

async function openedRecordsDir(rootDir: string): Promise<string> {
  await mkdir(recordsDir(rootDir), { recursive: true, mode: 0o700 });
  return recordsDir(rootDir);
}

beforeEach(() => {
  closedViews.clear();
  unexcludedViews.clear();
  readLocalStateFrom({
    currentBinding: (view) =>
      closedViews.has(view.rootPath)
        ? null
        : unexcludedViews.has(view.rootPath)
          ? NOT_EXCLUDED
          : OPENED,
    // An open that could not keep the folder out of iCloud Drive prepared it.
    localStateOpenAt: async (rootPath) =>
      closedViews.has(rootPath) ? null : { current: () => !closedViews.has(rootPath) },
  });
  harnesses = [];
  realpathOverride = null;
  failRenameToPathOnce = null;
  failReaddirPathOnce = null;
});

afterEach(async () => {
  realpathOverride = null;
  failRenameToPathOnce = null;
  failReaddirPathOnce = null;
  beforeOpen = null;
  await Promise.all(harnesses.map((harness) => harness.closeAll()));
});

function daemonHarness(relay: FakeShareRelay): ShareViewDaemonHarness {
  const harness = createShareViewDaemonHarness(relay.connection());
  harnesses.push(harness);
  return harness;
}

// One refresh pass over the production daemon path: EngineRelayClient's
// share.view.pull for the pull, createCaptureLiveStores for the store. The
// store is opened and closed per pass exactly as the legacy fixture did, so a
// cursor that only survived inside one open session would fail the
// "unchanged" assertions below.
async function refreshSharedViewOnce(
  harness: ShareViewDaemonHarness,
  input: {
    rootDir: string;
    workspaceId: string;
    shareId: string;
    pinnedSelector?: unknown;
    recordRefusals?: (refusals: ShareViewRefusal[]) => Promise<void>;
  },
) {
  const target = { workspaceId: input.workspaceId, rootPath: input.rootDir };
  const pull = harness.pullFor(target);
  const store = harness.openStore(target);
  try {
    return await refreshSharedViewOnceWithPull({
      rootDir: input.rootDir,
      workspaceId: input.workspaceId,
      relay: harness.relay,
      shareId: input.shareId,
      pull,
      pinnedSelector: input.pinnedSelector ?? PINNED_SELECTOR,
      recordRefusals: input.recordRefusals ?? (async () => undefined),
      store,
    });
  } finally {
    await store.close();
  }
}

function sha256(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

async function materializeSharedViewPaths(
  rootDir: string,
  workspaceId: string,
  changedPaths: PullShareViewResult["changedPaths"],
  store: CaptureVersionedTextStore,
): Promise<void> {
  await refreshSharedViewOnceWithPull({
    rootDir,
    workspaceId,
    relay: new FakeShareRelay().connection(),
    shareId: SHARE_ID,
    pinnedSelector: { paths: [], versionId: "main", access: "view" },
    recordRefusals: async () => undefined,
    store,
    pull: async () => ({
      fetched: changedPaths.length,
      applied: changedPaths.length,
      skipped: 0,
      nextCursor: changedPaths.length,
      refusalCount: 0,
      refusals: [],
      changedPaths,
      commitCursor: async () => undefined,
    }),
  });
}

interface OwnedChangeScope {
  workspaceId: string;
  rootPath: string;
  shareViewStore: () => CaptureVersionedTextStore;
  // Files the share grants one by one. Absent grants the whole version.
  grantedPaths?: string[];
  grantedSelector?: unknown;
  ended?: boolean;
}

async function applyOwnedShareViewChange(
  scope: OwnedChangeScope,
  change: ShareViewFileChange,
): Promise<ShareViewFileChangeValue> {
  const requested = {
    kind: "standalone" as const,
    workspaceId: scope.workspaceId,
  };
  const resolved: ResolvedShareViewFilesTarget = {
    ...requested,
    storeWorkspaceId: scope.workspaceId,
    schedulingRootPath: scope.rootPath,
    rootPath: scope.rootPath,
    shareId: SHARE_ID,
    recipientUserId: "recipient-a",
    granterEmail: "granter@example.com",
    grantedSelector:
      scope.grantedSelector === undefined
        ? { paths: scope.grantedPaths ?? [], versionId: "main", access: "edit" }
        : scope.grantedSelector,
    ended: scope.ended ?? false,
  };
  const files = createShareViewFiles({
    signedInAccount: { settle: async () => undefined, current: () => null },
    resolveTarget: () => resolved,
    openStore: () => scope.shareViewStore(),
    resolveRelay: async () => null,
    pull: async () => {
      throw new Error("Unexpected pull");
    },
    recordRefusals: async () => undefined,
    updateUnsavedPaths: async () => undefined,
    markEnded: async () => undefined,
    retireTarget: async () => undefined,
    assertProjectionRoot: async () => undefined,
    createMount: async () => undefined,
    removeMount: async () => ({ folderLeft: false }),
  });
  const outcome = await withStaleSensitiveWorkspaceOperation(scope.rootPath, (lease) =>
    files.change(lease, requested, change),
  );
  if (outcome.status !== "committed") throw new Error(outcome.message);
  return outcome.value;
}

function applyShareViewPathDelete(
  input: OwnedChangeScope & { relativePath: string },
): Promise<{ trashed: boolean }> {
  return applyOwnedShareViewChange(input, {
    kind: "delete",
    path: input.relativePath,
  }) as Promise<{ trashed: boolean }>;
}

function applyShareViewFileImport(
  input: OwnedChangeScope & {
    absolutePaths: string[];
    screenAgainstRoots: string[] | null;
    targetDir: string | undefined;
  },
): Promise<ImportCopyOutcome> {
  return applyOwnedShareViewChange(input, {
    kind: "import",
    absolutePaths: input.absolutePaths,
    screenAgainstRoots: input.screenAgainstRoots,
    targetDir: input.targetDir,
  }) as Promise<ImportCopyOutcome>;
}

async function momentIds(store: {
  listMoments: (input: { workspaceId: string; limit: number }) => Promise<{
    moments: Array<{ id: string }>;
  }>;
}): Promise<string[]> {
  return (await store.listMoments({ workspaceId: WORKSPACE, limit: 200 })).moments.map(
    (moment) => moment.id,
  );
}

class FakeShareRelay {
  ops: Array<Record<string, unknown>> = [];
  blobs = new Map<string, Buffer>();
  ended = false;
  pageSize: number | null = null;
  logRequests = 0;
  private nextSeq = 1;

  addWrite(path: string, content: string): void {
    const relaySeq = this.nextSeq++;
    this.blobs.set(sha256(content), Buffer.from(content, "utf8"));
    this.ops.push({
      relaySeq,
      originId: "origin-granter",
      originSeq: relaySeq,
      opKind: "moment.append",
      payload: {
        momentId: `moment-${relaySeq}`,
        versionId: "main",
        objectId: `object-${path}`,
        path,
        recordedAtMs: 1000 + relaySeq,
        operation: "write",
        payloadBeforeBlobSha256: null,
        payloadBeforePath: null,
        payloadAfterBlobSha256: sha256(content),
        payloadAfterPath: path,
        metadata: { origin: "local-file" },
        beforePresent: "null",
      },
      recordedAtMs: 1000 + relaySeq,
    });
  }

  addRename(from: string, to: string, content: string): void {
    const relaySeq = this.nextSeq++;
    this.blobs.set(sha256(content), Buffer.from(content, "utf8"));
    this.ops.push({
      relaySeq,
      originId: "origin-granter",
      originSeq: relaySeq,
      opKind: "moment.append",
      payload: {
        momentId: `moment-${relaySeq}`,
        versionId: "main",
        objectId: "object-renamed",
        path: to,
        recordedAtMs: 1000 + relaySeq,
        operation: "rename",
        payloadBeforeBlobSha256: sha256(content),
        payloadBeforePath: from,
        payloadAfterBlobSha256: sha256(content),
        payloadAfterPath: to,
        metadata: { origin: "local-file" },
        beforePresent: "present",
      },
      recordedAtMs: 1000 + relaySeq,
    });
  }

  addDelete(path: string): void {
    const relaySeq = this.nextSeq++;
    this.ops.push({
      relaySeq,
      originId: "origin-granter",
      originSeq: relaySeq,
      opKind: "moment.append",
      payload: {
        momentId: `moment-${relaySeq}`,
        versionId: "main",
        objectId: `object-${path}`,
        path,
        recordedAtMs: 1000 + relaySeq,
        operation: "delete",
        payloadBeforeBlobSha256: null,
        payloadBeforePath: null,
        payloadAfterBlobSha256: sha256(""),
        payloadAfterPath: path,
        metadata: { origin: "local-file" },
        beforePresent: "present",
      },
      recordedAtMs: 1000 + relaySeq,
    });
  }

  fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    const parsed = new URL(href);
    const auth = new Headers(init?.headers).get("authorization");
    if (auth !== `Bearer ${TOKEN}`) {
      return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
    }
    const notFound = () =>
      Response.json({ ok: false, error: "not found", code: "not_found" }, { status: 404 });
    if (this.ended) return notFound();
    const parts = parsed.pathname.split("/").filter(Boolean);
    if (parts[0] !== "sync" || parts[1] !== "shares" || parts[2] !== SHARE_ID) return notFound();
    if (parts.length === 3) {
      return notFound();
    }
    if (parts.length === 4 && parts[3] === "log") {
      this.logRequests += 1;
      const since = Number(parsed.searchParams.get("since") ?? 0);
      const remaining = this.ops.filter((op) => Number(op.relaySeq) > since);
      const rows = this.pageSize === null ? remaining : remaining.slice(0, this.pageSize);
      const last = rows[rows.length - 1];
      return Response.json({
        ok: true,
        ops: rows,
        nextCursor: Number(last?.relaySeq ?? since),
        hasMore: rows.length < remaining.length,
      });
    }
    if (parts.length === 5 && parts[3] === "blobs") {
      const blob = this.blobs.get(parts[4]!);
      if (!blob) return notFound();
      return new Response(new Uint8Array(blob), { status: 200 });
    }
    return notFound();
  };

  connection() {
    return { baseUrl: "http://relay.test", token: TOKEN, fetch: this.fetch };
  }
}

describe("shared view refresh", () => {
  it.each(
    ["view", "comment", "edit", "damaged"].flatMap((access) =>
      [false, true].map((ended) => ({ access, ended })),
    ),
  )(
    "agrees on local writes, journaling, and proposals for $access ended=$ended",
    async ({ access, ended }) => {
      const rootDir = await createTestScratch("dohc-shared-view-write-gates-");
      const relay = new FakeShareRelay();
      const harness = daemonHarness(relay);
      const path = "docs/a.md";
      relay.addWrite(path, "granter body");
      await refreshSharedViewOnce(harness, { rootDir, workspaceId: WORKSPACE, shareId: SHARE_ID });
      await writeFile(join(rootDir, path), "recipient edit", "utf8");
      const pinnedSelector = { ...PINNED_SELECTOR, access: access === "damaged" ? null : access };
      const marker = {
        shareId: SHARE_ID,
        recipientUserId: "recipient",
        grantedSelector: pinnedSelector,
        ended,
      };
      const writable = access === "edit" && !ended;
      if (writable) expect(requireShareViewProposalScope(marker).grant).toEqual(pinnedSelector);
      else expect(() => requireShareViewProposalScope(marker)).toThrow(SharedFileReadOnlyError);

      const store = harness.openStore({ workspaceId: WORKSPACE, rootPath: rootDir });
      try {
        const before = await momentIds(store);
        const capture = captureStandaloneShareViewDivergence({
          rootDir,
          workspaceId: WORKSPACE,
          store,
          pinnedSelector,
          shareId: SHARE_ID,
          ended,
        });
        if (access === "damaged")
          await expect(capture).rejects.toBeInstanceOf(SharePinInvalidError);
        else await expect(capture).resolves.toMatchObject({ capturedPaths: writable ? 1 : 0 });
        const after = await momentIds(store);
        if (writable) expect(after).toHaveLength(before.length + 1);
        else expect(after).toEqual(before);
        const main = await store.ensureMainVersion({ workspaceId: WORKSPACE });
        const head = await store.readTextFile({ workspaceId: WORKSPACE, versionId: main.id, path });
        expect(head?.text).toBe(writable ? "recipient edit" : "granter body");

        const admission = applyOwnedShareViewChange(
          {
            workspaceId: WORKSPACE,
            rootPath: rootDir,
            shareViewStore: () => store,
            grantedSelector: pinnedSelector,
            ended,
          },
          { kind: "save", path, text: "saved in app", expectedContentHash: sha256(head!.text) },
        );
        if (writable) await expect(admission).resolves.toMatchObject({ status: "written" });
        else
          await expect(admission).rejects.toBeInstanceOf(
            access === "damaged" ? SharePinInvalidError : SharedFileReadOnlyError,
          );
        const committed = await momentIds(store);
        if (writable) expect(committed).toHaveLength(after.length + 1);
        else expect(committed).toEqual(after);
        const saved = await store.readTextFile({
          workspaceId: WORKSPACE,
          versionId: main.id,
          path,
        });
        expect(saved?.text).toBe(writable ? "saved in app" : "granter body");
      } finally {
        await store.close();
      }
    },
  );

  describe("materialization through an in-view alias", () => {
    const store = {
      ensureMainVersion: async () => ({ id: "main" }),
      listTextFileMetadata: async () => [],
      readTextFile: async () => ({ text: "relay bytes" }),
      readBinaryFile: async () => {
        throw new Error("not part of this test");
      },
      close: async () => undefined,
    } as unknown as Parameters<typeof refreshSharedViewOnceWithPull>[0]["store"];

    const write = (rootDir: string, path: string) =>
      refreshSharedViewOnceWithPull({
        rootDir,
        workspaceId: WORKSPACE,
        relay: new FakeShareRelay().connection(),
        shareId: SHARE_ID,
        pinnedSelector: { paths: [], versionId: "main", access: "view" },
        recordRefusals: async () => undefined,
        store,
        pull: async () => ({
          fetched: 1,
          applied: 1,
          skipped: 0,
          nextCursor: 1,
          refusalCount: 0,
          refusals: [],
          changedPaths: [{ path, operation: "write", contentKind: "text" }],
          commitCursor: async () => undefined,
        }),
      });

    it("refuses relay bytes that land in the view's own metadata", async () => {
      const rootDir = await createTestScratch("dohc-shared-view-desktop-");
      await mkdir(join(rootDir, ".dohc"), { recursive: true });
      await symlink(join(rootDir, ".dohc"), join(rootDir, "meta"), "dir");
      await expect(write(rootDir, "meta/owned.md")).rejects.toThrow(
        /Shared view path leads to a reserved area/,
      );
      await expect(lstat(join(rootDir, ".dohc", "owned.md"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    });
  });

  async function dropIntoDocs(
    build: (sourceRoot: string) => Promise<string[]>,
    options: { held?: string; grantedPaths?: string[] } = {},
  ) {
    const rootDir = await createTestScratch("dohc-shared-view-desktop-");
    const sourceRoot = await createTestScratch("dohc-shared-view-desktop-");
    const absolutePaths = await build(sourceRoot);
    const relay = new FakeShareRelay();
    const harness = daemonHarness(relay);
    relay.addWrite(options.held ?? "docs/seed.md", "seed");
    await refreshSharedViewOnce(harness, { rootDir, workspaceId: WORKSPACE, shareId: SHARE_ID });
    const store = harness.openStore({ workspaceId: WORKSPACE, rootPath: rootDir });
    const importing = applyShareViewFileImport({
      workspaceId: WORKSPACE,
      rootPath: rootDir,
      shareViewStore: () => store,
      absolutePaths,
      screenAgainstRoots: [rootDir],
      targetDir: "docs",
      ...(options.grantedPaths ? { grantedPaths: options.grantedPaths } : {}),
    });
    const stored = async () => {
      const main = await store.ensureMainVersion({ workspaceId: WORKSPACE });
      return store.listTextFileMetadata({ workspaceId: WORKSPACE, versionId: main.id });
    };
    const storePaths = async () => (await stored()).map((file) => file.path).sort();
    return { importing, stored, storePaths, close: () => store.close() };
  }

  it("refuses a folder delete when its projection cannot be read", async () => {
    const rootDir = await createTestScratch("dohc-shared-view-desktop-");
    const relay = new FakeShareRelay();
    const harness = daemonHarness(relay);
    const path = "docs/plans/one.md";
    relay.addWrite(path, "one\n");
    await refreshSharedViewOnce(harness, {
      rootDir,
      workspaceId: WORKSPACE,
      shareId: SHARE_ID,
    });
    const store = harness.openStore({
      workspaceId: WORKSPACE,
      rootPath: rootDir,
    });
    failReaddirPathOnce = {
      path: join(rootDir, "docs", "plans"),
      error: Object.assign(new Error("projection directory is unreadable"), {
        code: "EACCES",
      }),
    };

    try {
      await expect(
        applyShareViewPathDelete({
          workspaceId: WORKSPACE,
          rootPath: rootDir,
          relativePath: "docs/plans",
          shareViewStore: () => store,
        }),
        "an unreadable directory looks empty and is deleted recursively",
      ).rejects.toThrow("projection directory is unreadable");
      await expect(readFile(join(rootDir, path), "utf8")).resolves.toBe("one\n");
      const main = await store.ensureMainVersion({ workspaceId: WORKSPACE });
      await expect(
        store.listTextFileMetadata({
          workspaceId: WORKSPACE,
          versionId: main.id,
        }),
      ).resolves.toEqual([expect.objectContaining({ path })]);
    } finally {
      await store.close();
    }
  });

  it("captures an out-of-app modification through the standalone refresh", async () => {
    const rootDir = await createTestScratch("dohc-shared-view-desktop-");
    const relay = new FakeShareRelay();
    const harness = daemonHarness(relay);
    const path = "docs/a.md";
    const target = { workspaceId: WORKSPACE, rootPath: rootDir };
    relay.addWrite(path, "granter body");
    await refreshSharedViewOnce(harness, {
      rootDir,
      workspaceId: WORKSPACE,
      shareId: SHARE_ID,
    });
    await writeFile(join(rootDir, path), "outside editor", "utf8");

    const store = harness.openStore(target);
    try {
      const before = await store.listMoments({
        workspaceId: WORKSPACE,
        limit: 100,
      });
      const beforeIds = new Set(before.moments.map((moment) => moment.id));

      const refreshed = await reconcileStandaloneForTest({
        rootDir,
        workspaceId: WORKSPACE,
        relay: harness.relay,
        shareId: SHARE_ID,
        store,
        pull: harness.pullFor(target),
        pinnedSelector: { ...PINNED_SELECTOR, access: "edit" },
        recordRefusals: async () => undefined,
        ended: false,
      });
      if (!refreshed.ok) throw new Error(refreshed.errorMessage);
      expect(refreshed.status).toBe("updated");
      expect(refreshed.changedPaths).toBe(1);
      expect(refreshed.excludedPaths).toEqual([]);
      expect(refreshed.unjournalablePaths).toEqual([]);

      const after = await store.listMoments({
        workspaceId: WORKSPACE,
        limit: 100,
      });
      const captured = after.moments.find((moment) => !beforeIds.has(moment.id));
      expect(captured?.path).toBe(path);
      expect(captured?.metadata.origin).toBe("local-file");
      const moment = captured
        ? await store.getMoment({
            workspaceId: WORKSPACE,
            momentId: captured.id,
          })
        : null;
      expect(moment?.payload.after.text).toBe("outside editor");
      expect(await readFile(join(rootDir, path), "utf8")).toBe("outside editor");

      const momentIds = after.moments.map((entry) => entry.id);
      const quiet = await reconcileStandaloneForTest({
        rootDir,
        workspaceId: WORKSPACE,
        relay: harness.relay,
        shareId: SHARE_ID,
        store,
        pull: harness.pullFor(target),
        pinnedSelector: { ...PINNED_SELECTOR, access: "edit" },
        recordRefusals: async () => undefined,
        ended: false,
      });
      if (!quiet.ok) throw new Error(quiet.errorMessage);
      expect(quiet.status).toBe("unchanged");
      expect(await readFile(join(rootDir, path), "utf8")).toBe("outside editor");
      const settled = await store.listMoments({
        workspaceId: WORKSPACE,
        limit: 100,
      });
      expect(settled.moments.map((entry) => entry.id)).toEqual(momentIds);
    } finally {
      await store.close();
    }
  });

  it("does not journal an out-of-app edit after the share ended", async () => {
    const rootDir = await createTestScratch("dohc-shared-view-desktop-");
    const relay = new FakeShareRelay();
    const harness = daemonHarness(relay);
    const path = "docs/ended.md";
    relay.addWrite(path, "granter body");
    await refreshSharedViewOnce(harness, {
      rootDir,
      workspaceId: WORKSPACE,
      shareId: SHARE_ID,
    });
    await writeFile(join(rootDir, path), "recipient tampered", "utf8");

    const store = harness.openStore({
      workspaceId: WORKSPACE,
      rootPath: rootDir,
    });
    try {
      const before = await momentIds(store);
      await expect(
        captureStandaloneShareViewDivergence({
          rootDir,
          workspaceId: WORKSPACE,
          store,
          pinnedSelector: { ...PINNED_SELECTOR, access: "edit" },
          shareId: SHARE_ID,
          ended: true,
        }),
      ).resolves.toEqual({
        capturedPaths: 0,
        repairedPaths: 1,
        unjournalablePaths: [],
      });
      expect(await momentIds(store)).toEqual(before);
      expect(await readFile(join(rootDir, path), "utf8")).toBe("granter body");
    } finally {
      await store.close();
    }
  });

  it("journals an out-of-app edit in a joined workspace only where its listed level is Edit", async () => {
    const rootDir = await createTestScratch("dohc-shared-view-desktop-");
    const relay = new FakeShareRelay();
    const harness = daemonHarness(relay);
    relay.addWrite("docs/open.md", "granter body");
    relay.addWrite("docs/held/kept.md", "granter body");
    await refreshSharedViewOnce(harness, { rootDir, workspaceId: WORKSPACE, shareId: SHARE_ID });
    await writeFile(join(rootDir, "docs/open.md"), "member edit", "utf8");
    await writeFile(join(rootDir, "docs/held/kept.md"), "member edit", "utf8");

    const store = harness.openStore({ workspaceId: WORKSPACE, rootPath: rootDir });
    try {
      await expect(
        captureStandaloneShareViewDivergence({
          rootDir,
          workspaceId: WORKSPACE,
          store,
          pinnedSelector: { paths: [], versionId: null, access: "edit", wholeWorkspace: true },
          reach: {
            signature: "r",
            visibilitySignature: "v",
            rootLevel: "edit",
            folders: [{ path: "docs/held", level: "view" }],
            groupDefault: "edit",
            groups: [],
          },
          shareId: SHARE_ID,
          ended: false,
        }),
      ).resolves.toEqual({ capturedPaths: 1, repairedPaths: 1, unjournalablePaths: [] });
      expect(await readFile(join(rootDir, "docs/open.md"), "utf8")).toBe("member edit");
      expect(await readFile(join(rootDir, "docs/held/kept.md"), "utf8")).toBe("granter body");
    } finally {
      await store.close();
    }
  });

  it("keeps a person's file apart beside a letter-case spelling after access narrows", async (context) => {
    const rootDir = await createTestScratch("dohc-shared-view-desktop-");
    await writeFile(join(rootDir, "probe.md"), "");
    const ignoresCase = await stat(join(rootDir, "PROBE.md")).then(
      () => true,
      () => false,
    );
    await rm(join(rootDir, "probe.md"));
    if (ignoresCase) context.skip("this disk ignores case");
    const relay = new FakeShareRelay();
    const harness = daemonHarness(relay);
    const target = { workspaceId: WORKSPACE, rootPath: rootDir };
    const store = harness.openStore(target);
    const reconcile = async () => {
      const refreshed = await reconcileStandaloneForTest({
        rootDir,
        workspaceId: WORKSPACE,
        relay: harness.relay,
        shareId: SHARE_ID,
        store,
        pull: harness.pullFor(target),
        pinnedSelector: { ...PINNED_SELECTOR, access: "edit" },
        recordRefusals: async () => undefined,
        ended: false,
      });
      if (!refreshed.ok) throw new Error(refreshed.errorMessage);
      return refreshed;
    };
    try {
      relay.addWrite("notes.md", "shared\n");
      await reconcile();
      await writeFile(join(rootDir, "Notes.md"), "mine\n");
      relay.addWrite("Notes.md", "theirs\n");
      const pulled = await reconcile();
      expect(pulled.unjournalablePaths).toEqual([{ path: "Notes.md", reason: "local-collision" }]);
      await expect(readCollisionRecordPaths(rootDir, SHARE_ID)).resolves.toEqual(
        new Set(["Notes.md"]),
      );
      const before = await momentIds(store);
      const captured = await captureStandaloneShareViewDivergence({
        rootDir,
        workspaceId: WORKSPACE,
        store,
        pinnedSelector: { ...PINNED_SELECTOR, access: "view" },
        shareId: SHARE_ID,
        ended: false,
        preservedPaths: ["Notes.md"],
      });

      expect(captured.unjournalablePaths).toEqual([
        { path: "Notes.md", reason: "local-collision" },
      ]);
      expect(captured.remainingPreservedPaths).toEqual(["Notes.md"]);
      await expect(readCollisionRecordPaths(rootDir, SHARE_ID)).resolves.toEqual(
        new Set(["Notes.md"]),
      );
      const main = await store.ensureMainVersion({ workspaceId: WORKSPACE });
      expect(
        (await store.readTextFile({ workspaceId: WORKSPACE, versionId: main.id, path: "Notes.md" }))
          ?.text,
      ).toBe("theirs\n");
      expect(
        (await store.readTextFile({ workspaceId: WORKSPACE, versionId: main.id, path: "notes.md" }))
          ?.text,
      ).toBe("shared\n");
      expect(await readFile(join(rootDir, "Notes.md"), "utf8")).toBe("mine\n");
      expect(await momentIds(store)).toEqual(before);
    } finally {
      await store.close();
    }
  });

  it("quarantines a corrupt pending record and verifies every tracked path", async () => {
    const rootDir = await createTestScratch("dohc-shared-view-desktop-");
    const relay = new FakeShareRelay();
    const harness = daemonHarness(relay);
    const path = "docs/corrupt-sidecar.md";
    const target = { workspaceId: WORKSPACE, rootPath: rootDir };
    relay.addWrite(path, "moment one");
    await refreshSharedViewOnce(harness, {
      rootDir,
      workspaceId: WORKSPACE,
      shareId: SHARE_ID,
    });

    const store = harness.openStore(target);
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const main = await store.ensureMainVersion({ workspaceId: WORKSPACE });
      await store.writeTextFile({
        workspaceId: WORKSPACE,
        versionId: main.id,
        path,
        text: "moment two",
        metadata: { origin: "sync" },
      });
      const before = await momentIds(store);
      const pendingPath = join(await openedRecordsDir(rootDir), "pending-materialization.json");
      await writeFile(pendingPath, "not json", "utf8");

      await expect(
        reconcileStandaloneForTest({
          rootDir,
          workspaceId: WORKSPACE,
          relay: harness.relay,
          shareId: SHARE_ID,
          store,
          pull: harness.pullFor(target),
          pinnedSelector: { ...PINNED_SELECTOR, access: "edit" },
          recordRefusals: async () => undefined,
          ended: false,
        }),
      ).resolves.toMatchObject({ status: "updated", changedPaths: 1 });

      expect(await readFile(join(rootDir, path), "utf8")).toBe("moment two");
      expect(await momentIds(store)).toEqual(before);
      expect(
        (await readdir(recordsDir(rootDir))).some((name) =>
          /^pending-materialization\.json\.invalid-\d+$/.test(name),
        ),
      ).toBe(true);
      await expect(lstat(pendingPath)).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(errorLog).toHaveBeenCalledWith(expect.stringContaining(pendingPath));
    } finally {
      errorLog.mockRestore();
      await store.close();
    }
  });

  it("refuses a drop holding a file the grant refuses before any file lands", async () => {
    const drop = await dropIntoDocs(async (sourceRoot) => {
      await writeFile(join(sourceRoot, "first.md"), "first\n", "utf8");
      await mkdir(join(sourceRoot, "Trip"));
      await writeFile(join(sourceRoot, "Trip", "plan.md"), "plan\n", "utf8");
      await writeFile(join(sourceRoot, "Trip", ".env"), "TOKEN=1\n", "utf8");
      return [join(sourceRoot, "first.md"), join(sourceRoot, "Trip")];
    });
    try {
      await expect(drop.importing).rejects.toThrow("docs/Trip/.env");
      expect(await drop.storePaths()).toEqual(["docs/seed.md"]);
    } finally {
      await drop.close();
    }
  });

  it("recovers a crashed folder delete's children, but leaves the emptied folder until something prunes it", async () => {
    const rootDir = await createTestScratch("dohc-shared-view-desktop-");
    const relay = new FakeShareRelay();
    const harness = daemonHarness(relay);
    const paths = ["docs/plans/one.md", "docs/plans/two.md"];
    relay.addWrite(paths[0], "one");
    relay.addWrite(paths[1], "two");
    await refreshSharedViewOnce(harness, {
      rootDir,
      workspaceId: WORKSPACE,
      shareId: SHARE_ID,
    });

    const store = harness.openStore({
      workspaceId: WORKSPACE,
      rootPath: rootDir,
    });
    try {
      let deletesDone = 0;
      const failingStore: typeof store = {
        ...store,
        async deleteTextFile(input) {
          const result = await store.deleteTextFile(input);
          deletesDone += 1;
          return result;
        },
        async ensureMainVersion(input) {
          // Both children are gone from the store by the time materialization
          // asks for the main version, which is the first thing it does — so
          // this fails materialization before its rm ever runs, and only
          // after the store mutation applyShareViewPathDelete makes is already
          // done.
          if (deletesDone >= paths.length) {
            throw Object.assign(new Error("EBUSY: projection delete failed"), {
              code: "EBUSY",
            });
          }
          return await store.ensureMainVersion(input);
        },
      };

      await expect(
        applyShareViewPathDelete({
          workspaceId: WORKSPACE,
          rootPath: rootDir,
          shareViewStore: () => failingStore,
          relativePath: "docs/plans",
        }),
      ).rejects.toThrow("EBUSY: projection delete failed");

      // What applyShareViewPathDelete actually left behind: both children gone
      // from the store, both children (not the folder path) marked pending,
      // disk untouched because materialization died before its rm.
      await expect(readPendingMaterializationPaths(rootDir)).resolves.toEqual(new Set(paths));
      await expect(readFile(join(rootDir, paths[0]), "utf8")).resolves.toBe("one");
      await expect(readFile(join(rootDir, paths[1]), "utf8")).resolves.toBe("two");

      const outcome = await captureSharedViewLocalDivergence(
        rootDir,
        WORKSPACE,
        store,
        true,
        SHARE_ID,
      );
      expect(outcome.repairedPaths).toBe(2);
      expect(outcome.unjournalablePaths).toEqual([]);
      for (const path of paths) {
        await expect(stat(join(rootDir, path))).rejects.toMatchObject({
          code: "ENOENT",
        });
      }
      await expect(readPendingMaterializationPaths(rootDir)).resolves.toEqual(new Set());

      // The documented residue: recovery completed each child but never
      // touched their now-empty parent, unlike an uninterrupted delete's
      // single recursive rm on the folder path.
      expect(await readdir(join(rootDir, "docs", "plans"))).toEqual([]);
    } finally {
      await store.close();
    }
  });

  it("replaces a pull marker symlink without writing through it", async () => {
    const rootDir = await createTestScratch("dohc-shared-view-desktop-");
    const outsideDir = await createTestScratch("dohc-shared-view-desktop-");
    const externalPath = join(outsideDir, "external.txt");
    const markerPath = join(await openedRecordsDir(rootDir), "pull-in-flight.marker");
    const original = Buffer.from("outside authority stays unchanged", "utf8");
    await writeFile(externalPath, original);
    await symlink(externalPath, markerPath, "file");

    let externalAfterWrite: Buffer | null = null;
    let markerWasSymlinkAfterWrite: boolean | null = null;
    const emptyPull: PullShareViewResult = {
      fetched: 0,
      applied: 0,
      skipped: 0,
      nextCursor: 0,
      refusalCount: 0,
      refusals: [],
      changedPaths: [],
      commitCursor: async () => undefined,
    };

    await refreshSharedViewOnceWithPull({
      rootDir,
      workspaceId: WORKSPACE,
      relay: new FakeShareRelay().connection(),
      shareId: SHARE_ID,
      pinnedSelector: PINNED_SELECTOR,
      recordRefusals: async () => undefined,
      store: stubStore(async () => ({ text: "unused" })),
      trackPendingMaterialization: true,
      pull: async () => {
        externalAfterWrite = await readFile(externalPath);
        markerWasSymlinkAfterWrite = (await lstat(markerPath)).isSymbolicLink();
        return emptyPull;
      },
    });

    expect(externalAfterWrite).toEqual(original);
    expect(markerWasSymlinkAfterWrite).toBe(false);
    await expect(readFile(externalPath)).resolves.toEqual(original);
    await expect(lstat(markerPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("pulls, materializes to disk, and reports honest statuses across refreshes", async () => {
    const rootDir = await createTestScratch("dohc-shared-view-desktop-");
    const relay = new FakeShareRelay();
    const harness = daemonHarness(relay);
    relay.addWrite("docs/a.md", "first body");
    relay.addWrite("docs/nested/deep.md", "deep body");

    const first = await refreshSharedViewOnce(harness, {
      rootDir,
      workspaceId: WORKSPACE,
      shareId: SHARE_ID,
    });
    expect(first).toEqual({
      status: "updated",
      changedPaths: 2,
      excludedPaths: [],
      unjournalablePaths: [],
      refusedOps: 0,
      refusedDetail: null,
    });
    expect(await readFile(join(rootDir, "docs/a.md"), "utf8")).toBe("first body");
    expect(await readFile(join(rootDir, "docs/nested/deep.md"), "utf8")).toBe("deep body");
    // The cursor moved because refreshSharedViewOnce committed it through
    // sync.commitCursor — the only thing that advances it. Without this the
    // "unchanged" assertion below would pass on a pull that simply forgot to
    // ask for the ops again.
    expect(harness.transport.committedCursor(WORKSPACE)).toBe(2);

    const idle = await refreshSharedViewOnce(harness, {
      rootDir,
      workspaceId: WORKSPACE,
      shareId: SHARE_ID,
    });
    expect(idle).toEqual({
      status: "unchanged",
      changedPaths: 0,
      excludedPaths: [],
      unjournalablePaths: [],
      refusedOps: 0,
      refusedDetail: null,
    });

    relay.addWrite("docs/a.md", "updated body");
    relay.addDelete("docs/nested/deep.md");
    const second = await refreshSharedViewOnce(harness, {
      rootDir,
      workspaceId: WORKSPACE,
      shareId: SHARE_ID,
    });
    expect(second).toEqual({
      status: "updated",
      changedPaths: 2,
      excludedPaths: [],
      unjournalablePaths: [],
      refusedOps: 0,
      refusedDetail: null,
    });
    expect(await readFile(join(rootDir, "docs/a.md"), "utf8")).toBe("updated body");
    await expect(stat(join(rootDir, "docs/nested/deep.md"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(harness.transport.committedCursor(WORKSPACE)).toBe(4);

    relay.ended = true;
    const ended = await refreshSharedViewOnce(harness, {
      rootDir,
      workspaceId: WORKSPACE,
      shareId: SHARE_ID,
    });
    expect(ended).toEqual({
      status: "ended",
      changedPaths: 0,
      excludedPaths: [],
      unjournalablePaths: [],
      refusedOps: 0,
      refusedDetail: null,
    });
    expect(await readFile(join(rootDir, "docs/a.md"), "utf8")).toBe("updated body");

    expect(harness.transport.requests.map((request) => request.method)).toContain(
      "share.view.pull",
    );
  });

  it("refuses to materialize a path that escapes the workspace root", async () => {
    const rootDir = await createTestScratch("dohc-shared-view-desktop-");
    await expect(
      materializeSharedViewPaths(
        rootDir,
        WORKSPACE,
        [{ path: "../escape.md", operation: "write", contentKind: "text" }],
        // The refusal happens before any content read, so a store whose
        // readTextFile throws still yields the escape error. It is not before
        // every store call — `ensureMainVersion` does run first; making that
        // throw changes the error, which is how this was checked rather than
        // assumed.
        stubStore(async () => {
          throw new Error("stubStore: must not be read for an escaping path");
        }),
      ),
    ).rejects.toThrow(/escapes the workspace/);
  });

  const damagedPins: Array<[string, unknown]> = [
    ["absent", undefined],
    ["empty version", { paths: [], versionId: "", access: "view" }],
  ];
  for (const [label, pinnedSelector] of damagedPins) {
    it(`refuses to pull when the pinned selector is ${label}`, async () => {
      const rootDir = await createTestScratch("dohc-shared-view-desktop-");
      const relay = new FakeShareRelay();
      const harness = daemonHarness(relay);
      relay.addWrite("docs/a.md", "body the relay must not get to send");
      let pulls = 0;

      await expect(
        refreshSharedViewOnceWithPull({
          rootDir,
          workspaceId: WORKSPACE,
          relay: harness.relay,
          shareId: SHARE_ID,
          store: harness.openStore({
            workspaceId: WORKSPACE,
            rootPath: rootDir,
          }),
          pinnedSelector,
          recordRefusals: async () => undefined,
          pull: async (input) => {
            pulls += 1;
            return await harness.pullFor({
              workspaceId: WORKSPACE,
              rootPath: rootDir,
            })(input);
          },
        }),
      ).rejects.toBeInstanceOf(SharePinInvalidError);

      expect(
        pulls,
        `reading a ${label} pin as a grant pulls against a scope the relay never issued`,
      ).toBe(0);
      await expect(stat(join(rootDir, "docs/a.md"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      await harness.closeAll();
    });
  }
});

describe("share-refresh records in .dohc/local", () => {
  const RECORDS = [
    "pull-in-flight.marker",
    "pending-materialization.json",
    "share-collision-record.json",
  ];

  async function collidedView() {
    const rootDir = await createTestScratch("dohc-shared-view-records-");
    const relay = new FakeShareRelay();
    const harness = daemonHarness(relay);
    const path = "docs/mine.md";
    const target = { workspaceId: WORKSPACE, rootPath: rootDir };
    relay.addWrite("docs/seed.md", "seed");
    await refreshSharedViewOnce(harness, {
      rootDir,
      workspaceId: WORKSPACE,
      shareId: SHARE_ID,
    });
    await writeFile(join(rootDir, path), "my own file", "utf8");
    relay.addWrite(path, "granter file");
    const store = harness.openStore(target);
    const refresh = (
      pull: Parameters<typeof refreshSharedViewOnceWithPull>[0]["pull"] = harness.pullFor(target),
      access: "view" | "edit" = "view",
    ) =>
      withShareViewRefreshLifecycleLock(rootDir, async () => {
        const pinnedSelector = { ...PINNED_SELECTOR, access };
        const captured = await captureStandaloneShareViewRefresh({
          rootDir,
          workspaceId: WORKSPACE,
          store,
          pinnedSelector,
          shareId: SHARE_ID,
          ended: false,
        });
        if (!captured.ok) return captured;
        return reconcileStandaloneShareView({
          rootDir,
          workspaceId: WORKSPACE,
          relay: harness.relay,
          shareId: SHARE_ID,
          store,
          pull,
          pinnedSelector,
          recordRefusals: async () => undefined,
          captured: captured.captured,
        });
      });
    await expect(refresh()).resolves.toMatchObject({
      ok: true,
      unjournalablePaths: [{ path, reason: "local-collision" }],
    });
    const collisionRecord = join(recordsDir(rootDir), "share-collision-record.json");
    return { rootDir, relay, harness, store, target, path, refresh, collisionRecord };
  }

  it("writes each record in .dohc/local/share-refresh for this user only", async () => {
    const view = await collidedView();
    try {
      const seen: string[][] = [];
      const modes: number[] = [];
      view.relay.addWrite("docs/new.md", "new");
      await expect(
        view.refresh(async (input) => {
          const pulled = await view.harness.pullFor(view.target)(input);
          await input.recordChangedPaths?.(["docs/new.md"]);
          const names = await readdir(recordsDir(view.rootDir));
          seen.push(names);
          for (const name of names) {
            modes.push((await stat(join(recordsDir(view.rootDir), name))).mode & 0o777);
          }
          return pulled;
        }),
      ).resolves.toMatchObject({ ok: true });
      expect(seen).toEqual([RECORDS.slice().sort()]);
      if (process.platform !== "win32") {
        expect(modes).toEqual([0o600, 0o600, 0o600]);
        expect((await stat(recordsDir(view.rootDir))).mode & 0o777).toBe(0o700);
      }
      expect(await readdir(recordsDir(view.rootDir))).toEqual(["share-collision-record.json"]);
      expect(await readFile(view.collisionRecord, "utf8")).toBe(
        JSON.stringify({ shareId: SHARE_ID, paths: [view.path] }),
      );
      const top = await readdir(join(view.rootDir, ".dohc"));
      expect(top.filter((name) => RECORDS.includes(name))).toEqual([]);
    } finally {
      await view.store.close();
    }
  });

  it.skipIf(process.platform === "win32").each([
    [
      "writable by others",
      "dohc did not update these shared files because it can't trust .dohc/local/share-refresh/share-collision-record.json. It keeps a refresh from replacing your own files. Make it a file only you can change, then try again.",
    ],
    [
      "hard-linked",
      "dohc did not update these shared files because .dohc/local/share-refresh/share-collision-record.json has a second name elsewhere. It keeps a refresh from replacing your own files. Remove the other name, or replace this file with a copy of it, then try again.",
    ],
    [
      "another user's",
      "dohc did not update these shared files. This workspace's .dohc belongs to another user. Make it and everything in it yours again, then try again.",
    ],
    [
      "under a linked .dohc/local",
      "dohc did not update these shared files. This workspace's .dohc/local is a link. Put what it links to in its place, then try again.",
    ],
    [
      "under a linked records folder",
      "dohc did not update these shared files because it can't trust .dohc/local/share-refresh. Its records keep a refresh from replacing your own files. Make it a folder only you can change, then try again.",
    ],
  ] as const)(
    "refuses a collision record %s, and keeps the person's file",
    async (kind, errorMessage) => {
      const view = await collidedView();
      const elsewhere = await createTestScratch("dohc-shared-view-records-elsewhere-");
      const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
      let uid: ReturnType<typeof vi.spyOn> | undefined;
      try {
        view.relay.addWrite(view.path, "granter file two");
        await writeFile(view.collisionRecord, JSON.stringify({ shareId: SHARE_ID, paths: [] }));
        if (kind === "writable by others") await chmod(view.collisionRecord, 0o666);
        if (kind === "hard-linked")
          await link(view.collisionRecord, join(elsewhere, "second-name.json"));
        if (kind === "another user's")
          uid = vi.spyOn(process, "getuid").mockReturnValue(process.getuid!() + 1);
        const moved =
          kind === "under a linked .dohc/local"
            ? join(view.rootDir, ".dohc", "local")
            : kind === "under a linked records folder"
              ? recordsDir(view.rootDir)
              : undefined;
        if (moved) {
          await rename(moved, join(elsewhere, "moved"));
          await symlink(join(elsewhere, "moved"), moved, "dir");
        }
        const elsewhereBefore = await readdir(elsewhere, { recursive: true });
        const logRequests = view.relay.logRequests;

        await expect(view.refresh()).resolves.toEqual({ ok: false, changedPaths: 0, errorMessage });
        uid?.mockRestore();
        expect(view.relay.logRequests).toBe(logRequests);
        expect(await readFile(join(view.rootDir, view.path), "utf8")).toBe("my own file");
        expect(await readdir(elsewhere, { recursive: true })).toEqual(elsewhereBefore);
        if (!moved) {
          expect(await readdir(recordsDir(view.rootDir))).toEqual(["share-collision-record.json"]);
        }
      } finally {
        uid?.mockRestore();
        errorLog.mockRestore();
        await view.store.close();
      }
    },
  );
});

describe("shareViewIdentitySelector", () => {
  const EDIT = { paths: ["docs"], versionId: null, access: "edit" };
  const match = (left: string, right: string): boolean => left === right;

  function decide(
    shareView: Parameters<typeof shareViewIdentitySelector>[0]["shareView"],
    relayUrl: string | null = "https://relay.example",
  ) {
    return shareViewIdentitySelector({
      shareView,
      relayUrl,
      relayUrlsMatch: match,
    });
  }

  it("never enrols a View or Comment share outside the proposal lane", () => {
    for (const access of ["view", "comment"] as const) {
      expect(
        decide({
          grantedSelector: { ...EDIT, access },
          relayUrl: "https://relay.example",
        }),
      ).toBeNull();
    }
  });
});
