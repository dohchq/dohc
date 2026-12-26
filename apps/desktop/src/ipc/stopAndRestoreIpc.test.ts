import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestScratch } from "../workspaces/testTemp";
import type { VersionedTextMoment } from "@dohc/workspace-contracts/engine";
import {
  CollectionAutomations,
  type KeptAutomationField,
} from "@dohc/automation-executor/collection-automations";
import { CHANNELS } from "./channels";
import { registerStopAndRestoreIpc } from "./stopAndRestoreIpc";
import {
  appendRestoreIntents,
  createAutomationRunStore,
  type PendingRestore,
} from "@dohc/automation-executor/automation-run-store";
import {
  preparedAutomationStoreFolder,
  readersTrustLocalState,
} from "../testing/preparedLocalState";
import {
  type RestoreOutcome,
  type WorkspaceEngineMomentDetail,
} from "../workspaces/workspaceEngineCapture";
import type { LocalPersonAuthor } from "../workspaces/desktopRecordEdits";
import { findRestoreReceipt } from "../workspaces/restoreWriteIdentity";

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
    rootPath?: string;
    granted?: unknown[];
    ledger?: Record<string, unknown[]>;
    links?: unknown[][];
    afterRevoke?: () => Promise<void>;
    moments?: VersionedTextMoment[];
    undoRunsOf?: CollectionAutomations["undoRunsOf"];
    runStore?: ReturnType<typeof createAutomationRunStore>;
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
  const pendingEntries = new Map<string, PendingRestore>();
  const relayJson = vi.fn(
    async (_credentials: string, path: string, init?: RequestInit): Promise<unknown> => {
      calls.push({ path, method: init?.method ?? "GET" });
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
      for (const list of links)
        for (const link of list as Array<{ status: string }>) link.status = "revoked";
      await options.afterRevoke?.();
      return "ended";
    },
  );
  // Each restore's own moment, which puts the file back as it was before the person.
  const restores = new Map<string, VersionedTextMoment>();
  const originalFor = (id: string) =>
    options.moments?.find((item) => item.id === id) ?? schemaMoment;
  const publicationApplied = vi.fn(async () => true);
  const capture = {
    findRestoreReceipt: async (
      momentId: string,
      requestId: string,
      lookup?: { requireSettled?: boolean },
    ) => {
      const original = originalFor(momentId);
      expect(momentId).toBe(original.id);
      return findRestoreReceipt(
        {
          publicationApplied,
          readTextFile: async () => null,
          listMoments: async () => ({
            moments: [...restores.values()]
              .filter((item) => item.objectId === original.objectId)
              .map((moment, i) => ({ ...moment, momentOrder: i + 1 }))
              .reverse(),
            nextBeforeMomentOrder: null,
            latestMomentOrder: restores.size,
          }),
        },
        original,
        requestId,
        lookup,
      );
    },
    publicationApplied,
    readMoment: vi.fn(async (momentId: string): Promise<WorkspaceEngineMomentDetail | null> => {
      return { protected: false, moment: restores.get(momentId) ?? originalFor(momentId) };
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
        const theirs = restores.get(momentId) ?? originalFor(momentId);
        const before = theirs.payload.before;
        restores.set(`back-${momentId}`, {
          ...theirs,
          id: `back-${momentId}`,
          metadata: { origin: "restore", correlationId: _options.requestId },
          ...(before
            ? { payload: { before: theirs.payload.after, after: before } }
            : { operation: "delete" }),
        });
        return {
          kind: "restored",
          restored: "text",
          restoredMomentId: `back-${momentId}`,
          path: theirs.path,
        };
      },
    ),
  };
  const barrier = vi.fn(async () => undefined);
  const { runStore } = options;
  const automations = {
    undoRunsOf: options.undoRunsOf,
    makeWritesDurable: barrier,
    retainRunsForRestore: async () => undefined,
    pendingRestores: () =>
      runStore?.pendingRestores() ?? Promise.resolve(structuredClone([...pendingEntries.values()])),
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
        if (session) session.intents = appendRestoreIntents(session.intents, momentIds);
      }
    },
    recordRestoreReceipts: async (
      id: string,
      receipts: readonly { path: string; restoredMomentId: string }[],
      originalMomentIds: readonly string[] = [],
    ) => {
      await barrier();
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
  } as unknown as CollectionAutomations;
  registerStopAndRestoreIpc<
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
    canReleaseRuns: () => true,
    hasOtherWorkspaceWindow: () => false,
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
    sharesChanged: () => undefined,
    requireEngineCapture: async () => ({ capture }),
    localPerson: async () => account.person,
    stopLiveEditing: async () => ({ keptEdits: "none" }),
    queuePull: () => undefined,
    deletePath: async () => undefined,
    notifyRenderer: () => undefined,
    assertOriginalWorkspace: () => undefined,
    syncNow: async () => undefined,
    serverRuns: {
      releaseRestore: async (_id, retentionId) => {
        releases.push(retentionId);
        return true;
      },
      restore: async (_id, definitions, _again, retentionId) => {
        if (!definitions.length) releases.push(retentionId);
        return NOTHING;
      },
    },
  });
  const call = (channel: string, payload: Record<string, unknown>) =>
    handlers.get(channel)!({ sender: "window" }, { workspaceId: WORKSPACE_ID, ...payload });
  return { call, calls, capture, account, releases, automations };
}

