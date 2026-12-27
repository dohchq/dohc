import { lstat, mkdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { unusedReconcilePorts } from "../testing/unusedReconcilePorts";
import { afterEach } from "vitest";
import type {
  EngineDaemonLifecycle,
  EngineWorkspaceSessions,
} from "@dohc/workspace-engine-client/daemon";
import { requireEngineBinaryOrSkip } from "../testing/engineBinary";
import {
  createRealDaemonLifecycle,
  createRealDaemonWorkspaceSessions,
  REAL_DAEMON_DEADLINE_MS,
} from "../testing/realDaemonWorkspaceSessions";
import {
  EngineRelayClient,
  RelayConfiguredDaemonClientSource,
  RelayTransportRouteGuard,
} from "./engineRelayClient";
import { createReceivedShareEngineAccess } from "./receivedShareEngineAccess";
import {
  createCaptureLiveStores,
  type CaptureVersionedTextStore,
} from "./workspaceEngineCaptureLiveStore";
import { createTestScratch } from "./testTemp";
import { readLocalStateFrom } from "./workspaceLocalState";
import {
  createShareViewFiles,
  type ResolvedShareViewFilesTarget,
  type ShareViewAccount,
  type ShareViewFileChange,
  type ShareViewFileChangeValue,
} from "./shareViewFiles";
import {
  withStaleSensitiveWorkspaceOperation,
  type WorkspaceTextWriteResult,
} from "./workspaceAssets";

// A recipient can propose an edit once it reaches both the engine store and the replication log.
export const engine = requireEngineBinaryOrSkip();
export const SHARE_ID = "share-e2e";

const requireModule = createRequire(import.meta.url);

export interface Harness {
  workspaceId: string;
  rootPath: string;
  store: CaptureVersionedTextStore;
}

const lifecycles: EngineDaemonLifecycle[] = [];
const sessionSets: EngineWorkspaceSessions[] = [];
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    sessionSets.splice(0).map((sessions) => sessions.closeAll().catch(() => undefined)),
  );
  await Promise.all(
    lifecycles.splice(0).map((lifecycle) => lifecycle.stop().catch(() => undefined)),
  );
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/**
 * A real daemon, a real engine store, and — for a share view — the sync
 * identity its journal needs. `workspace_journals_file_moments_in_tx` journals
 * a file moment only for a workspace that replicates, and for a share view the
 * `share_view_file_lane` row recorded here is what makes that true.
 */
export async function harness(prefix: string): Promise<Harness> {
  const rootPath = await createTestScratch(prefix);
  roots.push(rootPath);
  const workspaceId = `${prefix}${process.pid}-${Date.now()}`;
  const lifecycle = createRealDaemonLifecycle({
    command: engine.require(),
  });
  lifecycles.push(lifecycle);
  await lifecycle.start();
  const routes = new RelayTransportRouteGuard();
  const sessions = createRealDaemonWorkspaceSessions(
    new RelayConfiguredDaemonClientSource(lifecycle, routes),
  );
  sessionSets.push(sessions);
  // Writers of `.dohc/local` ask the engine's open, as the desktop's do.
  readLocalStateFrom(sessions);
  const receivedShareLocation = { engineWorkspaceId: workspaceId, rootPath };
  const relayClient = new EngineRelayClient({
    sessions,
    routes,
    allowInsecureLoopbackForTests: true,
    requestDeadlineMs: REAL_DAEMON_DEADLINE_MS,
  });
  const receivedShareEngine = createReceivedShareEngineAccess({
    sessions: () => sessions,
    createStores: createCaptureLiveStores,
    relayClient: () => relayClient,
  });
  // Recording the identity is local. The daemon needs a relay configured but never contacts it.
  const client = receivedShareEngine.relayFor({
    ...receivedShareLocation,
    relay: { baseUrl: "http://127.0.0.1:9", token: "share-view-test-token" },
  });
  await client.recordShareViewIdentity({
    grantedSelector: { paths: ["docs"], versionId: null, access: "edit" },
  });
  return { workspaceId, rootPath, store: receivedShareEngine.storeFor(receivedShareLocation) };
}

/**
 * Writes this person's local work to the store and disk. The next push can send it.
 * A case that needs files the share already has pushes them once first.
 */
export async function seedSharedFiles(
  harnessed: Harness,
  files: readonly { path: string; text: string }[],
): Promise<void> {
  const main = await harnessed.store.ensureMainVersion({
    workspaceId: harnessed.workspaceId,
  });
  for (const file of files) {
    await harnessed.store.writeTextFile({
      workspaceId: harnessed.workspaceId,
      versionId: main.id,
      path: file.path,
      text: file.text,
      metadata: { origin: "sync" },
    });
    await mkdir(dirname(join(harnessed.rootPath, file.path)), {
      recursive: true,
    });
    await writeFile(join(harnessed.rootPath, file.path), file.text, "utf8");
  }
}

export function scope(harnessed: Harness) {
  return {
    workspaceId: harnessed.workspaceId,
    rootPath: harnessed.rootPath,
    shareViewStore: () => harnessed.store,
  };
}

