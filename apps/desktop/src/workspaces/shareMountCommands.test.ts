import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ShareUnavailableError } from "@dohc/workspace-contracts/relay";
import { withExclusiveWorkspaceOperation, type WorkspaceOperationLease } from "./workspaceAssets";
import {
  createShareViewFiles,
  type PreparedShareViewFilesMount,
  type ShareViewFiles,
} from "./shareViewFiles";
import type { ShareViewFilesOwnerCapability } from "./shareViewFilesOwner";
import type { ShareMountRecord } from "./registryStore";
import { createTestScratch } from "./testTemp";
import { readLocalStateFrom } from "./workspaceLocalState";
import { createShareMountCommands, type ShareMountCommandDependencies } from "./shareMountCommands";

const WORKSPACE = { workspaceId: "workspace-one", rootPath: "C:/workspace-one" };
const SHARE_ID = "11111111-1111-4111-8111-111111111111";
const SHARE_CODE = `dohc-share:${SHARE_ID}:https://relay.example`;
const SELECTOR = {
  paths: ["docs"],
  versionId: null,
  access: "view" as const,
};
const LEASE = {} as WorkspaceOperationLease;
const assertCurrent = () => undefined;

it("never stores a received pin when credentials change during share metadata lookup", async () => {
  const h = harness();
  let generation = 1;
  h.dependencies.currentCredentialGeneration = () => generation;
  h.dependencies.fetchInfo = async () => {
    generation += 1;
    return {
      granterEmail: null,
      selector: SELECTOR,
      receivedIdentity: {
        receivedSource: "share-source:v1:" + "a".repeat(64),
        grantId: "grant",
        generation: 1,
      },
    };
  };
  await expect(
    h.commands.mount({ workspace: WORKSPACE, shareCode: SHARE_CODE, assertCurrent }),
  ).rejects.toThrow("The server session changed.");
  expect(h.mounts).toEqual([]);
  expect(h.events).not.toContain("lease:start");
});

const LIVE_OWNER_COMPLETE = Symbol("live owner complete");

async function withLiveMountOwner<T>(
  target: PreparedShareViewFilesMount,
  run: (owner: ShareViewFilesOwnerCapability) => Promise<T>,
): Promise<T> {
  let settled: { ok: true; value: T } | { ok: false; error: unknown } | undefined;
  const files = createShareViewFiles({
    signedInAccount: { settle: async () => undefined, current: () => null },
    resolveTarget: () => null,
    openStore: () => {
      throw new Error("Live owner test reached the store.");
    },
    resolveRelay: async () => null,
    pull: async () => {
      throw new Error("Live owner test reached relay pull.");
    },
    recordRefusals: async () => undefined,
    updateUnsavedPaths: async () => undefined,
    markEnded: async () => undefined,
    retireTarget: async () => undefined,
    assertProjectionRoot: async () => undefined,
    createMount: async (owner) => {
      try {
        settled = { ok: true, value: await run(owner) };
      } catch (error) {
        settled = { ok: false, error };
      }
      throw LIVE_OWNER_COMPLETE;
    },
    removeMount: async () => ({ folderLeft: false }),
  });

  try {
    await withExclusiveWorkspaceOperation(target.schedulingRootPath, (_changed, lease) =>
      files.mount(lease, target),
    );
    throw new Error("Live owner test did not stop after admission.");
  } catch (error) {
    if (error !== LIVE_OWNER_COMPLETE) throw error;
  }
  if (settled === undefined) {
    throw new Error("Live owner test did not invoke its operation.");
  }
  if (!settled.ok) throw settled.error;
  return settled.value;
}

function preparedTarget(
  overrides: Partial<PreparedShareViewFilesMount> = {},
): PreparedShareViewFilesMount {
  return {
    kind: "mount",
    workspaceId: WORKSPACE.workspaceId,
    storeWorkspaceId: "mount-store",
    schedulingRootPath: WORKSPACE.rootPath,
    rootPath: `${WORKSPACE.rootPath}/shared-with-me/alex`,
    shareId: SHARE_ID,
    mountLabel: "alex",
    granterEmail: "alex@example.com",
    relayUrl: "https://relay.example",
    recipientEmail: null,
    grantedSelector: SELECTOR,
    ended: false,
    ...overrides,
  };
}

const CROSS_TARGET_CASES: ReadonlyArray<readonly [string, Partial<PreparedShareViewFilesMount>]> = [
  ["workspaceId", { workspaceId: "workspace-two" }],
  ["storeWorkspaceId", { storeWorkspaceId: "mount-store-two" }],
  ["shareId", { shareId: "22222222-2222-4222-8222-222222222222" }],
  ["mountLabel", { mountLabel: "blair" }],
  ["schedulingRootPath", { schedulingRootPath: "C:/workspace-two" }],
  ["rootPath", { rootPath: "C:/workspace-two/shared-with-me/blair" }],
];

