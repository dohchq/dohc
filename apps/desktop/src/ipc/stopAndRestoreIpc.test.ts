import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestScratch } from "../workspaces/testTemp";
import { type WorkspaceEngineCapture } from "../workspaces/workspaceEngineCapture";
import type { VersionedTextMoment } from "@dohc/workspace-contracts/engine";
import {
  CollectionAutomations,
  type KeptAutomationField,
} from "@dohc/automation-executor/collection-automations";
import { CHANNELS } from "./channels";
import { registerStopAndRestoreIpc, watchReleaseOutsideFile } from "./stopAndRestoreIpc";
import { stopAndRestoreRecoveryOperations } from "./bridgeContract";
import {
  createAutomationRunStore,
  type PendingRestore,
} from "@dohc/automation-executor/automation-run-store";
import {
  preparedAutomationStoreFolder,
  readersTrustLocalState,
} from "../testing/preparedLocalState";
import {
  LiveDocumentMutationError,
  LivePageOwnedError,
  RestorePolicyRefusalError,
  type RestoreOutcome,
  type WorkspaceEngineMomentDetail,
} from "../workspaces/workspaceEngineCapture";
import { SyncedDeletionRevivalError } from "../workspaces/syncedDeletionRefusal";
import { RESTORE_REFUSAL_WORDS, sharedLiveRestoreDetail } from "./errorWords";
import type { LocalPersonAuthor } from "../workspaces/desktopRecordEdits";

// The run store reads `.dohc/local` as the engine's open leaves it.
beforeEach(() => readersTrustLocalState());

const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111";
type Pass = {
  undone: number;
  left: number;
  reverted: number;
  missing: number;
  keptFields: KeptAutomationField[];
  otherKept: number;
  errorMessage: string | null;
};
const NOTHING: Pass = {
  undone: 0,
  left: 0,
  reverted: 0,
  missing: 0,
  keptFields: [],
  otherKept: 0,
  errorMessage: null,
};
const SCHEMA = "trip/packing/collection.yaml";
const OWNER: LocalPersonAuthor = { kind: "human", humanId: "user_owner" };

function grant(overrides: Record<string, unknown>) {
  return {
    shareId: "share-1",
    workspaceId: WORKSPACE_ID,
    grantId: "grant-edit",
    recipientUserId: "user_ana",
    access: "edit",
    revokedAtMs: null,
    recipientEmail: "ana@example.com",
    ...overrides,
  };
}

const schemaMoment: VersionedTextMoment = {
  id: "m-schema",
  workspaceId: WORKSPACE_ID,
  versionId: "main",
  objectId: "o-schema",
  path: SCHEMA,
  recordedAtMs: 1,
  operation: "write",
  metadata: { origin: "sync" },
  payload: {
    before: { path: SCHEMA, text: "name: A\n" },
    after: { path: SCHEMA, text: "name: B\n" },
  },
};