describe("stop and restore in main", () => {
  async function pendingFileUndo() {
    const root = await createTestScratch("dohc-restore-undo-pass-");
    const store = createAutomationRunStore(preparedAutomationStoreFolder(root));
    const target = { kind: "person" as const, userId: "user_ana" };
    await store.savePendingRestore({
      id: "pending-pass",
      claims: ["held-run"],
      session: {
        grants: ["grant-edit"],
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

  it("keeps a reactivated person grant after a crash immediately after revocation", async () => {
    const { store, target, rootPath } = await pendingFileUndo();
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
    expect(rows[0]!.revokedAtMs).toBe(3);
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
      moments: [newMoment],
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
    // The finished Undo and the one for the reactivated grant release the
    // server's holds in the background, then forget their entries. Wait for
    // those writes before the folder is removed.
    await expect.poll(() => reopened.pendingRestores()).toEqual([]);
    expect([...retry.releases].sort()).toEqual(["pending-pass", "pending-pass:next"]);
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

  it("keeps the restored file and reports the runs step when retention fails", async () => {
    const path = "trip/packing/automations.yaml";
    const moment = {
      ...schemaMoment,
      path,
      payload: {
        before: { path, text: "version: 1\nautomations: []\n" },
        after: {
          path,
          text: "version: 1\nautomations:\n  - id: stamp\n    name: Stamp\n    when: record-added\n    do:\n      - set:\n          Title: Packed\n",
        },
      },
    };
    const undoRunsOf = vi.fn(async () => NOTHING);
    const f = fixture({
      moments: [moment],
      undoRunsOf,
      ledger: {
        "grant-edit": [
          {
            writes: [
              {
                committedAtMs: 2,
                files: [{ path, objectId: moment.objectId, momentId: moment.id, created: false }],
              },
            ],
            nextAfterOriginSeq: null,
          },
        ],
      },
    });
    vi.spyOn(f.automations, "retainRunsForRestore").mockRejectedValueOnce(
      new Error("Retention failed"),
    );
    await expect(f.call(CHANNELS.stopAndRestore, { target })).resolves.toMatchObject({
      restored: [{ path, restoredMomentId: "back-m-schema" }],
      runsUndone: 0,
      runsLeft: 0,
      unfinished: { step: "runs", message: "Retention failed" },
    });
    expect(undoRunsOf).not.toHaveBeenCalled();
  });

  async function interruptedRestore() {
    const f = fixture();
    const restore = f.capture.tryRestoreFileToBeforeMoment.getMockImplementation()!;
    f.capture.tryRestoreFileToBeforeMoment.mockImplementationOnce(async (...args) => {
      await restore(...args);
      throw new Error("Disk write interrupted");
    });
    const attempt = () => f.call(CHANNELS.stopAndRestore, { target });
    await expect(attempt()).resolves.toMatchObject({
      unfinished: { step: "files", message: "Disk write interrupted" },
    });
    f.capture.publicationApplied.mockResolvedValueOnce(false);
    await expect(attempt()).resolves.toMatchObject({
      restored: [],
      canUndoFiles: true,
      unfinished: { step: "files", message: expect.stringContaining(SCHEMA) },
    });
    expect(f.releases).toEqual([]);
    return f;
  }

  it("retains a restore until the engine confirms it reached disk", async () => {
    const f = await interruptedRestore();
    await expect(f.call(CHANNELS.stopAndRestore, { target })).resolves.toMatchObject({
      restored: [{ path: SCHEMA, restoredMomentId: "back-m-schema" }],
      unfinished: null,
    });
    expect(f.capture.tryRestoreFileToBeforeMoment).toHaveBeenCalledOnce();
  });

  it("keeps an outstanding restore even when the owner now has local edits to review", async () => {
    const f = await interruptedRestore();
    const retry = () => f.call(CHANNELS.stopAndRestore, { target, reviewPaths: [SCHEMA] });
    f.capture.publicationApplied.mockResolvedValueOnce(false);
    const review = [{ path: SCHEMA, reason: "restore-refused" }];
    await expect(retry()).resolves.toMatchObject({
      restored: [],
      review,
      canUndoFiles: true,
      unfinished: { step: "files", message: expect.stringContaining(SCHEMA) },
    });
    expect((await f.automations.pendingRestores())[0]?.session?.intents).toEqual([schemaMoment.id]);
    await expect(retry()).resolves.toMatchObject({
      restored: [{ path: SCHEMA, restoredMomentId: "back-m-schema" }],
      review,
      unfinished: null,
    });
    expect(f.capture.tryRestoreFileToBeforeMoment).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    "journals mixed recoveries in write order for newest-first Undo (prior unwritten intent: %s)",
    async (priorIntent) => {
      const moments = ["a", "b"].map((id) => {
        const path = `notes/${id}.txt`;
        return {
          ...schemaMoment,
          id,
          path,
          objectId: `object-${id}`,
          payload: { before: { path, text: "before" }, after: { path, text: "after" } },
        };
      });
      const files = moments.map(({ id, path, objectId }) => ({
        momentId: id,
        path,
        objectId,
        created: false,
      }));
      const f = fixture({
        moments,
        ledger: {
          "grant-edit": [{ writes: [{ committedAtMs: 2, files }], nextAfterOriginSeq: null }],
        },
      });
      const reviewPaths = [moments[0]!.path];
      if (priorIntent) {
        f.capture.tryRestoreFileToBeforeMoment.mockRejectedValueOnce(new Error("Before write"));
        await expect(
          f.call(CHANNELS.stopAndRestore, { target, reviewPaths }),
        ).resolves.toMatchObject({
          unfinished: { step: "files", message: "Before write" },
        });
        expect((await f.automations.pendingRestores())[0]?.session?.intents).toEqual(["b"]);
        f.capture.tryRestoreFileToBeforeMoment.mockClear();
      }
      const record = vi
        .spyOn(f.automations, "recordRestoreReceipts")
        .mockRejectedValueOnce(new Error("Interrupted"));
      await expect(f.call(CHANNELS.stopAndRestore, { target })).resolves.toMatchObject({
        unfinished: { step: "files", message: "Interrupted" },
      });
      const restored = moments.map(({ id, path }) => ({ path, restoredMomentId: `back-${id}` }));
      const result = await f.call(CHANNELS.stopAndRestore, { target, reviewPaths });
      expect(result).toMatchObject({
        restored,
        unfinished: null,
      });
      expect(record).toHaveBeenLastCalledWith(expect.any(String), restored, ["a", "b"]);
      await f.call(CHANNELS.undoStopAndRestore, {
        target,
        restoredMomentIds: record.mock.calls.at(-1)![1].map((item) => item.restoredMomentId),
      });
      expect(f.capture.tryRestoreFileToBeforeMoment.mock.calls.map(([id]) => id)).toEqual([
        "a",
        "b",
        "back-b",
        "back-a",
      ]);
    },
  );

  it("keeps the intent when Undo arrives before disk confirmation and undoes it once confirmed", async () => {
    const f = await interruptedRestore();
    const undo = () => f.call(CHANNELS.undoStopAndRestore, { target, restoredMomentIds: [] });
    f.capture.publicationApplied.mockResolvedValueOnce(false);
    await expect(undo()).resolves.toMatchObject({
      files: [],
      errorMessage: expect.stringContaining(SCHEMA),
    });
    expect((await f.automations.pendingRestores())[0]?.session).toMatchObject({
      undoingFiles: true,
      filesUndone: false,
      intents: [schemaMoment.id],
    });
    expect(f.capture.tryRestoreFileToBeforeMoment).toHaveBeenCalledOnce();
    await expect(undo()).resolves.toMatchObject({
      recovered: [{ path: SCHEMA, restoredMomentId: "back-m-schema" }],
      files: [{ momentId: "back-m-schema", kind: "restored" }],
      errorMessage: null,
    });
    expect(f.capture.tryRestoreFileToBeforeMoment).toHaveBeenCalledTimes(2);
    expect((await f.automations.pendingRestores())[0]?.session).toMatchObject({
      filesUndone: true,
      intents: [],
      receipts: [],
    });
  });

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