function harness() {
  const events: string[] = [];
  let mounts: ShareMountRecord[] = [];
  let filesLifecycle: ReturnType<typeof createShareMountCommands>["filesLifecycle"] | undefined;
  let mountFailure: unknown;
  let removeOutcome: { folderLeft: boolean; error?: unknown } = {
    folderLeft: false,
  };

  const files: ShareViewFiles = {
    lookup: vi.fn(async () => ({ files: [], folders: [] })),
    linksEdges: vi.fn(async () => ({
      versionId: "main",
      files: [],
      entries: [],
      unchecked: [],
      complete: true,
      indexBuilding: false,
      mountsCovered: true,
      nextCursor: null,
    })),
    linksIn: vi.fn(async () => null),
    linksResolve: vi.fn(async () => ({ versionId: "main", results: [], mountsCovered: true })),
    narrow: vi.fn(async () => undefined),
    end: vi.fn(async () => undefined),
    mount: vi.fn(async (_lease, target: PreparedShareViewFilesMount) => {
      events.push("files:mount");
      await withLiveMountOwner(target, (owner) => filesLifecycle!.createMount(owner, target));
      if (mountFailure !== undefined) throw mountFailure;
      return {
        status: "updated",
        changedPaths: 2,
      } as Awaited<ReturnType<ShareViewFiles["mount"]>>;
    }),
    reconcile: vi.fn(async () => {
      events.push("files:reconcile");
      return {
        kind: "refresh",
        outcome: { status: "unchanged", changedPaths: 0 },
      } as Awaited<ReturnType<ShareViewFiles["reconcile"]>>;
    }),
    unmount: vi.fn(async (_lease, target) => {
      events.push("files:unmount");
      const mount = mounts.find((candidate) => candidate.shareId === target.shareId)!;
      const active = preparedTarget({
        shareId: mount.shareId,
        mountLabel: mount.label,
        rootPath: `${WORKSPACE.rootPath}/shared-with-me/${mount.label}`,
        granterEmail: mount.granterEmail,
        relayUrl: mount.relayUrl,
        recipientEmail: mount.recipientEmail ?? null,
        grantedSelector: mount.grantedSelector,
        ended: mount.ended === true,
      });
      return withLiveMountOwner(active, (owner) => filesLifecycle!.removeMount(owner, active));
    }),
    change: vi.fn(),
    read: vi.fn(),
    list: vi.fn(),
    projectionStatus: vi.fn(),
  };

  const dependencies: ShareMountCommandDependencies<{ id: string }> = {
    readMounts: () => mounts,
    updateMounts: async (_workspaceId, update) => {
      const next = update(mounts);
      events.push(`registry:${next.length}`);
      mounts = [...next];
    },
    currentCredentialGeneration: () => 0,
    loadCredentials: async () => {
      events.push("credentials");
      return {
        relayUrl: "https://relay.example/",
        token: "token",
        email: "recipient@example.com",
      };
    },
    fetchInfo: async () => {
      events.push("preflight");
      return { granterEmail: "alex@example.com", selector: SELECTOR };
    },
    listDirectory: async () => {
      events.push("disk:names");
      return [];
    },
    withWorkspaceOperation: async (_rootPath, run) => {
      events.push("lease:start");
      const result = await run(LEASE);
      events.push("lease:end");
      return result;
    },
    files: () => files,
    projectionFor: () => ({
      create: async () => {
        events.push("projection:create");
      },
      remove: async () => {
        events.push("projection:remove");
        return removeOutcome;
      },
    }),
    closeRelayWorkspace: async () => {
      events.push("relay:close");
    },
    workspaceSummary: (workspaceId) => {
      events.push("summary");
      return { id: workspaceId };
    },
    refreshNativeWorkspaceSurfaces: () => events.push("native"),
    // The event name carries the scope so every pinned sequence also proves
    // the notify named the HOST workspace, not another one or none.
    notifyRenderer: ({ workspaceId }) => events.push(`notify:${workspaceId}`),
    logError: (_message, _error) => events.push("log"),
  };
  const commands = createShareMountCommands(dependencies);
  filesLifecycle = commands.filesLifecycle;
  return {
    commands,
    dependencies,
    events,
    files,
    get mounts() {
      return mounts;
    },
    set mounts(next: unknown[]) {
      mounts = next as ShareMountRecord[];
    },
    set mountFailure(error: unknown) {
      mountFailure = error;
    },
    set removeOutcome(next: { folderLeft: boolean; error?: unknown }) {
      removeOutcome = next;
    },
  };
}

