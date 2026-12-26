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
import { unusedReconcilePorts } from "../testing/unusedReconcilePorts";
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

let failRenameToPathOnce: { path: string; error: Error } | null = null;
let beforeOpen: ((path: string) => Promise<void>) | null = null;
let beforeWriteFile: ((path: string) => Promise<void>) | null = null;
let unreadablePath: string | null = null;
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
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
// once its `.dohc/local` exists, as the loopback's open leaves it.
const OPENED = { localStateReady: true };

function recordsDir(rootDir: string): string {
  return join(rootDir, ".dohc", "local", "share-refresh");
}

beforeEach(() => {
  readLocalStateFrom({
    currentBinding: () => OPENED,
    localStateOpenAt: async () => ({ current: () => true }),
  });
  harnesses = [];
});

afterEach(async () => {
  failRenameToPathOnce = null;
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
        ? { paths: [], versionId: "main", access: "edit" }
        : scope.grantedSelector,
    ended: scope.ended ?? false,
  };
  const files = createShareViewFiles({
    ...unusedReconcilePorts,
    resolveTarget: () => resolved,
    openStore: () => scope.shareViewStore(),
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
  it.each([
    { access: "view", ended: false },
    { access: "edit", ended: false },
    { access: "edit", ended: true },
    { access: "damaged", ended: false },
  ])(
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

  async function dropIntoDocs(build: (sourceRoot: string) => Promise<string[]>) {
    const rootDir = await createTestScratch("dohc-shared-view-desktop-");
    const sourceRoot = await createTestScratch("dohc-shared-view-desktop-");
    const absolutePaths = await build(sourceRoot);
    const relay = new FakeShareRelay();
    const harness = daemonHarness(relay);
    relay.addWrite("docs/seed.md", "seed");
    await refreshSharedViewOnce(harness, { rootDir, workspaceId: WORKSPACE, shareId: SHARE_ID });
    const store = harness.openStore({ workspaceId: WORKSPACE, rootPath: rootDir });
    const importing = applyShareViewFileImport({
      workspaceId: WORKSPACE,
      rootPath: rootDir,
      shareViewStore: () => store,
      absolutePaths,
      screenAgainstRoots: [rootDir],
      targetDir: "docs",
    });
    const storePaths = async () => {
      const main = await store.ensureMainVersion({ workspaceId: WORKSPACE });
      const files = await store.listTextFileMetadata({
        workspaceId: WORKSPACE,
        versionId: main.id,
      });
      return files.map((file) => file.path).sort();
    };
    return { importing, storePaths, close: () => store.close() };
  }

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

  it.each([
    ["a removed grant", 404, { code: "share_access_removed" }, "ended"],
    ["a 404 that is not the server's", 404, {}, "fails"],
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

  // A save the recipient put at the path while the rewrite was staged is
  // theirs: a failed rewrite must leave it.
  it("keeps a save made while a failed rewrite was staged", async () => {
    const rootDir = await createTestScratch("dohc-shared-view-desktop-");
    const relay = new FakeShareRelay();
    const harness = daemonHarness(relay);
    const file = join(rootDir, "docs", "a.md");
    relay.addWrite("docs/a.md", "first body");
    await refreshSharedViewOnce(harness, { rootDir, workspaceId: WORKSPACE, shareId: SHARE_ID });

    beforeWriteFile = async (written) => {
      if (!written.includes(".dohc-write-")) return;
      beforeWriteFile = null;
      await writeFile(file, "recipient save");
      throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    };
    relay.addWrite("docs/a.md", "second body");
    await expect(
      refreshSharedViewOnce(harness, { rootDir, workspaceId: WORKSPACE, shareId: SHARE_ID }),
    ).rejects.toMatchObject({ code: "ENOSPC" });

    expect(await readFile(file, "utf8")).toBe("recipient save");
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

  async function stoppedShare() {
    const rootDir = await createTestScratch("dohc-shared-view-stopped-");
    const relay = new FakeShareRelay();
    const harness = daemonHarness(relay);
    const target = { workspaceId: WORKSPACE, rootPath: rootDir };
    const store = harness.openStore(target);
    const input = {
      rootDir,
      workspaceId: WORKSPACE,
      store,
      pinnedSelector: { ...PINNED_SELECTOR, access: "edit" as const },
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
    const events: string[] = [];
    const outcome = await share.refresh({
      pull: (request) =>
        share.pull({
          ...request,
          recordChangedPaths: async (paths) => {
            events.push("changed");
            await request.recordChangedPaths?.(paths);
          },
          recordCollisions: async (paths) => {
            events.push("collisions");
            await request.recordCollisions?.(paths);
          },
        }),
    });
    expect(outcome).toMatchObject({ ok: false });
    expect(events).toEqual(["changed"]);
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

  it("keeps the owner's newer writes when it stops before recording what the pull changed", async () => {
    const share = await stoppedShare();
    await stopBeforeRecording(share);
    expect(await share.disk(TWO)).toBe("two-A");

    await refreshKeepingTwo(share);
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

  it("keeps an edit when only the marker is left", async () => {
    const share = await stoppedShare();
    await stopBeforeRecording(share);
    await writeFile(share.file(TWO), "my edit");

    await refreshKeepingTwo(share);
    await expectHeld(share, TWO, "my edit");
  });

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

  it("sends an edit to a file the owner left alone", async () => {
    const share = await stoppedShare();
    await stopBeforeRecording(share);
    await writeFile(share.file(THREE), "my edit");

    await share.refresh();
    expect(await share.stored(THREE)).toBe("my edit");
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

  it("keeps the recipient's own file at a new path", async () => {
    const share = await stoppedShare();
    const path = "docs/new.md";
    await writeFile(share.file(path), "my own file");
    share.relay.addWrite(path, "the owner's file");
    failRenameToPathOnce = { path: share.record(PENDING), error: new Error("stopped") };
    await share.refresh();

    for (let pass = 0; pass < 3; pass += 1) await share.refresh();
    expect(await share.stored(path)).toBe("the owner's file");
    await expectHeld(share, path, "my own file");
  });

  // A damaged record can't tell an old copy from an edit. dohc keeps the file
  // and sends nothing.
  it("sends nothing on the word of a damaged pending record", async () => {
    const share = await stoppedShare();
    await stopBeforeRecording(share);
    await unlink(share.record(MARKER));
    await writeFile(share.record(PENDING), "{", { mode: 0o600 });

    await refreshKeepingTwo(share);
    await expectHeld(share, TWO, "two-A");
    expect(await share.disk(ONE)).toBe("one-B");
  });

  // Access can narrow after a refresh stops. Every file is then kept until
  // its edits are saved.
  it("keeps the owner's newer write over an edit when access narrows", async () => {
    const share = await stoppedShare();
    await stopBeforeRecording(share);
    await writeFile(share.file(TWO), "my edit");

    await share.refresh({ preservedPaths: null });
    expect(await share.stored(TWO)).toBe("two-C");
    expect(await share.disk(TWO)).toBe("my edit");
  });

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
    const refresh = () =>
      withShareViewRefreshLifecycleLock(rootDir, async () => {
        const captured = await captureStandaloneShareViewRefresh({
          rootDir,
          workspaceId: WORKSPACE,
          store,
          pinnedSelector: PINNED_SELECTOR,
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
          pull: harness.pullFor(target),
          pinnedSelector: PINNED_SELECTOR,
          recordRefusals: async () => undefined,
          captured: captured.captured,
        });
      });
    await expect(refresh()).resolves.toMatchObject({
      ok: true,
      unjournalablePaths: [{ path, reason: "local-collision" }],
    });
    const collisionRecord = join(recordsDir(rootDir), "share-collision-record.json");
    return { rootDir, relay, store, path, refresh, collisionRecord };
  }

  it.skipIf(process.platform === "win32")(
    "refuses a collision record writable by others, and keeps the person's file",
    async () => {
      const view = await collidedView();
      const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        view.relay.addWrite(view.path, "granter file two");
        await writeFile(view.collisionRecord, JSON.stringify({ shareId: SHARE_ID, paths: [] }));
        await chmod(view.collisionRecord, 0o666);
        const logRequests = view.relay.logRequests;

        await expect(view.refresh()).resolves.toEqual({
          ok: false,
          changedPaths: 0,
          errorMessage:
            "dohc did not update these shared files because it can't trust .dohc/local/share-refresh/share-collision-record.json. It keeps a refresh from replacing your own files. Make it a file only you can change, then try again.",
        });
        expect(view.relay.logRequests).toBe(logRequests);
        expect(await readFile(join(view.rootDir, view.path), "utf8")).toBe("my own file");
        expect(await readdir(recordsDir(view.rootDir))).toEqual(["share-collision-record.json"]);
      } finally {
        errorLog.mockRestore();
        await view.store.close();
      }
    },
  );
});

describe("shareViewIdentitySelector", () => {
  const EDIT = { paths: ["docs"], versionId: null, access: "edit" };

  it("never enrols a View or Comment share outside the proposal lane", () => {
    for (const access of ["view", "comment"] as const) {
      expect(
        shareViewIdentitySelector({
          shareView: { grantedSelector: { ...EDIT, access }, relayUrl: "https://relay.example" },
          relayUrl: "https://relay.example",
          relayUrlsMatch: (left, right) => left === right,
        }),
      ).toBeNull();
    }
  });
});