function fixture(
  options: {
    engineCapture?: WorkspaceEngineCapture;
    rootPath?: string;
    granted?: unknown[];
    ledger?: Record<string, unknown[]>;
    links?: unknown[][];
    // How many link revokes the relay refuses because the link's dependents changed.
    revokeConflicts?: number;
    // A link revoke that fails for another reason.
    revokeError?: Error;
    afterRevoke?: () => Promise<void>;
    moment?: VersionedTextMoment | null;
    protectedMoment?: boolean;
    otherWindow?: boolean;
    stopLiveEditing?: (
      path: string,
      objectId: string,
    ) => Promise<{ keptEdits: "none" | "kept" | "recovered" }>;
    undoRunsOf?: CollectionAutomations["undoRunsOf"];
    serverRestore?: (
      definitions: ReadonlyArray<{ collectionPath: string; id: string; definitionHash: string }>,
      again: boolean,
      retentionId: string,
    ) => Promise<Pass>;
    syncNow?: () => Promise<void>;
    ledgerError?: () => Error | null;
    runStore?: ReturnType<typeof createAutomationRunStore>;
    runStoreError?: Error;
    receiptError?: Error;
    beforeReceipt?: () => Promise<void>;
    retainRunsForRestore?: CollectionAutomations["retainRunsForRestore"];
    releaseError?: () => Error | null;
    releaseWait?: () => Promise<void>;
    releaseAllowed?: () => boolean;
    canRelease?: () => boolean;
  } = {},
) {
  const handlers = new Map<string, (event: { sender: string }, payload: unknown) => unknown>();
  const calls: Array<{ path: string; method: string }> = [];
  const releases: string[] = [];
  // The account main has settled on; a test signs in as someone else mid-request.
  const account = { person: OWNER };
  const granted = options.granted ?? [
    grant({}),
    grant({ grantId: "grant-view", shareId: "share-2", access: "view" }),
    grant({ grantId: "grant-old", shareId: "share-3", revokedAtMs: 5 }),
    grant({ grantId: "grant-bob", recipientUserId: "user_bob" }),
    grant({ grantId: "grant-elsewhere", workspaceId: "other" }),
    { grantId: "grant-link", principalKind: "link" },
  ];
  const ledger = options.ledger ?? {
    "grant-edit": [
      {
        writes: [
          {
            committedAtMs: 2,
            files: [{ path: SCHEMA, objectId: "o-schema", momentId: "m-schema", created: false }],
          },
        ],
        nextAfterOriginSeq: 0,
      },
      { writes: [], nextAfterOriginSeq: null },
    ],
  };
  const links = options.links ?? [[]];
  let conflicts = options.revokeConflicts ?? 0;
  const bodies: unknown[] = [];
  const pendingEntries = new Map<string, PendingRestore>();
  const relayJson = vi.fn(
    async (_credentials: string, path: string, init?: RequestInit): Promise<unknown> => {
      calls.push({ path, method: init?.method ?? "GET" });
      if (typeof init?.body === "string") bodies.push(JSON.parse(init.body));
      if (path === "/sync/shares") return { granted, received: [] };
      const page = /\/shares\/links(?:\?cursor=(\d+))?$/.exec(path);
      if (page) {
        const index = page[1] === undefined ? 0 : Number(page[1]);
        return {
          links: links[index] ?? [],
          ...(index + 1 < links.length ? { nextCursor: String(index + 1) } : {}),
        };
      }
      const read = /\/collection-writes\/([^?]+)\?afterOriginSeq=(-?\d+)$/.exec(path);
      const ledgerError = read ? options.ledgerError?.() : null;
      if (ledgerError) throw ledgerError;
      if (read) {
        const pages = ledger[decodeURIComponent(read[1]!)] ?? [
          { writes: [], nextAfterOriginSeq: null },
        ];
        return pages[Number(read[2]) + 1];
      }
      if (init?.method === "POST" && path.endsWith("/revoke")) {
        for (const value of granted) {
          const row = value as { grantId: string; revokedAtMs: number | null };
          if (path.includes(`/grants/${row.grantId}/`)) row.revokedAtMs = 3;
        }
        await options.afterRevoke?.();
      }
      return {};
    },
  );
  const endLink = vi.fn(
    async (
      _credentials: string,
      path: string,
      init: RequestInit,
    ): Promise<"ended" | "dependents-changed"> => {
      calls.push({ path, method: init.method ?? "GET" });
      if (typeof init.body === "string") bodies.push(JSON.parse(init.body));
      if (options.revokeError) throw options.revokeError;
      if (conflicts > 0) {
        conflicts -= 1;
        return "dependents-changed";
      }
      for (const list of links)
        for (const link of list as Array<{ status: string }>) link.status = "revoked";
      await options.afterRevoke?.();
      return "ended";
    },
  );
  // Each restore's own moment, which puts the file back as it was before the person.
  const restores = new Map<string, VersionedTextMoment>();
  const capture = {
    findRestoreReceipt: vi.fn(async () => null),
    publicationApplied: vi.fn(async () => true),
    readMoment: vi.fn(async (momentId: string): Promise<WorkspaceEngineMomentDetail | null> => {
      if (options.protectedMoment)
        return {
          protected: true,
          moment: { ...schemaMoment, momentOrder: 1, protected: true } as never,
        };
      const restore = restores.get(momentId);
      if (restore) return { protected: false, moment: restore };
      return options.moment === null
        ? null
        : { protected: false, moment: options.moment ?? schemaMoment };
    }),
    listObjectMomentsAfter: vi.fn(async (objectId: string) =>
      [...restores.values()]
        .filter((restore) => restore.objectId === objectId)
        .map((restore) => restore.id)
        .reverse(),
    ),
    tryRestoreFileToBeforeMoment: vi.fn(
      async (
        momentId: string,
        _person: LocalPersonAuthor,
        _options: { expectedHeadMomentId: string; requestId: string; aloneInFolder?: true },
      ): Promise<RestoreOutcome> => {
        const theirs = options.moment ?? schemaMoment;
        const before = theirs.payload.before;
        restores.set(`back-${momentId}`, {
          ...theirs,
          id: `back-${momentId}`,
          metadata: { origin: "restore" },
          ...(before
            ? { payload: { before: theirs.payload.after, after: before } }
            : { operation: "delete" }),
        });
        return {
          kind: "restored",
          restored: "text",
          restoredMomentId: `back-${momentId}`,
          path: SCHEMA,
        };
      },
    ),
  };
  const queuePull = vi.fn();
  const barrier = vi.fn(async () => undefined);
  const receiptBatches: number[] = [];
  const sharesChanged = vi.fn();
  const automationsFor = (runStore = options.runStore) =>
    ({
      undoRunsOf: options.undoRunsOf,
      makeWritesDurable: barrier,
      retainRunsForRestore: options.retainRunsForRestore ?? (async () => undefined),
      pendingRestores: () =>
        options.runStoreError
          ? Promise.reject(options.runStoreError)
          : (runStore?.pendingRestores() ??
            Promise.resolve(structuredClone([...pendingEntries.values()]))),
      savePendingRestore: async (
        entry: Parameters<CollectionAutomations["savePendingRestore"]>[0],
        whilePending?: string,
      ) => {
        if (runStore) await runStore.savePendingRestore(entry, whilePending);
        else
          pendingEntries.set(
            entry.id,
            structuredClone({ claims: [], ...pendingEntries.get(entry.id), ...entry }),
          );
      },
      recordRestoreIntents: async (id: string, momentIds: readonly string[]) => {
        if (runStore) await runStore.recordRestoreIntents(id, momentIds);
        else {
          const session = pendingEntries.get(id)?.session;
          if (session) session.intents = [...new Set([...(session.intents ?? []), ...momentIds])];
        }
      },
      recordRestoreReceipts: async (
        id: string,
        receipts: readonly { path: string; restoredMomentId: string }[],
        originalMomentIds: readonly string[] = [],
      ) => {
        if (options.receiptError) throw options.receiptError;
        await barrier();
        await options.beforeReceipt?.();
        receiptBatches.push(receipts.length);
        if (runStore) await runStore.recordRestoreReceipts(id, receipts, originalMomentIds);
        else {
          const session = pendingEntries.get(id)?.session;
          if (session) {
            session.receipts.push(...receipts);
            session.intents = session.intents?.filter((id) => !originalMomentIds.includes(id));
          }
        }
      },
      undoRestoreReceipts: async (
        id: string,
        momentIds: readonly string[],
        originalMomentIds: readonly string[] = [],
      ) => {
        await barrier();
        await options.beforeReceipt?.();
        receiptBatches.push(momentIds.length);
        if (runStore) await runStore.undoRestoreReceipts(id, momentIds, originalMomentIds);
        else {
          const session = pendingEntries.get(id)?.session;
          if (session) {
            session.receipts = session.receipts.filter(
              (file) => !momentIds.includes(file.restoredMomentId),
            );
            session.intents = session.intents?.filter((id) => !originalMomentIds.includes(id));
          }
        }
      },
      removePendingRestore: async (id: string) => {
        if (runStore) await runStore.removePendingRestore(id);
        else pendingEntries.delete(id);
      },
    }) as unknown as CollectionAutomations;
  let automations = automationsFor();
  const recovery = registerStopAndRestoreIpc<
    string,
    { sender: string },
    { workspaceId: string; rootPath: string },
    {
      workspace: { workspaceId: string; rootPath: string };
      state: { collectionAutomations: CollectionAutomations };
      assertCurrent(): void;
    },
    string
  >({
    currentAutomations: () => automations,
    canReleaseRuns: () => options.canRelease?.() ?? true,
    hasOtherWorkspaceWindow: () => options.otherWindow ?? false,
    registerHandler: (channel, handler) => handlers.set(channel, handler),
    assertTrustedSender: () => undefined,
    withRendererWorkspaceOperation: async (_sender, _workspaceId, _message, work) =>
      await work({
        workspace: { workspaceId: WORKSPACE_ID, rootPath: options.rootPath ?? "/missing-root" },
        state: { collectionAutomations: automations },
        assertCurrent: () => undefined,
      }),
    remoteForWorkspace: async () => ({ credentials: "token", credentialGeneration: 1 }),
    currentCredentialGeneration: () => 1,
    relayJson: relayJson as <Result>(
      credentials: string,
      path: string,
      init?: RequestInit,
    ) => Promise<Result>,
    endLink,
    sharesChanged,
    requireEngineCapture: async () => ({ capture: options.engineCapture ?? capture }),
    localPerson: async () => account.person,
    stopLiveEditing: async (_operation, path, objectId) =>
      (await options.stopLiveEditing?.(path, objectId)) ?? { keptEdits: "none" },
    queuePull,
    deletePath: async () => undefined,
    notifyRenderer: () => undefined,
    assertOriginalWorkspace: () => undefined,
    syncNow: async () => {
      await options.syncNow?.();
    },
    serverRuns: {
      releaseRestore: async (_workspaceId, retentionId) => {
        releases.push(retentionId);
        await options.releaseWait?.();
        const error = options.releaseError?.();
        if (error) throw error;
        return options.releaseAllowed?.() ?? true;
      },
      restore: async (_workspaceId, definitions, again, retentionId) => {
        if (definitions.length === 0) {
          releases.push(retentionId);
          await options.releaseWait?.();
          const error = options.releaseError?.();
          if (error) throw error;
          return NOTHING;
        }
        return (await options.serverRestore?.(definitions, again, retentionId)) ?? NOTHING;
      },
    },
  });
  const call = (channel: string, payload: Record<string, unknown>) =>
    handlers.get(channel)!({ sender: "window" }, { workspaceId: WORKSPACE_ID, ...payload });
  return {
    call,
    calls,
    bodies,
    capture,
    queuePull,
    sharesChanged,
    account,
    releases,
    recovery,
    barrier,
    receiptBatches,
    reopen: (store: ReturnType<typeof createAutomationRunStore>) => {
      const old = automations;
      automations = automationsFor(store);
      return old;
    },
  };
}