describe("share mount commands", () => {
  it("fails closed before relay access for invalid or cross-relay share codes", async () => {
    const invalid = harness();
    await expect(
      invalid.commands.mount({
        workspace: WORKSPACE,
        shareCode: "not-a-code",
        assertCurrent,
      }),
    ).rejects.toThrow("doesn't look like a share code");
    expect(invalid.events).toEqual([]);

    const mismatch = harness();
    mismatch.dependencies.loadCredentials = async () => ({
      relayUrl: "https://other.example",
      token: "token",
      email: null,
    });
    const commands = createShareMountCommands(mismatch.dependencies);
    await expect(
      commands.mount({ workspace: WORKSPACE, shareCode: SHARE_CODE, assertCurrent }),
    ).rejects.toThrow("different server");
    expect(mismatch.events).toEqual([]);
  });

  it("refuses a chat-only grant before any local mount work", async () => {
    const h = harness();
    h.dependencies.fetchInfo = async () => {
      h.events.push("preflight");
      return { granterEmail: "alex@example.com", selector: null };
    };
    const commands = createShareMountCommands(h.dependencies);

    await expect(
      commands.mount({ workspace: WORKSPACE, shareCode: SHARE_CODE, assertCurrent }),
    ).rejects.toThrow("shared group");
    expect(h.events).toEqual(["credentials", "preflight"]);
  });

  it("does not let relay-close failure skip owner-gated removal or the tombstone", async () => {
    const h = harness();
    h.mounts = [
      {
        shareId: SHARE_ID,
        label: "alex",
        granterEmail: null,
        relayUrl: "https://relay.example",
        recipientEmail: null,
        grantedSelector: SELECTOR,
      },
    ];
    h.dependencies.closeRelayWorkspace = async () => {
      h.events.push("relay:close");
      throw new Error("close failed");
    };
    h.dependencies.logError = () => {
      h.events.push("log");
      throw new Error("logger failed");
    };
    const commands = createShareMountCommands(h.dependencies);

    const target = preparedTarget({ granterEmail: null });
    const result = await withLiveMountOwner(target, (owner) =>
      commands.filesLifecycle.removeMount(owner, target),
    );

    expect(result).toEqual({ folderLeft: false });
    expect(h.mounts).toEqual([]);
    expect(h.events).toEqual(["relay:close", "log", "projection:remove", "registry:0"]);
  });

  it.each(CROSS_TARGET_CASES)(
    "rejects createMount when a live owner belongs to another %s",
    async (_field, overrides) => {
      const h = harness();
      const ownerTarget = preparedTarget();
      const otherTarget = preparedTarget(overrides);

      await expect(
        withLiveMountOwner(ownerTarget, (owner) =>
          h.commands.filesLifecycle.createMount(owner, otherTarget),
        ),
      ).rejects.toThrow("belongs to another target");
      expect(h.events).toEqual([]);
      expect(h.mounts).toEqual([]);
    },
  );
});

it("reconciles a revoked mount even when missing-pin detail lookup returns 404", async () => {
  const h = harness();
  h.dependencies.loadCredentials = async () => ({
    relayUrl: "https://relay.example",
    token: "token",
    userId: "recipient",
  });
  h.mounts = [
    {
      shareId: SHARE_ID,
      label: "alex",
      granterEmail: null,
      relayUrl: "https://relay.example",
      recipientUserId: "recipient",
      grantedSelector: SELECTOR,
    },
  ];
  h.dependencies.fetchInfo = vi.fn(async () => {
    throw new ShareUnavailableError();
  });
  const markEnded = vi.fn(async () =>
    h.dependencies.updateMounts(WORKSPACE.workspaceId, (rows) =>
      rows.map((row) => ({ ...row, ended: true })),
    ),
  );
  // The engine has opened the mount's store, so its refresh can say a pull is in flight.
  const mountRoot = await createTestScratch("share-mount-commands-");
  await mkdir(join(mountRoot, ".dohc", "local"), { recursive: true });
  const opened = { localStateReady: true };
  readLocalStateFrom({
    currentBinding: () => opened,
    localStateOpenAt: async () => ({ current: () => true }),
  });
  const files = createShareViewFiles({
    signedInAccount: { settle: async () => undefined, current: () => null },
    resolveTarget: () => preparedTarget({ rootPath: mountRoot }),
    openStore: () =>
      ({
        ensureMainVersion: async () => ({ id: "main" }),
        listTextFileMetadata: async () => [],
      }) as unknown as import("./shareViewFiles").ShareViewFilesStore,
    resolveRelay: async () => ({ baseUrl: "https://relay.example", token: "token" }),
    pull: async () => {
      throw new ShareUnavailableError();
    },
    recordRefusals: async () => undefined,
    updateUnsavedPaths: async () => undefined,
    markEnded,
    retireTarget: async () => undefined,
    assertProjectionRoot: async () => undefined,
    createMount: async () => undefined,
    removeMount: async () => ({ folderLeft: false }),
  });
  h.dependencies.files = () => files;
  h.dependencies.withWorkspaceOperation = (_root, run) =>
    withExclusiveWorkspaceOperation(WORKSPACE.rootPath, (_changed, lease) => run(lease));
  const result = await h.commands.refresh({ workspace: WORKSPACE, assertCurrent });
  expect(markEnded).toHaveBeenCalledOnce();
  expect((h.mounts[0] as ShareMountRecord).ended).toBe(true);
  expect(result.results[0].status).toBe("ended");
});