export const JOINED_RELAY_URL = "https://relay.example";

export function shareViewFilesOwner(
  harnessed: Pick<Harness, "workspaceId" | "rootPath">,
  store: CaptureVersionedTextStore,
  signedIn?: { account: () => ShareViewAccount | null },
  pin: Pick<Partial<ResolvedShareViewFilesTarget>, "grantedSelector" | "relayUrl"> = {},
) {
  const requested = {
    kind: "standalone" as const,
    workspaceId: harnessed.workspaceId,
  };
  const resolved: ResolvedShareViewFilesTarget = {
    ...requested,
    storeWorkspaceId: harnessed.workspaceId,
    schedulingRootPath: harnessed.rootPath,
    rootPath: harnessed.rootPath,
    shareId: SHARE_ID,
    recipientUserId: "recipient-a",
    granterEmail: "granter@example.com",
    grantedSelector: { paths: ["docs"], versionId: null, access: "edit" as const },
    relayUrl: JOINED_RELAY_URL,
    ended: false,
    ...pin,
  };
  return {
    requested,
    files: createShareViewFiles({
      ...unusedReconcilePorts,
      signedInAccount: {
        settle: async () => undefined,
        current: signedIn?.account ?? (() => null),
      },
      resolveTarget: (candidate) =>
        candidate.kind === requested.kind && candidate.workspaceId === requested.workspaceId
          ? resolved
          : null,
      openStore: () => store,
      updateUnsavedPaths: async () => {
        throw new Error("Mounted shares have no unsaved paths");
      },
    }),
  };
}

export async function settleShareViewThroughOwner(
  harnessed: Pick<Harness, "workspaceId" | "rootPath">,
  store: CaptureVersionedTextStore,
) {
  const owner = shareViewFilesOwner(harnessed, store);
  const outcome = await withStaleSensitiveWorkspaceOperation(harnessed.rootPath, (lease) =>
    owner.files.reconcile(lease, owner.requested, "settle"),
  );
  if (outcome.kind !== "settle") {
    throw new Error("Share-view settlement returned another operation kind.");
  }
  const { kind: _kind, ...captured } = outcome;
  return captured;
}

async function applyOwnedShareViewChange(
  input: ReturnType<typeof scope>,
  change: ShareViewFileChange,
): Promise<ShareViewFileChangeValue> {
  const owner = shareViewFilesOwner(input, input.shareViewStore());
  const outcome = await withStaleSensitiveWorkspaceOperation(input.rootPath, (lease) =>
    owner.files.change(lease, owner.requested, change),
  );
  if (outcome.status !== "committed") throw new Error(outcome.message);
  return outcome.value;
}

export function applyShareViewTextWrite(
  input: ReturnType<typeof scope> & {
    relativePath: string;
    text: string;
    expectedContentHash: string;
  },
) {
  return applyOwnedShareViewChange(input, {
    kind: "save",
    path: input.relativePath,
    text: input.text,
    expectedContentHash: input.expectedContentHash,
  }) as Promise<WorkspaceTextWriteResult>;
}

export function applyShareViewPathMove(
  input: ReturnType<typeof scope> & { fromPath: string; toPath: string },
) {
  return applyOwnedShareViewChange(input, {
    kind: "move",
    fromPath: input.fromPath,
    toPath: input.toPath,
  }) as Promise<string>;
}

export function applyShareViewPathDelete(
  input: ReturnType<typeof scope> & { relativePath: string },
) {
  return applyOwnedShareViewChange(input, {
    kind: "delete",
    path: input.relativePath,
  }) as Promise<{ trashed: boolean }>;
}

export async function storePaths(harnessed: Harness): Promise<string[]> {
  const main = await harnessed.store.ensureMainVersion({
    workspaceId: harnessed.workspaceId,
  });
  const files = await harnessed.store.listTextFileMetadata({
    workspaceId: harnessed.workspaceId,
    versionId: main.id,
  });
  return files.map((file) => file.path).sort();
}

// `replication_log` is what `push_share_ops` scans, so counting its rows is
// the difference between "the engine has the change" and "the recipient can
// send it".
export function replicationLogRows(rootPath: string): number {
  const { DatabaseSync } = requireModule("node:sqlite") as {
    DatabaseSync: new (
      path: string,
      options?: { readOnly?: boolean },
    ) => {
      prepare(sql: string): { get(): Record<string, unknown> | undefined };
      close(): void;
    };
  };
  const database = new DatabaseSync(join(rootPath, ".dohc", "engine", "engine.db"), {
    readOnly: true,
  });
  try {
    const row = database.prepare("SELECT COUNT(*) AS rows FROM replication_log").get();
    return Number(row?.rows ?? 0);
  } finally {
    database.close();
  }
}

// `lstat`, not a read: a directory answers a read with EISDIR, so a read-based
// probe reports every existing folder as absent, and a test asserting a
// folder is gone then passes whether or not it is.
export async function exists(path: string): Promise<boolean> {
  return lstat(path).then(
    () => true,
    () => false,
  );
}