describe("stop and restore in main", () => {
  async function pendingFileUndo(kind: "person" | "link" = "person") {
    const root = await createTestScratch("dohc-restore-undo-pass-");
    const store = createAutomationRunStore(preparedAutomationStoreFolder(root));
    const target =
      kind === "person" ? { kind, userId: "user_ana" } : { kind, grantId: "grant-link" };
    await store.savePendingRestore({
      id: "pending-pass",
      claims: ["held-run"],
      session: {
        grants: [kind === "person" ? "grant-edit" : "grant-link"],
        target,
        label: "Ana",
        definitions: [{ collectionPath: "trip", id: "bump", definitionHash: "hash" }],
        filesUndone: false,
        receipts: [{ path: SCHEMA, restoredMomentId: "back-schema" }],
        result: {
          status: "restored",
          restored: [{ path: SCHEMA, restoredMomentId: "back-schema" }],
          review: [],
          runsUndone: 0,
          runsLeft: 1,
          runChangesKept: 0,
          fieldsMissing: 0,
          keptFields: [],
          wroteAutomations: true,
          sendsMessages: false,
          unfinished: { step: "files", message: "Interrupted" },
        },
      },
    });
    return { rootPath: root, store, target };
  }

  it.each(["person"] as const)(
    "keeps a reactivated %s grant after a crash immediately after revocation",
    async (kind: "person" | "link") => {
      const { store, target, rootPath } = await pendingFileUndo(kind);
      const entry = (await store.pendingRestores())[0]!;
      entry.session!.undoingFiles = true;
      await store.savePendingRestore(entry);
      const grantId = entry.session!.grants[0]!;
      const rows = [grant({})];
      const links = [[{ shareId: "share-link", grantId, status: "active", dependents: [] }]];
      const f = fixture({
        rootPath,
        runStore: store,
        granted: rows,
        links,
        afterRevoke: async () => {
          throw Error("Crash after revocation");
        },
      });
      await expect(f.call(CHANNELS.stopAndRestore, { target })).rejects.toThrow(
        "Crash after revocation",
      );
      expect(kind === "person" ? rows[0]!.revokedAtMs : links[0]![0]!.status).toBe(
        kind === "person" ? 3 : "revoked",
      );
      const reopened = createAutomationRunStore(preparedAutomationStoreFolder(rootPath));
      expect((await reopened.pendingRestores())[0]!.session!.nextGrants).toEqual([grantId]);
      const newMoment = {
        ...schemaMoment,
        id: "reactivated-write",
        objectId: "reactivated-object",
        path: "notes/reactivated.txt",
      };
      const retry = fixture({
        rootPath,
        runStore: reopened,
        granted: rows,
        links,
        moment: newMoment,
        undoRunsOf: async () => NOTHING,
        ledger: {
          [grantId]: [
            {
              writes: [
                {
                  committedAtMs: 4,
                  files: [
                    {
                      path: newMoment.path,
                      objectId: newMoment.objectId,
                      momentId: newMoment.id,
                      created: false,
                    },
                  ],
                },
              ],
              nextAfterOriginSeq: null,
            },
          ],
        },
      });
      retry.capture.tryRestoreFileToBeforeMoment
        .mockImplementationOnce(async () => ({
          kind: "restored",
          restored: "text",
          path: SCHEMA,
          restoredMomentId: "undo-old",
        }))
        .mockImplementationOnce(async (momentId) => {
          expect(momentId).toBe(newMoment.id);
          return {
            kind: "restored",
            restored: "text",
            path: newMoment.path,
            restoredMomentId: `back-${newMoment.id}`,
          };
        });
      await expect(retry.call(CHANNELS.stopAndRestore, { target })).resolves.toMatchObject({
        unfinished: { step: "files" },
      });
      expect(
        (await reopened.pendingRestores()).find((entry) => entry.session)?.session!.restoreGrants,
      ).toEqual([grantId]);
      await expect(retry.call(CHANNELS.stopAndRestore, { target })).resolves.toMatchObject({
        unfinished: null,
        restored: [{ path: newMoment.path, restoredMomentId: `back-${newMoment.id}` }],
      });
      expect(retry.calls.some((call) => call.path.includes(`/collection-writes/${grantId}?`))).toBe(
        true,
      );
    },
  );

  it.each(["before receipts"])(
    "retries unjournaled file batches after a crash %s",
    async (boundary) => {
      const root = await createTestScratch("dohc-restore-crash-batch-");
      const originals = Array.from({ length: 3 }, (_, i) => ({
        ...schemaMoment,
        id: `m-${i}`,
        objectId: `o-${i}`,
        path: `notes/${i}.txt`,
      }));
      const all = [...originals];
      const writes = new Map<
        string,
        { kind: "restored"; path: string; restoredMomentId: string; restored: "text" }
      >();
      const capture = {
        readMoment: async (id: string) => ({ moment: all.find((m) => m.id === id)! }),
        listObjectMomentsAfter: async (objectId: string, id: string) =>
          all
            .filter((m) => m.objectId === objectId)
            .slice(1)
            .map((m) => m.id)
            .reverse(),
        tryRestoreFileToBeforeMoment: async (
          id: string,
          _person: unknown,
          options: { requestId: string },
        ) => {
          const prior = writes.get(options.requestId);
          if (prior) return prior;
          const original = all.find((m) => m.id === id)!;
          const receipt = {
            kind: "restored" as const,
            path: original.path,
            restoredMomentId: `back-${id}`,
            restored: "text" as const,
          };
          writes.set(options.requestId, receipt);
          all.push({
            ...original,
            id: receipt.restoredMomentId,
            metadata: { origin: "restore", correlationId: options.requestId },
          });
          return receipt;
        },
        publicationApplied: async (id: string, key: string) =>
          writes.get(key)?.restoredMomentId === id,
      } as unknown as WorkspaceEngineCapture;
      const granted = [grant({})];
      const ledger = {
        "grant-edit": [
          {
            writes: [
              {
                committedAtMs: 2,
                files: originals.map((m) => ({
                  path: m.path,
                  objectId: m.objectId,
                  momentId: m.id,
                  created: false,
                })),
              },
            ],
            nextAfterOriginSeq: null,
          },
        ],
      };
      const options = { rootPath: root, granted, ledger, engineCapture: capture };
      const store = createAutomationRunStore(preparedAutomationStoreFolder(root));
      const first = fixture({
        ...options,
        runStore: store,
        beforeReceipt: async () => {
          if (boundary === "before receipts") throw Error("crash");
        },
      });
      if (boundary === "before barrier") first.barrier.mockRejectedValueOnce(Error("crash"));
      const target = { kind: "person", userId: "user_ana" };
      expect(await first.call(CHANNELS.stopAndRestore, { target })).toMatchObject({
        restored: [],
        unfinished: { message: "crash" },
      });
      expect(writes.size).toBe(3);
      expect((await store.pendingRestores())[0]?.session?.receipts).toEqual([]);
      const restartedStore = createAutomationRunStore(preparedAutomationStoreFolder(root));
      const restarted = fixture({ ...options, runStore: restartedStore });
      const done = (await restarted.call(CHANNELS.stopAndRestore, { target })) as {
        restored: unknown[];
      };
      expect(done).toMatchObject({ review: [], unfinished: null });
      expect(done.restored).toHaveLength(3);
      expect(writes.size).toBe(3);
      expect(restarted.receiptBatches).toEqual([3]);
      // Undo has the same stable key for a pending journal and a completed restore.
      const ids = originals.map((m) => `back-${m.id}`);
      await restartedStore.savePendingRestore({
        id: "undo-session",
        claims: [],
        session: {
          target: { kind: "person", userId: "user_ana" },
          grants: [],
          label: "Ana",
          definitions: [],
          filesUndone: false,
          receipts: ids.map((id, i) => ({ path: originals[i]!.path, restoredMomentId: id })),
          result: { status: "waiting" },
        },
      });
      const undoneFirst = fixture({
        ...options,
        runStore: restartedStore,
        beforeReceipt: async () => {
          if (boundary === "before receipts") throw Error("crash");
        },
      });
      if (boundary === "before barrier") undoneFirst.barrier.mockRejectedValueOnce(Error("crash"));
      expect(
        await undoneFirst.call(CHANNELS.undoStopAndRestore, { target, restoredMomentIds: ids }),
      ).toMatchObject({ files: [], errorMessage: "crash" });
      expect((await restartedStore.pendingRestores())[0]?.session?.receipts).toHaveLength(3);
      expect(writes.size).toBe(6);
      const undoneRetry = fixture({
        ...options,
        runStore: createAutomationRunStore(preparedAutomationStoreFolder(root)),
      });
      const undo = (await undoneRetry.call(CHANNELS.undoStopAndRestore, {
        target,
        restoredMomentIds: ids,
      })) as { files: unknown[] };
      expect(undo).toMatchObject({ errorMessage: null });
      expect(undo.files).toHaveLength(3);
      expect(undoneRetry.receiptBatches).toEqual([3]);
      expect(writes.size).toBe(6);
      expect((await restartedStore.pendingRestores())[0]?.session?.receipts).toEqual([]);
      const completed = fixture({ ...options, runStore: restartedStore });
      expect(
        await completed.call(CHANNELS.undoStopAndRestore, { restoredMomentIds: ids }),
      ).toMatchObject({ errorMessage: null });
      expect(completed.barrier).toHaveBeenCalledOnce();
      expect(writes.size).toBe(6);
    },
  );

  it.each(["complete"] as const)(
    "releases locally offline on %s and retries server release after restart",
    async (action: string) => {
      const root = await createTestScratch("dohc-restore-offline-");
      const store = createAutomationRunStore(preparedAutomationStoreFolder(root));
      const target = { kind: "person" as const, userId: "user_ana" };
      if (action === "dismiss")
        await store.savePendingRestore({
          id: "restore-test",
          claims: ["older"],
          session: {
            grants: ["grant-edit"],
            target,
            label: "Ana",
            definitions: [],
            filesUndone: true,
            receipts: [],
            result: { status: "waiting" },
          },
        });
      const f = fixture({ rootPath: root, runStore: store, releaseError: () => Error("Offline") });
      if (action === "dismiss")
        await expect(
          f.call(stopAndRestoreRecoveryOperations.dismissStopAndRestore.channel, { target }),
        ).resolves.toBeUndefined();
      else
        await expect(f.call(CHANNELS.stopAndRestore, { target })).resolves.toMatchObject({
          restored: [{ path: SCHEMA }],
          unfinished: null,
        });
      const restarted = createAutomationRunStore(preparedAutomationStoreFolder(root));
      expect(await restarted.unfinishedUndos()).toEqual(new Set());
      const recovery = fixture({ rootPath: root, runStore: restarted });
      expect(
        await recovery.call(stopAndRestoreRecoveryOperations.pendingStopAndRestores.channel, {}),
      ).toEqual([]);
      await vi.waitFor(async () => expect(await restarted.pendingRestores()).toEqual([]));
      expect(recovery.releases).toHaveLength(1);
    },
  );

  it("revokes only the person's grants on this workspace that can write, then restores from every grant's ledger", async () => {
    const f = fixture();
    await expect(
      f.call(CHANNELS.stopAndRestore, { target: { kind: "person", userId: "user_ana" } }),
    ).resolves.toEqual({
      status: "restored",
      restored: [{ path: SCHEMA, restoredMomentId: "back-m-schema" }],
      review: [],
      runsUndone: 0,
      runsLeft: 0,
      runChangesKept: 0,
      wroteAutomations: false,
      sendsMessages: false,
      keptFields: [],
      fieldsMissing: 0,
      unfinished: null,
    });
    expect(f.capture.tryRestoreFileToBeforeMoment).toHaveBeenCalledWith("m-schema", OWNER, {
      expectedHeadMomentId: "m-schema",
      requestId: expect.any(String),
    });
    expect(f.calls.filter((call) => call.method === "POST").map((call) => call.path)).toEqual([
      "/sync/shares/share-1/grants/grant-edit/revoke",
    ]);
    expect(f.sharesChanged).toHaveBeenCalledWith(WORKSPACE_ID);
    expect(
      f.calls.filter((call) => call.path.includes("collection-writes")).map((call) => call.path),
    ).toEqual([
      `/sync/${WORKSPACE_ID}/collection-writes/grant-edit?afterOriginSeq=-1`,
      `/sync/${WORKSPACE_ID}/collection-writes/grant-edit?afterOriginSeq=0`,
      `/sync/${WORKSPACE_ID}/collection-writes/grant-view?afterOriginSeq=-1`,
      `/sync/${WORKSPACE_ID}/collection-writes/grant-old?afterOriginSeq=-1`,
    ]);
  });

  it("refuses a ledger path that leaves the workspace, and a person with no share here", async () => {
    const f = fixture({
      ledger: {
        "grant-edit": [
          {
            writes: [
              {
                committedAtMs: 1,
                files: [{ path: "../outside", objectId: "o", momentId: "m", created: true }],
              },
            ],
            nextAfterOriginSeq: null,
          },
        ],
      },
    });
    // Access already stopped, so the answer says what is still to finish.
    await expect(
      f.call(CHANNELS.stopAndRestore, { target: { kind: "person", userId: "user_ana" } }),
    ).resolves.toMatchObject({
      restored: [],
      unfinished: {
        step: "files",
        message: "dohc could not read the relay's list of their changes.",
      },
    });
    expect(f.capture.tryRestoreFileToBeforeMoment).not.toHaveBeenCalled();
    await expect(
      fixture().call(CHANNELS.stopAndRestore, {
        target: { kind: "person", userId: "user_nobody" },
      }),
    ).rejects.toThrow("This person no longer has a share of this workspace.");
  });

  it("names the person signed in here when the request arrived, never one the renderer sends", async () => {
    const f = fixture();
    const mallory = { kind: "human", humanId: "user_mallory" };
    for (const [channel, payload] of [
      [
        CHANNELS.stopAndRestore,
        { target: { kind: "person", userId: "user_ana" }, person: mallory },
      ],
      [CHANNELS.undoStopAndRestore, { restoredMomentIds: ["back-1"], author: mallory }],
    ] as const) {
      await expect(f.call(channel, payload)).rejects.toThrow();
    }
    expect(f.capture.tryRestoreFileToBeforeMoment).not.toHaveBeenCalled();

    // Another account settles while the restore waits on the relay: the restore stays the first person's.
    const restored = f.call(CHANNELS.stopAndRestore, {
      target: { kind: "person", userId: "user_ana" },
    });
    f.account.person = { kind: "human", humanId: "user_other" };
    await restored;
    expect(f.capture.tryRestoreFileToBeforeMoment).toHaveBeenCalledWith("m-schema", OWNER, {
      expectedHeadMomentId: "m-schema",
      requestId: expect.any(String),
    });
  });

  const target = { kind: "person", userId: "user_ana" };
  const synced = new SyncedDeletionRevivalError(SCHEMA, undefined, true);
  const livePage = new LivePageOwnedError("Stop live editing for this page, then try again.");
  it.each<[string, RestoreOutcome, Record<string, unknown>, Record<string, unknown>]>([
    [
      "a later change",
      { kind: "changed" },
      { reason: "changed-since" },
      { detail: RESTORE_REFUSAL_WORDS.changed },
    ],
    [
      "a folder other files share",
      { kind: "folder-in-use" },
      { reason: "folder-in-use" },
      { detail: RESTORE_REFUSAL_WORDS["folder-in-use"] },
    ],
    ...(["path-collision", "local-changes", "file-locked", "not-written"] as const).map(
      (kind): [string, RestoreOutcome, Record<string, unknown>, Record<string, unknown>] => [
        kind,
        { kind },
        { reason: "restore-refused", detail: RESTORE_REFUSAL_WORDS[kind] },
        { detail: RESTORE_REFUSAL_WORDS[kind] },
      ],
    ),
    [
      "unreadable rules",
      {
        kind: "refused",
        error: new RestorePolicyRefusalError({
          reason: "policy-unreadable",
          unreadable: [".dohc/files.toml"],
          detail: "line 1",
        }),
      },
      { reason: "rules-unreadable", unreadable: [".dohc/files.toml"] },
      { kind: "rules-unreadable", unreadable: [".dohc/files.toml"] },
    ],
    [
      "a synced deletion",
      { kind: "refused", error: synced },
      { reason: "restore-refused", detail: synced.message, refusal: "synced-deletion" },
      { detail: synced.message, refusal: "synced-deletion" },
    ],
    [
      "a shared live file",
      { kind: "refused", error: new LiveDocumentMutationError("shared live") },
      { reason: "restore-refused", detail: sharedLiveRestoreDetail(SCHEMA) },
      { detail: sharedLiveRestoreDetail(SCHEMA) },
    ],
    [
      "a live page",
      { kind: "refused", error: livePage },
      { reason: "restore-refused", detail: livePage.message },
      { detail: livePage.message },
    ],
  ])(
    "puts a file refused for %s in review, and Undo says why",
    async (_, refusal, review, undone) => {
      const f = fixture();
      f.capture.tryRestoreFileToBeforeMoment.mockResolvedValueOnce(refusal);
      await expect(f.call(CHANNELS.stopAndRestore, { target })).resolves.toMatchObject({
        restored: [],
        review: [{ path: SCHEMA, ...review }],
        unfinished: null,
      });
      f.capture.tryRestoreFileToBeforeMoment.mockResolvedValueOnce(refusal);
      await expect(
        f.call(CHANNELS.undoStopAndRestore, { restoredMomentIds: ["back-m-schema"] }),
      ).resolves.toEqual({
        files: [{ momentId: "back-m-schema", kind: "refused", ...undone }],
        errorMessage: null,
      });
    },
  );

  it("leaves the files step unfinished when a restore fails outright", async () => {
    const f = fixture();
    const failed = new Error("The engine stopped.");
    f.capture.tryRestoreFileToBeforeMoment.mockRejectedValueOnce(failed);
    await expect(f.call(CHANNELS.stopAndRestore, { target })).resolves.toMatchObject({
      restored: [],
      unfinished: { step: "files", message: failed.message },
    });
    f.capture.tryRestoreFileToBeforeMoment.mockRejectedValueOnce(failed);
    await expect(
      f.call(CHANNELS.undoStopAndRestore, { restoredMomentIds: ["back-m-schema"] }),
    ).resolves.toEqual({ files: [], errorMessage: failed.message });
  });
});

describe("a Stop's release before Stop and restore removes the page", () => {
  const released = (release: () => Promise<unknown>) => {
    const watch = watchReleaseOutsideFile<string>(release as never);
    return {
      watch,
      run: () =>
        watch.ownerLiveStop("workspace", "release", "note.md", undefined, 3).catch(() => undefined),
    };
  };

  it("keeps the page when the release failed or left edits outside the file", async () => {
    for (const release of [
      async () => {
        throw new Error("The file could not be written.");
      },
      async () => ({ settlementReason: "markdown-write-held" }),
    ]) {
      const { watch, run } = released(release);
      await run();
      expect(watch.answer({ keptEdits: "none" })).toEqual({ keptEdits: "kept" });
    }
  });
});
