import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createShareViewDaemonHarness,
  type ShareViewDaemonHarness,
} from "../testing/shareViewLoopbackTransport";
import {
  createShareViewLifecycle,
  readSharedViewProjectionDebt,
  type ShareViewPullCommitted,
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
import type { KeptShareEdit } from "./shareViewKeptEdits";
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
const captureStandaloneShareViewDivergence = testLifecycle.captureStandalone;
const captureStandaloneShareViewRefresh = testLifecycle.captureStandaloneRefresh;
const reconcileStandaloneShareView = testLifecycle.reconcileStandalone;
const refreshSharedViewOnceWithPull = testLifecycle.refreshOnce;

let readdirCalls: string[] = [];
let realpathOverride: ((path: string, resolved: string) => string | null) | null = null;
let failRenameToPathOnce: { path: string; error: Error } | null = null;
let failReaddirPathOnce: { path: string; error: Error } | null = null;
let beforeOpen: ((path: string) => Promise<void>) | null = null;
let beforeWriteFile: ((path: string) => Promise<void>) | null = null;
let unreadablePath: string | null = null;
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
    readFile: (async (...args: Parameters<typeof actual.readFile>) => {
      if (args[0] === unreadablePath) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      return actual.readFile(...args);
    }) as typeof actual.readFile,
    writeFile: (async (...args: Parameters<typeof actual.writeFile>) => {
      if (typeof args[0] === "string") await beforeWriteFile?.(args[0]);
      return actual.writeFile(...args);
    }) as typeof actual.writeFile,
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
  beforeWriteFile = null;
  unreadablePath = null;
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
  const { files, requested } = ownedShareViewFiles(scope);
  const outcome = await withStaleSensitiveWorkspaceOperation(scope.rootPath, (lease) =>
    files.change(lease, requested, change),
  );
  if (outcome.status !== "committed") throw new Error(outcome.message);
  return outcome.value;
}

function ownedShareViewFiles(
  scope: OwnedChangeScope,
  relay: Partial<Pick<Parameters<typeof createShareViewFiles>[0], "resolveRelay" | "pull">> = {},
) {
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
    ...relay,
  });
  return { files, requested };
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
  // What the grant's own route answers while the share stands.
  access: () => Response = () => Response.json({ status: "current", access: "view" });
  // Runs as a file download arrives, before the relay looks for its contents.
  beforeBlob: () => void = () => undefined;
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

  // Below Edit the relay serves current contents only, so a later save drops
  // the earlier version from both the log and the download door.
  replaceWrite(path: string, before: string, content: string): void {
    this.blobs.delete(sha256(before));
    this.ops = this.ops.filter(
      (op) => (op.payload as Record<string, unknown>).payloadAfterBlobSha256 !== sha256(before),
    );
    this.addWrite(path, content);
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
    if (parts.length === 4 && parts[3] === "access") return this.access();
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
      this.beforeBlob();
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

  it("brings the newest version when the owner saves again during the download", async () => {
    const rootDir = await createTestScratch("dohc-shared-view-saved-again-");
    const relay = new FakeShareRelay();
    const harness = daemonHarness(relay);
    relay.addWrite("docs/a.md", "first save");
    relay.beforeBlob = () => {
      relay.beforeBlob = () => undefined;
      relay.replaceWrite("docs/a.md", "first save", "second save");
    };
    const outcome = await refreshSharedViewOnce(harness, {
      rootDir,
      workspaceId: WORKSPACE,
      shareId: SHARE_ID,
    });
    expect(outcome).toMatchObject({ status: "updated", changedPaths: 1 });
    expect(await readFile(join(rootDir, "docs/a.md"), "utf8")).toBe("second save");
  });

  it("keeps the files of earlier pages when a later page's file is saved again", async () => {
    const rootDir = await createTestScratch("dohc-shared-view-later-page-");
    const relay = new FakeShareRelay();
    const harness = daemonHarness(relay);
    relay.pageSize = 1;
    relay.addWrite("docs/a.md", "a");
    relay.addWrite("docs/b.md", "first save");
    let downloads = 0;
    relay.beforeBlob = () => {
      downloads += 1;
      if (downloads === 2) relay.replaceWrite("docs/b.md", "first save", "second save");
    };
    await expect(
      refreshSharedViewOnce(harness, { rootDir, workspaceId: WORKSPACE, shareId: SHARE_ID }),
    ).resolves.toMatchObject({ status: "updated", changedPaths: 2 });
    expect(await readFile(join(rootDir, "docs/a.md"), "utf8")).toBe("a");
    expect(await readFile(join(rootDir, "docs/b.md"), "utf8")).toBe("second save");
  });

  it("fails the refresh, and ends nothing, while every download is overtaken", async () => {
    const rootDir = await createTestScratch("dohc-shared-view-overtaken-");
    const relay = new FakeShareRelay();
    const harness = daemonHarness(relay);
    relay.addWrite("docs/a.md", "save 0");
    let saves = 0;
    relay.beforeBlob = () => {
      relay.replaceWrite("docs/a.md", `save ${saves}`, `save ${saves + 1}`);
      saves += 1;
    };
    const refresh = () =>
      refreshSharedViewOnce(harness, { rootDir, workspaceId: WORKSPACE, shareId: SHARE_ID });
    await expect(refresh()).rejects.toThrow("changed while dohc was downloading it");
    expect(saves).toBe(2);
    relay.beforeBlob = () => undefined;
    await expect(refresh()).resolves.toMatchObject({ status: "updated" });
    expect(await readFile(join(rootDir, "docs/a.md"), "utf8")).toBe("save 2");
  });

  it.each([
    ["a removed grant", 404, { code: "share_access_removed" }, "ended"],
    ["a share the server does not hold", 404, { code: "not_found" }, "ended"],
    ["a 404 that is not the server's", 404, {}, "fails"],
    ["an outage", 503, {}, "fails"],
    ["too many requests", 429, { code: "share_access_rate_limited" }, "fails"],
  ] as const)(
    "after a refused download, %s is read as it is",
    async (_name, status, body, then) => {
      const rootDir = await createTestScratch("dohc-shared-view-standing-");
      const relay = new FakeShareRelay();
      const harness = daemonHarness(relay);
      relay.addWrite("docs/a.md", "body");
      relay.blobs.clear();
      relay.access = () => Response.json(body, { status });
      const refresh = refreshSharedViewOnce(harness, {
        rootDir,
        workspaceId: WORKSPACE,
        shareId: SHARE_ID,
      });
      if (then === "ended") await expect(refresh).resolves.toMatchObject({ status: "ended" });
      else await expect(refresh).rejects.toThrow(`Share access request failed (${status})`);
    },
  );

  // #5679: a refresh removed a projected file before writing its new bytes, so
  // anyone reading the shared view in between found no file at all.
  it("keeps a projected file readable while a refresh rewrites it", async () => {
    const rootDir = await createTestScratch("dohc-shared-view-desktop-");
    const relay = new FakeShareRelay();
    const harness = daemonHarness(relay);
    const target = join(rootDir, "docs", "a.md");
    relay.addWrite("docs/a.md", "first body");
    await refreshSharedViewOnce(harness, { rootDir, workspaceId: WORKSPACE, shareId: SHARE_ID });

    const seen: string[] = [];
    beforeWriteFile = async (path) => {
      if (path.includes("a.md") || path.includes(".dohc-write-")) {
        seen.push(
          await readFile(target, "utf8").catch(
            (error: NodeJS.ErrnoException) => error.code ?? "unreadable",
          ),
        );
      }
    };
    relay.addWrite("docs/a.md", "second body");
    await refreshSharedViewOnce(harness, { rootDir, workspaceId: WORKSPACE, shareId: SHARE_ID });

    expect(seen).toEqual(["first body"]);
    expect(await readFile(target, "utf8")).toBe("second body");
  });

  // Windows refuses to rename over a read-only file.
  it("rewrites a projected file someone made read-only", async () => {
    const rootDir = await createTestScratch("dohc-shared-view-desktop-");
    const relay = new FakeShareRelay();
    const harness = daemonHarness(relay);
    const target = join(rootDir, "docs", "a.md");
    relay.addWrite("docs/a.md", "first body");
    await refreshSharedViewOnce(harness, { rootDir, workspaceId: WORKSPACE, shareId: SHARE_ID });
    await chmod(target, 0o444);

    relay.addWrite("docs/a.md", "second body");
    await refreshSharedViewOnce(harness, { rootDir, workspaceId: WORKSPACE, shareId: SHARE_ID });

    expect(await readFile(target, "utf8")).toBe("second body");
  });

  // Old bytes left behind by a failed rewrite must not come back as the
  // recipient's edit and roll the owner's newer writes back.
  it("recovers the owner's latest write after a rewrite fails", async () => {
    const rootDir = await createTestScratch("dohc-shared-view-desktop-");
    const relay = new FakeShareRelay();
    const harness = daemonHarness(relay);
    const path = "docs/a.md";
    const file = join(rootDir, path);
    const pinnedSelector = { ...PINNED_SELECTOR, access: "edit" as const };
    relay.addWrite(path, "A");
    await refreshSharedViewOnce(harness, {
      rootDir,
      workspaceId: WORKSPACE,
      shareId: SHARE_ID,
      pinnedSelector,
    });
    const target = { workspaceId: WORKSPACE, rootPath: rootDir };
    const store = harness.openStore(target);
    const input = {
      rootDir,
      workspaceId: WORKSPACE,
      store,
      pinnedSelector,
      shareId: SHARE_ID,
      ended: false,
    };
    const refresh = () =>
      withShareViewRefreshLifecycleLock(rootDir, async () => {
        const captured = await captureStandaloneShareViewRefresh(input);
        if (!captured.ok) return captured;
        return reconcileStandaloneShareView({
          ...input,
          relay: harness.relay,
          pull: harness.pullFor(target),
          recordRefusals: async () => undefined,
          captured: captured.captured,
        });
      });

    relay.addWrite(path, "B");
    relay.addWrite(path, "C");
    beforeWriteFile = async (written) => {
      if (written.includes(".dohc-write-") || written === file) {
        throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      }
    };
    expect(await refresh()).toMatchObject({ ok: false });
    beforeWriteFile = null;
    await refresh();
    await refresh();

    expect(
      (await store.readTextFile({ workspaceId: WORKSPACE, versionId: "main", path }))?.text,
    ).toBe("C");
    expect(await readFile(file, "utf8")).toBe("C");
    expect(await readdir(join(rootDir, "docs"))).toEqual(["a.md"]);
  });

  // A save or folder the recipient put at the path while the rewrite was
  // staged is theirs: a failed rewrite must leave it.
  it.each([
    ["a save", async (file: string) => writeFile(file, "recipient save")],
    [
      "a folder",
      async (file: string) => {
        await rename(file, `${file}.moved`);
        await mkdir(file);
        await writeFile(join(file, "mine.txt"), "recipient save");
      },
    ],
  ])("keeps %s made while a failed rewrite was staged", async (_name, act) => {
    const rootDir = await createTestScratch("dohc-shared-view-desktop-");
    const relay = new FakeShareRelay();
    const harness = daemonHarness(relay);
    const file = join(rootDir, "docs", "a.md");
    relay.addWrite("docs/a.md", "first body");
    await refreshSharedViewOnce(harness, { rootDir, workspaceId: WORKSPACE, shareId: SHARE_ID });

    beforeWriteFile = async (written) => {
      if (!written.includes(".dohc-write-")) return;
      beforeWriteFile = null;
      await act(file);
      throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    };
    relay.addWrite("docs/a.md", "second body");
    await expect(
      refreshSharedViewOnce(harness, { rootDir, workspaceId: WORKSPACE, shareId: SHARE_ID }),
    ).rejects.toMatchObject({ code: "ENOSPC" });

    const saved = (await lstat(file)).isDirectory() ? join(file, "mine.txt") : file;
    expect(await readFile(saved, "utf8")).toBe("recipient save");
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
});

// #5768: bytes a stopped refresh left on disk are the owner's old copy, not the
// recipient's edit, and must never replace the owner's newer writes.
describe("a shared view refresh that stops partway", () => {
  const ONE = "docs/1.md";
  const TWO = "docs/2.md";

  const THREE = "docs/3.md";
  const PENDING = "pending-materialization.json";
  const MARKER = "pull-in-flight.marker";

  async function stoppedShare(access: "edit" | "view" = "edit") {
    const rootDir = await createTestScratch("dohc-shared-view-stopped-");
    const relay = new FakeShareRelay();
    const harness = daemonHarness(relay);
    const target = { workspaceId: WORKSPACE, rootPath: rootDir };
    const store = harness.openStore(target);
    const input = {
      rootDir,
      workspaceId: WORKSPACE,
      store,
      pinnedSelector: { ...PINNED_SELECTOR, access },
      shareId: SHARE_ID,
      ended: false,
    };
    const kept: KeptShareEdit[] = [];
    const refresh = ({
      pull = harness.pullFor(target),
      ...preserved
    }: {
      preservedPaths?: readonly string[] | null;
      pull?: Parameters<typeof refreshSharedViewOnceWithPull>[0]["pull"];
    } = {}) =>
      withShareViewRefreshLifecycleLock(rootDir, async () => {
        const captured = await captureStandaloneShareViewRefresh({ ...input, ...preserved });
        if (!captured.ok) return captured;
        return reconcileStandaloneShareView({
          ...input,
          relay: harness.relay,
          pull,
          recordRefusals: async () => undefined,
          captured: captured.captured,
          onKeptEdits: (edits) => kept.push(...edits),
        });
      });
    // Reads the disk and pulls nothing. The fake relay would apply a page again
    // after a stop, over what the recipient has done since.
    const capture = (preserved: { preservedPaths?: readonly string[] | null } = {}) =>
      withShareViewRefreshLifecycleLock(rootDir, () =>
        captureStandaloneShareViewRefresh({ ...input, ...preserved }),
      );
    const file = (path: string) => join(rootDir, path);
    const disk = (path: string) => readFile(file(path), "utf8");
    const stored = async (path: string) =>
      (await store.readTextFile({ workspaceId: WORKSPACE, versionId: "main", path }))?.text;
    const debt = () => readSharedViewProjectionDebt(rootDir, SHARE_ID);
    const record = (name: string) => join(recordsDir(rootDir), name);
    // The record as it is on disk, for a look while a change holds its lock.
    const owes = async (path: string) =>
      Object.hasOwn(JSON.parse(await readFile(record(PENDING), "utf8")).counts, path);
    relay.addWrite(ONE, "one-A");
    relay.addWrite(TWO, "two-A");
    relay.addWrite(THREE, "three-A");
    relay.addWrite(THREE, "three-B");
    expect(await refresh()).toMatchObject({ ok: true });
    relay.addWrite(ONE, "one-B");
    relay.addWrite(TWO, "two-B");
    relay.addWrite(TWO, "two-C");
    // The way the app refreshes: through the owner of the copy's files.
    const pulledTo: ShareViewPullCommitted[] = [];
    type AppPull = Parameters<typeof createShareViewFiles>[0]["pull"];
    const refreshAsApp = (
      pull: (request: Parameters<AppPull>[2]) => ReturnType<AppPull> = (request) =>
        harness.pullFor(target)({ shareId: SHARE_ID, ...request }),
    ) => {
      const { files, requested } = ownedShareViewFiles(
        { ...target, shareViewStore: () => store, grantedSelector: input.pinnedSelector },
        {
          resolveRelay: async () => harness.relay,
          pull: (_target, _relay, request) => pull(request),
        },
      );
      return withStaleSensitiveWorkspaceOperation(rootDir, (lease) =>
        files.reconcile(
          lease,
          requested,
          "refresh",
          (pulled) => pulledTo.push(pulled),
          (edits) => kept.push(...edits),
        ),
      );
    };
    const reads = { file, disk, stored, debt, record, owes };
    const pull = harness.pullFor(target);
    const refreshes = { refresh, refreshAsApp, pulledTo, capture };
    return { rootDir, relay, store, pull, ...refreshes, kept, ...reads };
  }
  type StoppedShare = Awaited<ReturnType<typeof stoppedShare>>;

  function failFirstRewrite(): void {
    beforeWriteFile = async (written) => {
      if (!written.includes(".dohc-write-")) return;
      beforeWriteFile = null;
      throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    };
  }

  // The store has the owner's writes, and only the marker says so.
  async function stopBeforeRecording(share: StoppedShare): Promise<void> {
    failRenameToPathOnce = { path: share.record(PENDING), error: new Error("stopped") };
    expect(await share.refresh()).toMatchObject({ ok: false });
    expect(await share.stored(TWO)).toBe("two-C");
  }

  async function refreshKeepingTwo(share: StoppedShare): Promise<void> {
    for (let pass = 0; pass < 3; pass += 1) {
      await share.refresh();
      expect(await share.stored(TWO)).toBe("two-C");
    }
  }

  async function expectHeld(share: StoppedShare, path: string, bytes: string): Promise<void> {
    expect(await share.disk(path)).toBe(bytes);
    // Only a held file with no other debt shows the step that resolves it.
    expect(await share.debt()).toEqual({
      pendingPaths: new Set(),
      collisionPaths: new Set([path]),
      pullInFlight: false,
    });
  }

  it("keeps the owner's newer writes to the files it had not reached", async () => {
    const share = await stoppedShare();
    failFirstRewrite();
    expect(await share.refresh()).toMatchObject({ ok: false });
    expect(await share.disk(TWO)).toBe("two-A");

    await refreshKeepingTwo(share);
    expect(await share.disk(ONE)).toBe("one-B");
    expect(await share.disk(TWO)).toBe("two-C");
  });

  // A power cut can undo engine writes the disk never synced. Files written from
  // them would then read as the recipient's edit.
  it("writes what a stopped pull applied only once the engine has synced it", async () => {
    const share = await stoppedShare();
    await stopBeforeRecording(share);
    const sync = vi.spyOn(share.store, "makeWritesDurable");
    sync.mockRejectedValueOnce(new Error("the disk is full"));
    expect(await share.refresh()).toMatchObject({ ok: false });
    expect(await share.disk(TWO)).toBe("two-A");
    expect((await share.debt()).pullInFlight).toBe(true);

    sync.mockImplementationOnce(async () => {
      expect(await share.disk(TWO)).toBe("two-A");
    });
    expect(await share.capture()).toMatchObject({ ok: true });
    expect(await share.disk(TWO)).toBe("two-C");
    await share.capture();
    expect(sync).toHaveBeenCalledTimes(2);
  });

  describe("whose access levels changed", () => {
    const LOWER = "docs/notes.md";
    const UPPER = "docs/Notes.md";
    type Reported = { path: string; operation: "write" | "delete" };

    // A page that is tried again can say only that the reach changed, not what
    // the first try applied. This one names only `reported`, to every callback.
    async function refreshReporting(share: StoppedShare, reported: Reported[]) {
      const outcome = await share.refreshAsApp(
        async ({ recordChangedPaths, recordCollisions, ...request }) => {
          const pulled = await share.pull({ shareId: SHARE_ID, ...request });
          const paths = reported.map(({ path }) => path);
          await recordChangedPaths?.(paths);
          await recordCollisions?.(paths);
          return {
            ...pulled,
            changedPaths: reported.map((change) => ({ ...change, contentKind: "text" as const })),
            reachChanged: { signature: "r2", visibilitySignature: "v1" },
          };
        },
      );
      expect(outcome).toMatchObject({
        outcome: { ok: true, status: "updated", reachChanged: { signature: "r2" } },
      });
    }

    async function expectNothingOwed(share: StoppedShare): Promise<void> {
      expect(await share.debt()).toEqual({
        pendingPaths: new Set(),
        collisionPaths: new Set(),
        pullInFlight: false,
      });
    }

    it.each([
      ["puts back", "one-A"],
      ["deletes", null],
    ])("writes all it applied, and keeps a file the recipient then %s", async (_name, mine) => {
      const share = await stoppedShare();
      const disks: string[] = [];
      vi.spyOn(share.store, "makeWritesDurable").mockImplementation(async () => {
        disks.push(`${await share.disk(ONE)} ${await share.disk(TWO)}`);
      });
      await refreshReporting(share, [{ path: ONE, operation: "write" }]);
      expect(await share.disk(ONE)).toBe("one-B");
      expect(await share.disk(TWO)).toBe("two-C");
      expect(disks).toEqual(["one-A two-A"]);
      await expectNothingOwed(share);
      expect(share.pulledTo).toEqual([
        {
          cursor: share.relay.ops.length,
          changes: [
            { path: ONE, operation: "write" },
            { path: TWO, operation: "write" },
          ],
        },
      ]);

      if (mine === null) await unlink(share.file(ONE));
      else await writeFile(share.file(ONE), mine);
      expect(await share.capture()).toMatchObject({ ok: true });
      expect((await share.stored(ONE)) ?? null).toBe(mine);
      expect(await share.stored(TWO)).toBe("two-C");
    });

    it("keeps a file it said was deleted and then brought back", async () => {
      const share = await stoppedShare();
      share.relay.addDelete(ONE);
      share.relay.addWrite(ONE, "one-C");
      await refreshReporting(share, [{ path: ONE, operation: "delete" }]);
      expect(await share.disk(ONE)).toBe("one-C");
      await expectNothingOwed(share);
      expect(await share.capture()).toMatchObject({ ok: true });
      expect(await share.stored(ONE)).toBe("one-C");
    });

    it.each<[string, Reported[]]>([
      ["its delete", [{ path: LOWER, operation: "delete" }]],
      ["its write", [{ path: UPPER, operation: "write" }]],
      ["nothing", []],
    ])("writes a file renamed only by case after reporting %s", async (_name, reported) => {
      const share = await stoppedShare();
      share.relay.addWrite(LOWER, "notes");
      expect(await share.refreshAsApp()).toMatchObject({ outcome: { ok: true } });
      share.relay.addDelete(LOWER);
      share.relay.addWrite(UPPER, "renamed notes");
      await refreshReporting(share, reported);
      expect(await share.disk(UPPER)).toBe("renamed notes");
      await expectNothingOwed(share);

      await unlink(share.file(UPPER));
      expect(await share.capture()).toMatchObject({ ok: true });
      expect((await share.stored(UPPER)) ?? null).toBeNull();
    });

    it("keeps this machine's file where a new one arrives", async () => {
      const share = await stoppedShare();
      // The first version matches the file here, and is not where it came from.
      share.relay.addWrite(LOWER, "mine");
      share.relay.addWrite(LOWER, "theirs");
      await writeFile(share.file(LOWER), "mine");
      await refreshReporting(share, []);
      for (let pass = 0; pass < 2; pass += 1) {
        expect(await share.disk(LOWER)).toBe("mine");
        expect(await share.stored(LOWER)).toBe("theirs");
        expect((await share.debt()).collisionPaths).toEqual(new Set([LOWER]));
        await share.capture();
      }
    });

    it.each([
      ["reported", true],
      ["unreported", false],
    ])("keeps two new names that differ only by case apart when %s", async (_name, reported) => {
      const share = await stoppedShare();
      share.relay.addWrite(LOWER, "same");
      share.relay.addWrite(UPPER, "same");
      const both: Reported[] = [
        { path: LOWER, operation: "write" },
        { path: UPPER, operation: "write" },
      ];
      await refreshReporting(share, reported ? both : []);
      const oneFile = (await readdir(share.file("docs"))).filter((name) => /^notes/i.test(name));
      const held = (await share.debt()).collisionPaths;
      expect(held.size).toBe(2 - oneFile.length);

      const shown = `docs/${oneFile[0]!}`;
      const other = shown === LOWER ? UPPER : LOWER;
      await writeFile(share.file(shown), "my edit");
      expect(await share.capture()).toMatchObject({ ok: true });
      expect(await share.stored(shown)).toBe("my edit");
      expect(await share.stored(other)).toBe("same");
    });
  });

  // After a power cut, a rename or delete whose folder was never flushed can
  // come undone. The record of what is owed must outlive that.
  it("flushes the folders it changed while it still owes their files", async () => {
    const share = await stoppedShare();
    share.relay.addWrite("docs/new/deep/four.md", "four");
    share.relay.addDelete(THREE);
    const flushed = new Map<string, unknown>();
    beforeOpen = async (path) => {
      for (const folder of ["docs", "docs/new", "docs/new/deep"]) {
        if (path !== share.file(folder)) continue;
        flushed.set(folder, {
          one: await share.disk(ONE),
          three: await share.disk(THREE).catch(() => null),
          four: await share.disk("docs/new/deep/four.md"),
          owed: await share.owes(ONE),
        });
      }
    };
    expect(await share.refresh()).toMatchObject({ ok: true });
    const done = { one: "one-B", three: null, four: "four", owed: true };
    expect(Object.fromEntries(flushed)).toEqual({
      docs: done,
      "docs/new": done,
      "docs/new/deep": done,
    });
  });

  it("flushes a folder an interrupted refresh changed before forgetting its files", async () => {
    const share = await stoppedShare();
    // Every file is written, and dohc stops before the folder is flushed.
    beforeOpen = async (path) => {
      if (path !== share.file("docs")) return;
      beforeOpen = null;
      throw new Error("stopped");
    };
    expect(await share.refresh()).toMatchObject({ ok: false });
    expect(await share.disk(ONE)).toBe("one-B");
    expect(await share.disk(TWO)).toBe("two-C");
    expect(await share.owes(ONE)).toBe(true);

    const owedAtFlush: boolean[] = [];
    beforeOpen = async (path) => {
      if (path === share.file("docs")) owedAtFlush.push(await share.owes(ONE));
    };
    await share.capture();
    expect((await share.debt()).pendingPaths.has(ONE)).toBe(false);
    expect(owedAtFlush[0]).toBe(true);
  });

  it("flushes a kept file's folder before forgetting that it was kept", async () => {
    const share = await stoppedShare();
    failFirstRewrite();
    await share.refresh();
    await writeFile(share.file(TWO), "my edit");
    await refreshKeepingTwo(share);
    await expectHeld(share, TWO, "my edit");

    await rename(share.file(TWO), share.file("mine.md"));
    const kept = () => readFile(share.record("share-collision-record.json"), "utf8");
    const atFlush: Array<{ disk: string | null; kept: boolean }> = [];
    beforeOpen = async (path) => {
      if (path !== share.file("docs")) return;
      atFlush.push({
        disk: await share.disk(TWO).catch(() => null),
        kept: (await kept()).includes(TWO),
      });
    };
    await share.capture();
    expect((await share.debt()).collisionPaths).toEqual(new Set());
    expect(atFlush).toContainEqual({ disk: "two-C", kept: true });
  });

  it("refreshes when a folder it changed cannot be opened to flush it", async () => {
    const share = await stoppedShare();
    beforeOpen = async (path) => {
      if (path === share.file("docs")) throw Object.assign(new Error("denied"), { code: "EACCES" });
    };
    expect(await share.refresh()).toMatchObject({ ok: true });
    expect(await share.disk(ONE)).toBe("one-B");
    expect((await share.debt()).pendingPaths).toEqual(new Set());
  });

  it("keeps the owner's newer writes when it stops before recording what the pull changed", async () => {
    const share = await stoppedShare();
    await stopBeforeRecording(share);
    expect(await share.disk(TWO)).toBe("two-A");

    await refreshKeepingTwo(share);
    expect(await share.disk(TWO)).toBe("two-C");
  });

  it("keeps the owner's newer writes when it stops between pages", async () => {
    const share = await stoppedShare();
    share.relay.pageSize = 3;
    share.relay.addWrite(ONE, "one-C");
    // The first page is recorded and its cursor committed. The second is not.
    beforeOpen = async (path) => {
      if (path.includes(PENDING) && (await share.stored(ONE)) === "one-C") {
        beforeOpen = null;
        throw new Error("stopped");
      }
    };
    expect(await share.refresh()).toMatchObject({ ok: false });
    expect(await share.disk(TWO)).toBe("two-A");

    await refreshKeepingTwo(share);
    expect(await share.disk(ONE)).toBe("one-C");
    expect(await share.disk(TWO)).toBe("two-C");
  });

  it("reports an edit made here once the owner's version replaces it", async () => {
    const share = await stoppedShare();
    await writeFile(share.file(TWO), "two-mine");
    expect(await share.refresh()).toMatchObject({ ok: true });
    expect(await share.disk(TWO)).toBe("two-C");
    expect(share.kept).toEqual([{ path: TWO, momentId: expect.any(String) }]);
    const moment = await share.store.getMoment({
      workspaceId: WORKSPACE,
      momentId: share.kept[0]!.momentId,
    });
    expect(moment?.payload.after?.text).toBe("two-mine");
    // Told once: the newest version is the owner's from now on.
    expect(await share.refresh()).toMatchObject({ ok: true });
    expect(share.kept).toHaveLength(1);
  });

  it("reports a replaced edit through the owner of the copy's files", async () => {
    const share = await stoppedShare();
    await writeFile(share.file(TWO), "two-mine");
    expect(await share.refreshAsApp()).toMatchObject({ outcome: { ok: true } });
    expect(await share.disk(TWO)).toBe("two-C");
    expect(share.kept).toEqual([{ path: TWO, momentId: expect.any(String) }]);
  });

  it("reports an edit a pull replaced before it failed", async () => {
    const share = await stoppedShare();
    await writeFile(share.file(TWO), "two-mine");
    await stopBeforeRecording(share);
    expect(share.kept).toEqual([{ path: TWO, momentId: expect.any(String) }]);
  });

  it("keeps the owner's newer writes to a file it could not read", async () => {
    const share = await stoppedShare();
    unreadablePath = share.file(TWO);
    await share.refresh();
    await share.refresh();
    unreadablePath = null;
    expect(await share.disk(TWO)).toBe("two-A");

    await refreshKeepingTwo(share);
    expect(await share.disk(TWO)).toBe("two-C");
  });

  it("keeps the owner's revert of a file it wrote, then could not read", async () => {
    const share = await stoppedShare();
    let rewrites = 0;
    beforeWriteFile = async (written) => {
      if (!written.includes(".dohc-write-") || (rewrites += 1) !== 2) return;
      throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    };
    expect(await share.refresh()).toMatchObject({ ok: false });
    expect(await share.disk(ONE)).toBe("one-B");

    unreadablePath = share.file(ONE);
    share.relay.addWrite(ONE, "one-A");
    await share.refresh();
    unreadablePath = null;
    expect(await share.disk(ONE)).toBe("one-B");

    await refreshKeepingTwo(share);
    expect(await share.stored(ONE)).toBe("one-A");
    expect(await share.disk(ONE)).toBe("one-A");
  });

  // "two-B" is the owner's too, but it never reached this disk.
  it.each(["my edit", "two-B"])(
    "keeps an edit to %j when only the marker is left",
    async (edit) => {
      const share = await stoppedShare();
      await stopBeforeRecording(share);
      await writeFile(share.file(TWO), edit);

      await refreshKeepingTwo(share);
      await expectHeld(share, TWO, edit);
    },
  );

  it("keeps both an edit made after it stopped and the owner's newer write", async () => {
    const share = await stoppedShare();
    failFirstRewrite();
    await share.refresh();
    await writeFile(share.file(TWO), "my edit");

    await refreshKeepingTwo(share);
    await expectHeld(share, TWO, "my edit");

    await rename(share.file(TWO), share.file("mine.md"));
    await refreshKeepingTwo(share);
    expect(await share.disk(TWO)).toBe("two-C");
    expect(await share.disk("mine.md")).toBe("my edit");
    expect((await share.debt()).collisionPaths).toEqual(new Set());
  });

  // "three-A" is also what the owner's last write replaced.
  it.each([
    ["an edit", "my edit"],
    ["an undo", "three-A"],
    ["a delete", null],
  ])("sends %s to a file the owner left alone", async (_name, bytes) => {
    const share = await stoppedShare();
    await stopBeforeRecording(share);
    if (bytes === null) await unlink(share.file(THREE));
    else await writeFile(share.file(THREE), bytes);

    await share.refresh();
    expect(await share.stored(THREE)).toBe(bytes ?? undefined);
    expect((await share.debt()).collisionPaths).toEqual(new Set());
  });

  it("does not send a file its own failed write removed as a delete", async () => {
    const share = await stoppedShare();
    // The owner's file ends as it began, so only the write itself fails.
    share.relay.addWrite(ONE, "one-A");
    failFirstRewrite();
    expect(await share.refresh()).toMatchObject({ ok: false });
    await expect(share.disk(ONE)).rejects.toMatchObject({ code: "ENOENT" });

    await share.refresh();
    expect(await share.stored(ONE)).toBe("one-A");
    expect(await share.disk(ONE)).toBe("one-A");
  });

  it("removes the old copy of a file the owner wrote, then deleted", async () => {
    const share = await stoppedShare();
    share.relay.addDelete(TWO);
    failRenameToPathOnce = { path: share.record(PENDING), error: new Error("stopped") };
    await share.refresh();
    expect(await share.disk(TWO)).toBe("two-A");

    await share.refresh();
    await expect(share.disk(TWO)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await share.stored(TWO)).toBeUndefined();
    expect((await share.debt()).collisionPaths).toEqual(new Set());
  });

  it.each(["edit", "view"] as const)(
    "keeps the recipient's own file at a new path with %s access",
    async (access) => {
      const share = await stoppedShare(access);
      const path = "docs/new.md";
      await writeFile(share.file(path), "my own file");
      share.relay.addWrite(path, "the owner's file");
      failRenameToPathOnce = { path: share.record(PENDING), error: new Error("stopped") };
      await share.refresh();

      for (let pass = 0; pass < 3; pass += 1) await share.refresh();
      expect(await share.stored(path)).toBe("the owner's file");
      await expectHeld(share, path, "my own file");
    },
  );

  // An older build's records, and damaged ones, can't tell an old copy from an
  // edit. dohc keeps the file and sends nothing.
  it.each([
    ["an older build's marker", MARKER, ""],
    ["an older build's pending record", PENDING, JSON.stringify({ counts: { [TWO]: 1 } })],
    ["a damaged pending record", PENDING, "{"],
  ])("sends nothing on the word of %s", async (_name, name, content) => {
    const share = await stoppedShare();
    await stopBeforeRecording(share);
    await unlink(share.record(MARKER));
    await writeFile(share.record(name), content, { mode: 0o600 });

    await refreshKeepingTwo(share);
    await expectHeld(share, TWO, "two-A");
    expect(await share.disk(ONE)).toBe("one-B");
  });

  it("sends nothing when it stops while setting a damaged pending record aside", async () => {
    const share = await stoppedShare();
    await stopBeforeRecording(share);
    await unlink(share.record(MARKER));
    await writeFile(share.record(PENDING), "{", { mode: 0o600 });
    failRenameToPathOnce = { path: share.record(PENDING), error: new Error("stopped") };
    expect(await share.refresh()).toMatchObject({ ok: false });

    await refreshKeepingTwo(share);
    await expectHeld(share, TWO, "two-A");
  });

  it("keeps the owner's newer writes while it rebuilds a damaged list of kept files", async () => {
    const share = await stoppedShare();
    await stopBeforeRecording(share);
    await writeFile(share.record("share-collision-record.json"), "{", { mode: 0o600 });

    await refreshKeepingTwo(share);
    expect(await share.disk(TWO)).toBe("two-C");
  });

  // Access can narrow after a refresh stops. Every file is then kept until
  // its edits are saved.
  it.each([
    ["the old copy", "two-A", "two-C"],
    ["no file", null, "two-C"],
    ["an edit", "my edit", "my edit"],
  ])("keeps the owner's newer write over %s when access narrows", async (_name, bytes, left) => {
    const share = await stoppedShare();
    await stopBeforeRecording(share);
    if (bytes === null) await unlink(share.file(TWO));
    else await writeFile(share.file(TWO), bytes);

    await share.refresh({ preservedPaths: null });
    expect(await share.stored(TWO)).toBe("two-C");
    expect(await share.disk(TWO)).toBe(left);
  });

  it("saves an edit to a file the owner deleted when access narrows", async () => {
    const share = await stoppedShare();
    share.relay.addDelete(TWO);
    failRenameToPathOnce = { path: share.record(PENDING), error: new Error("stopped") };
    await share.refresh();
    await writeFile(share.file(TWO), "my edit");

    await share.capture({ preservedPaths: null });
    expect(await share.stored(TWO)).toBe("my edit");
    expect(await share.disk(TWO)).toBe("my edit");
  });

  // The owner's delete landed before the refresh stopped, so the path still
  // has debt when the recipient reuses it.
  it.each([
    ["create", "the owner's old text", "three-B"],
    ["create", "new text", "my edit"],
    ["move", "the owner's old text", "three-B"],
    ["move", "new text", "my edit"],
  ] as const)(
    "sends an edit after an in-app %s over a deleted file: %s",
    async (kind, _name, edit) => {
      const share = await stoppedShare();
      share.relay.addWrite("docs/4.md", "four");
      share.relay.addDelete(THREE);
      failFirstRewrite();
      await share.refresh();
      await expect(share.disk(THREE)).rejects.toMatchObject({ code: "ENOENT" });
      await applyOwnedShareViewChange(
        { workspaceId: WORKSPACE, rootPath: share.rootDir, shareViewStore: () => share.store },
        kind === "create"
          ? { kind, path: THREE, initialText: "made in the app" }
          : { kind, fromPath: "docs/4.md", toPath: THREE },
      );
      await writeFile(share.file(THREE), edit);

      await share.capture();
      expect(await share.stored(THREE)).toBe(edit);
      expect((await share.debt()).collisionPaths).toEqual(new Set());
    },
  );

  it("keeps an in-app save that never reached the disk", async () => {
    const share = await stoppedShare();
    await share.refresh();
    failFirstRewrite();
    await applyOwnedShareViewChange(
      { workspaceId: WORKSPACE, rootPath: share.rootDir, shareViewStore: () => share.store },
      { kind: "save", path: TWO, text: "my save", expectedContentHash: sha256("two-C") },
    ).catch(() => undefined);
    expect(await share.stored(TWO)).toBe("my save");
    // A crash there leaves the file from before the save.
    await writeFile(share.file(TWO), "two-C");

    // The engine serves a page again after a stop. It changes nothing, but the
    // page still names the file.
    unreadablePath = share.file(TWO);
    const changedPaths = [{ path: TWO, operation: "write" as const, contentKind: "text" as const }];
    await share.refresh({
      pull: async () => ({
        fetched: 1,
        applied: 0,
        skipped: 1,
        nextCursor: 0,
        refusalCount: 0,
        refusals: [],
        changedPaths,
        commitCursor: async () => undefined,
      }),
    });
    unreadablePath = null;

    await share.capture();
    expect(await share.stored(TWO)).toBe("my save");
    expect(await share.disk(TWO)).toBe("my save");
  });

  it("sends an edit to a file made in the app after it stopped", async () => {
    const share = await stoppedShare();
    await stopBeforeRecording(share);
    const path = "docs/mine.md";
    await applyOwnedShareViewChange(
      { workspaceId: WORKSPACE, rootPath: share.rootDir, shareViewStore: () => share.store },
      { kind: "create", path, initialText: "made in the app" },
    );
    await writeFile(share.file(path), "edited outside it");

    await share.refresh();
    expect(await share.stored(path)).toBe("edited outside it");
    expect((await share.debt()).collisionPaths).toEqual(new Set());
  });
});

describe("share-refresh records in .dohc/local", () => {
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

  it.skipIf(process.platform === "win32").each([
    [
      "writable by others",
      "dohc did not update these shared files because it can't trust .dohc/local/share-refresh/share-collision-record.json. It keeps a refresh from replacing your own files. Make it a file only you can change, then try again.",
    ],
    [
      "under a linked .dohc/local",
      "dohc did not update these shared files. This workspace's .dohc/local is a link. Put what it links to in its place, then try again.",
    ],
  ] as const)(
    "refuses a collision record %s, and keeps the person's file",
    async (kind, errorMessage) => {
      const view = await collidedView();
      const elsewhere = await createTestScratch("dohc-shared-view-records-elsewhere-");
      const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        view.relay.addWrite(view.path, "granter file two");
        await writeFile(view.collisionRecord, JSON.stringify({ shareId: SHARE_ID, paths: [] }));
        if (kind === "writable by others") await chmod(view.collisionRecord, 0o666);
        const moved =
          kind === "under a linked .dohc/local" ? join(view.rootDir, ".dohc", "local") : undefined;
        if (moved) {
          await rename(moved, join(elsewhere, "moved"));
          await symlink(join(elsewhere, "moved"), moved, "dir");
        }
        const elsewhereBefore = await readdir(elsewhere, { recursive: true });
        const logRequests = view.relay.logRequests;

        await expect(view.refresh()).resolves.toEqual({ ok: false, changedPaths: 0, errorMessage });
        expect(view.relay.logRequests).toBe(logRequests);
        expect(await readFile(join(view.rootDir, view.path), "utf8")).toBe("my own file");
        expect(await readdir(elsewhere, { recursive: true })).toEqual(elsewhereBefore);
        if (!moved) {
          expect(await readdir(recordsDir(view.rootDir))).toEqual(["share-collision-record.json"]);
        }
      } finally {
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

describe("incremental refresh and batched pending recovery", () => {
  it("skips store.readTextFile on unchanged tracked files, batches pending clears, and flushes cleared paths on partial failure", async () => {
    const rootDir = await createTestScratch("dohc-shared-view-batch-");
    const relay = new FakeShareRelay();
    const harness = daemonHarness(relay);
    const paths = ["docs/a.md", "docs/b.md", "docs/c.md", "docs/d.md"];
    for (const path of paths) relay.addWrite(path, `body of ${path}\n`);
    await refreshSharedViewOnce(harness, { rootDir, workspaceId: WORKSPACE, shareId: SHARE_ID });

    const baseStore = harness.openStore({ workspaceId: WORKSPACE, rootPath: rootDir });
    const origReadTextFile = baseStore.readTextFile.bind(baseStore);
    const readTextFileSpy = vi.spyOn(baseStore, "readTextFile");
    try {
      // Unchanged tracked-ordinary files match listTextFileMetadata sha256 without invoking store.readTextFile.
      const unchanged = await captureStandaloneShareViewRefresh({
        rootDir,
        workspaceId: WORKSPACE,
        store: baseStore,
        pinnedSelector: { paths: ["docs"], versionId: null, access: "view" },
        shareId: SHARE_ID,
        ended: false,
      });
      expect(unchanged).toMatchObject({
        ok: true,
        captured: { capturedPaths: 0, repairedPaths: 0 },
      });
      expect(readTextFileSpy).not.toHaveBeenCalled();

      // Mark all 4 paths pending (docs/d.md count 2) and verify markers stay untouched until the single batch flush.
      const recDir = join(rootDir, ".dohc", "local", "share-refresh");
      const pendingFile = join(recDir, "pending-materialization.json");
      await mkdir(recDir, { recursive: true, mode: 0o700 });
      await chmod(recDir, 0o700);
      await writeFile(
        pendingFile,
        JSON.stringify({
          counts: { "docs/a.md": 1, "docs/b.md": 1, "docs/c.md": 1, "docs/d.md": 2 },
        }),
        { mode: 0o600 },
      );

      let pendingKeysSeenMidPass: string[] | null = null;
      readTextFileSpy.mockImplementation(async (input) => {
        if (input.path === "docs/d.md") {
          const mid = JSON.parse(await readFile(pendingFile, "utf8")) as {
            counts: Record<string, number>;
          };
          pendingKeysSeenMidPass = Object.keys(mid.counts).sort();
        }
        return origReadTextFile(input);
      });

      const recovered = await captureStandaloneShareViewRefresh({
        rootDir,
        workspaceId: WORKSPACE,
        store: baseStore,
        pinnedSelector: { paths: ["docs"], versionId: null, access: "view" },
        shareId: SHARE_ID,
        ended: false,
      });
      expect(recovered).toMatchObject({ ok: true, captured: { repairedPaths: 4 } });
      // During processing of the 4th path, none of the earlier 3 paths had been rewritten yet (single batch).
      expect(pendingKeysSeenMidPass).toEqual(paths);
      // A verified path owes nothing, however many attempts counted it.
      await expect(readFile(pendingFile)).rejects.toMatchObject({ code: "ENOENT" });

      // Partial failure: fail on docs/c.md and verify docs/a.md and docs/b.md are flushed in catch.
      await writeFile(
        pendingFile,
        JSON.stringify({ counts: Object.fromEntries(paths.map((p) => [p, 1])) }),
        { mode: 0o600 },
      );
      readTextFileSpy.mockImplementation(async (input) => {
        if (input.path === "docs/c.md") throw new Error("injected read failure");
        return origReadTextFile(input);
      });
      const partial = await captureStandaloneShareViewRefresh({
        rootDir,
        workspaceId: WORKSPACE,
        store: baseStore,
        pinnedSelector: { paths: ["docs"], versionId: null, access: "view" },
        shareId: SHARE_ID,
        ended: false,
      });
      expect(partial).toMatchObject({
        ok: false,
        changedPaths: 2,
        errorMessage: expect.stringMatching(/injected read failure/),
      });
      const afterPartial = JSON.parse(await readFile(pendingFile, "utf8")) as {
        counts: Record<string, number>;
      };
      expect(afterPartial.counts).toEqual({ "docs/c.md": 1, "docs/d.md": 1 });
    } finally {
      readTextFileSpy.mockRestore();
      await baseStore.close();
    }
  });
});
