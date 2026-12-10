import type { EngineDaemonClient } from "@dohc/workspace-engine-client/daemon";
import type {
  EngineWorkspaceBinding,
  EngineWorkspaceRunOptions,
  EngineWorkspace,
} from "@dohc/workspace-engine-client/daemon";
import { EngineWorkspaceSessions } from "@dohc/workspace-engine-client/daemon";
import {
  VERSIONED_METHOD,
  WORKSPACE_METHOD,
  type AgentAuthor,
  type ConflictRecord,
  type Request,
  type Response,
} from "@dohc/workspace-engine-client";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import {
  createCaptureLiveStores as createAttachedCaptureLiveStores,
  EngineCaptureNotSettledError,
} from "./workspaceEngineCaptureLiveStore";
import { restoreDirectWrites, type StopAndRestoreDependencies } from "./stopAndRestore";

vi.mock("node:timers/promises", { spy: true });

const WORKSPACE_ID = "workspace";
const WORKSPACE_HANDLE = "workspace-handle";
const SENTINEL = new Error("sentinel");

function createCaptureLiveStores(
  workspace: EngineWorkspace,
  sessions: EngineWorkspaceSessions,
  signal?: AbortSignal,
) {
  return createAttachedCaptureLiveStores(
    {
      ...workspace,
      attachmentId:
        workspace.attachmentId ?? Symbol(`test-workspace-attachment:${workspace.workspaceId}`),
    },
    sessions,
    signal,
  );
}

function sessionsFor(
  client: EngineDaemonClient,
  optionsSeen: Array<EngineWorkspaceRunOptions | undefined> = [],
  captureAuthorsSeen: Array<AgentAuthor | null> = [],
): EngineWorkspaceSessions {
  const binding: EngineWorkspaceBinding = {
    client,
    workspace: WORKSPACE_HANDLE,
    localStateReady: true,
  };
  let captureAuthor: AgentAuthor | null = null;
  return {
    async run<T>(
      _workspace: EngineWorkspace,
      operation: (binding: EngineWorkspaceBinding) => Promise<T>,
      options?: EngineWorkspaceRunOptions,
    ): Promise<T> {
      optionsSeen.push(options);
      captureAuthorsSeen.push(captureAuthor);
      return await operation(binding);
    },
    rememberCaptureAuthor(_workspace: EngineWorkspace, author: AgentAuthor | null) {
      captureAuthor = author;
    },
    async closeWorkspace() {},
  } as unknown as EngineWorkspaceSessions;
}

function clientFor(sendRequest: (request: Request) => Promise<Response>): EngineDaemonClient {
  return { close: () => undefined, sendRequest };
}

const snapshot = {
  workspaceId: WORKSPACE_ID,
  versionId: "main",
  objectId: "object",
  path: "note.md",
  text: "hello",
  contentKind: "text",
  sha256: "a".repeat(64),
  byteLength: 5,
  blobSha256: "a".repeat(64),
  updatedAtMs: 2,
  latestMomentId: "moment",
  metadataOrigin: "capture",
  metadataSummary: null,
  metadataCorrelationId: null,
} as const;

const moment = {
  momentOrder: 1,
  momentId: "resolved-moment",
  versionId: "main",
  objectId: "object",
  path: "note.md",
  recordedAtMs: 3,
  operation: "write",
  afterContentKind: "text",
  afterBlobSha256: "a".repeat(64),
  afterBinarySha256: null,
  beforePresent: true,
  beforeContentKind: "text",
  beforeBlobSha256: "a".repeat(64),
  beforeBinarySha256: null,
  beforeLatestMomentId: "moment",
  metadataOrigin: "api",
  metadataSummary: "Resolved note.md",
  metadataCorrelationId: "conflict-1",
  authors: null,
  syncRecordOnly: false,
  afterText: "hello",
  afterByteLength: 5,
  afterInbandLimitBytes: null,
  beforeText: "hello",
  beforeByteLength: 5,
  beforeInbandLimitBytes: null,
} as const;

describe("Stop and restore relay confirmation through the moment reader", () => {
  it.each(["confirmed", "local"] as readonly ("confirmed" | "local" | "mixed" | "unattributed")[])(
    "checks %s live settlement authors from the daemon",
    async (kind) => {
      const human = {
        kind: "human",
        humanId: "ana",
        ...(kind === "local" ? {} : { humanName: "Ana", relayConfirmed: true }),
      };
      const created = {
        ...moment,
        momentId: "created",
        beforePresent: false,
        authors: [{ kind: "named", userId: "ana", grantId: "grant", grantGeneration: 1 }],
      };
      const later = {
        ...moment,
        momentId: `moment-ydoc-${"b".repeat(64)}`,
        metadataOrigin: "local-file",
        beforeBlobSha256: moment.afterBlobSha256,
        afterBlobSha256: "b".repeat(64),
        afterText: "Changed",
        authors:
          kind === "mixed"
            ? [human, { kind: "human", humanId: "owner", humanName: "Owner", relayConfirmed: true }]
            : kind === "unattributed"
              ? [human, { kind: "unattributed" }]
              : [human],
      };
      const client = clientFor(async (request) => {
        expect(request.method).toBe(VERSIONED_METHOD.momentsGet);
        return {
          id: request.id,
          result: (request.params as { momentId: string }).momentId === "created" ? created : later,
        };
      });
      const { store } = createCaptureLiveStores(
        { workspaceId: WORKSPACE_ID, rootPath: "C:/workspace" },
        sessionsFor(client),
      );
      const restore = vi.fn<StopAndRestoreDependencies["restore"]>(async () => ({
        kind: "restored",
        receipt: { path: moment.path, restoredMomentId: "back", removed: true },
      }));
      const outcome = await restoreDirectWrites(
        {
          moment: (id) => store.getMoment({ workspaceId: WORKSPACE_ID, momentId: id }),
          momentsAfter: async () => [later.momentId],
          assertCurrent() {},
          restore,
          folderEntries: async () => [],
          removeEmptyFolder: async () => {},
          undoRuns: async () => {
            throw new Error("no automations");
          },
        },
        [
          {
            momentId: created.momentId,
            objectId: moment.objectId,
            path: moment.path,
            created: true,
          },
        ],
      );
      if (kind === "confirmed") {
        expect(outcome).toMatchObject({
          restored: [{ path: moment.path, removed: true }],
          review: [],
        });
        expect(restore).toHaveBeenCalledWith(created.momentId, later.momentId, false);
      } else {
        expect(outcome).toMatchObject({
          restored: [],
          review: [
            {
              path: moment.path,
              reason: "changed-since",
              changedBy:
                kind === "local"
                  ? "Person ana"
                  : kind === "unattributed"
                    ? "An unrecorded author"
                    : "Another author",
            },
          ],
        });
        expect(restore).not.toHaveBeenCalled();
      }
    },
  );
  it.each([false])("refuses a snapshot person's relay confirmation of %s", async (marker) => {
    const later = {
      ...moment,
      authors: [{ kind: "human", humanId: "ana", humanName: "Ana", relayConfirmed: marker }],
    };
    const client = clientFor(async (request) => ({ id: request.id, result: later }));
    const { store } = createCaptureLiveStores(
      { workspaceId: WORKSPACE_ID, rootPath: "C:/workspace" },
      sessionsFor(client),
    );
    await expect(
      store.getMoment({ workspaceId: WORKSPACE_ID, momentId: later.momentId }),
    ).rejects.toThrow();
  });
});

function conflict(status: "open" | "resolved" = "open"): ConflictRecord {
  const state = {
    path: snapshot.path,
    contentKind: "text" as const,
    snapshot,
    binarySha256: null,
    binaryByteLength: null,
    binaryObjectId: null,
    binaryLatestMomentId: null,
    metadataSummary: "side summary",
    metadataCorrelationId: null,
  };
  return {
    id: "conflict",
    workspaceId: WORKSPACE_ID,
    path: snapshot.path,
    targetVersionId: "main",
    sourceVersionId: "draft",
    createdAtMs: 1,
    updatedAtMs: 2,
    status,
    chosenFrom: status === "open" ? "current" : "incoming",
    resolution: status === "open" ? null : "applied-incoming",
    metadata: {
      origin: "capture",
      summary: null,
      correlationId: null,
    },
    base: state,
    current: state,
    incoming: state,
  };
}

describe("createCaptureLiveStores", () => {
  it("remembers capture authors only for an attached non-share workspace", () => {
    const remembered: Array<[EngineWorkspace, AgentAuthor | null]> = [];
    const sessions = {
      rememberCaptureAuthor(workspace: EngineWorkspace, author: AgentAuthor | null) {
        remembered.push([workspace, author]);
      },
    } as unknown as EngineWorkspaceSessions;
    const attached = {
      workspaceId: WORKSPACE_ID,
      rootPath: "/attached",
      attachmentId: Symbol("attached-workspace"),
    };

    createAttachedCaptureLiveStores(attached, sessions);
    createAttachedCaptureLiveStores(
      {
        workspaceId: "synthetic-share",
        rootPath: "/share",
        shareMount: true,
      },
      sessions,
    );

    expect(remembered).toEqual([[attached, null]]);
  });

  it("mutation proof: does not remember capture authorship rejected by the daemon", async () => {
    const captureAuthorsSeen: Array<AgentAuthor | null> = [];
    const author = {
      kind: "agent" as const,
      agentId: "agent",
      onBehalfOf: "local",
      agentRunId: "rejected-run",
    };
    const client = clientFor(async (request) => {
      if (request.method === WORKSPACE_METHOD.captureSetAuthor) throw SENTINEL;
      return {
        id: request.id,
        result: {
          deferredWrites: [],
          settled: true,
          running: true,
          degraded: false,
          heldFiles: [],
        },
      };
    });
    const { store } = createCaptureLiveStores(
      { workspaceId: WORKSPACE_ID, rootPath: "C:/workspace" },
      sessionsFor(client, [], captureAuthorsSeen),
    );

    await expect(store.setCaptureAuthor?.(author)).rejects.toBe(SENTINEL);
    await store.flushCapture?.();

    expect(captureAuthorsSeen).toEqual([null, null]);
  });

  it("mutation proof: rejects an unsettled daemon capture flush", async () => {
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    vi.mocked(delay).mockImplementation(async (ms, value) => {
      now += ms ?? 0;
      return value;
    });
    const requests: Request[] = [];
    const client = clientFor(async (request) => {
      requests.push(request);
      return {
        id: request.id,
        result:
          request.method === WORKSPACE_METHOD.watcherStatus
            ? {
                deferredWrites: [],
                running: true,
                degraded: false,
                terminal: false,
                phase: "ready",
                noAtomicPlacement: false,
                recoveryUnavailable: false,
                secretKeyChecked: true,
                keptFiles: [],
                captureRecoveries: [],
                mergeRemovals: [],
                heldFiles: [],
                outsideChanges: [],
                retainedCopies: { count: 0, bytes: 0 },
              }
            : { deferredWrites: [], settled: false, running: true, degraded: true, heldFiles: [] },
      };
    });
    const { store } = createCaptureLiveStores(
      { workspaceId: WORKSPACE_ID, rootPath: "C:/workspace" },
      sessionsFor(client),
    );

    try {
      await expect(store.flushCapture?.()).rejects.toThrow(EngineCaptureNotSettledError);
      expect(now).toBe(1_000);
      expect(
        requests.filter((request) => request.method === WORKSPACE_METHOD.captureFlush),
      ).toHaveLength(51);
    } finally {
      clock.mockRestore();
      vi.mocked(delay).mockRestore();
    }
  });

  it.each(["first flush"])(
    "bounds the whole flush when %s hangs without a request deadline",
    async (hangingCall) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      vi.mocked(delay).mockImplementation(
        (ms, value) => new Promise((resolve) => setTimeout(() => resolve(value), ms)),
      );
      const requests: Request[] = [];
      let finish!: () => void;
      const pending = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const client = clientFor(async (request) => {
        requests.push(request);
        const hangs =
          hangingCall === "first flush" ||
          (hangingCall === "watcher status" && request.method === WORKSPACE_METHOD.watcherStatus) ||
          (hangingCall === "later flush" && requests.length === 3);
        if (hangs) {
          await pending;
        }
        return {
          id: request.id,
          result:
            request.method === WORKSPACE_METHOD.watcherStatus
              ? {
                  deferredWrites: [],
                  running: true,
                  degraded: false,
                  terminal: false,
                  phase: "ready",
                  noAtomicPlacement: false,
                  recoveryUnavailable: false,
                  secretKeyChecked: true,
                  keptFiles: [],
                  captureRecoveries: [],
                  mergeRemovals: [],
                  heldFiles: [],
                  outsideChanges: [],
                  retainedCopies: { count: 0, bytes: 0 },
                }
              : {
                  deferredWrites: [],
                  settled: false,
                  running: true,
                  degraded: false,
                  heldFiles: [],
                },
        };
      });
      const { store } = createCaptureLiveStores(
        { workspaceId: WORKSPACE_ID, rootPath: "C:/workspace" },
        sessionsFor(client),
      );
      let result: unknown;
      const flushing = store.flushCapture!().catch((error) => {
        result = error;
      });
      try {
        await vi.advanceTimersByTimeAsync(30_000);
        expect(result).toBeInstanceOf(Error);
        expect((result as Error).message).toBe(
          `Engine capture for ${WORKSPACE_ID} did not settle.`,
        );
        expect(requests.every((request) => request.deadlineMs === undefined)).toBe(true);
        expect(performance.now()).toBe(30_000);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        const requestCount = requests.length;
        finish();
        await vi.runAllTimersAsync();
        await flushing;
        expect(requests).toHaveLength(requestCount);
        vi.mocked(delay).mockRestore();
        vi.useRealTimers();
      }
    },
  );

  it("abandons an in-flight capture flush when shutdown aborts", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const controller = new AbortController();
    let entered!: () => void;
    let finish!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const client = clientFor(async (request) => {
      entered();
      await pending;
      return {
        id: request.id,
        result: {
          deferredWrites: [],
          settled: true,
          running: true,
          degraded: false,
          heldFiles: [],
        },
      };
    });
    const { store } = createCaptureLiveStores(
      { workspaceId: WORKSPACE_ID, rootPath: "C:/workspace" },
      sessionsFor(client),
      controller.signal,
    );
    const flushing = store.flushCapture!();
    const outcome = flushing.catch((error: unknown) => error);
    await started;
    controller.abort();
    try {
      expect(
        await Promise.race([outcome, pending.then(() => "flush was not abandoned")]),
      ).toMatchObject({ name: "AbortError" });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      finish();
      await outcome;
      vi.useRealTimers();
    }
  });

  it("mutation proof: returns the conflict id created by this merge", async () => {
    const older = conflict();
    const created = { ...conflict(), id: "created-conflict", createdAtMs: 9 };
    const client = clientFor(async (request) => {
      if (request.method === VERSIONED_METHOD.textRead) {
        return { id: request.id, result: snapshot };
      }
      if (request.method === VERSIONED_METHOD.versionsMerge) {
        return {
          id: request.id,
          result: {
            status: "conflict",
            conflictId: created.id,
            deduped: false,
            comparison: {
              workspaceId: WORKSPACE_ID,
              path: "note.md",
              targetVersionId: "main",
              sourceVersionId: "draft",
              base: snapshot,
              current: snapshot,
              incoming: { ...snapshot, versionId: "draft", text: "incoming" },
              status: "diverged",
            },
            materializeEnqueued: false,
            materialized: false,
            materializeOutcome: "skipped",
          },
        };
      }
      expect(request.method).toBe(WORKSPACE_METHOD.conflictsList);
      return {
        id: request.id,
        result: { conflicts: [older, created], nextAfterConflictId: null },
      };
    });
    const { store } = createCaptureLiveStores(
      { workspaceId: WORKSPACE_ID, rootPath: "C:/workspace" },
      sessionsFor(client),
    );

    const result = await store.mergeTextFileFromVersion({
      workspaceId: WORKSPACE_ID,
      targetVersionId: "main",
      sourceVersionId: "draft",
      path: "note.md",
      metadata: { origin: "api" },
    });

    expect(result).toMatchObject({
      kind: "conflict",
      conflict: { id: "created-conflict" },
    });
  });

  it("hydrates a delete preimage from the atomic mutation result", async () => {
    const requests: Request[] = [];
    const client = clientFor(async (request) => {
      requests.push(request);
      expect(request.method).toBe(VERSIONED_METHOD.textDelete);
      return {
        id: request.id,
        result: {
          object: {
            id: "object",
            workspaceId: WORKSPACE_ID,
            createdAtMs: 1,
          },
          before: {
            workspaceId: WORKSPACE_ID,
            versionId: "main",
            objectId: "object",
            path: "note.md",
            contentKind: "text",
            sha256: "c".repeat(64),
            byteLength: 13,
            updatedAtMs: 3,
            latestMomentId: "concurrent-moment",
            metadataOrigin: "api",
          },
          // The daemon's delete shape: `delete_text_in_tx` (store.rs) binds the
          // preimage digest to both `after_blob_sha256` and
          // `before_blob_sha256`, and the read joins the same blob row per
          // side, so the removed body and its length repeat on the after side.
          moment: {
            ...moment,
            operation: "delete",
            beforeBlobSha256: "c".repeat(64),
            beforeLatestMomentId: "concurrent-moment",
            beforeText: "newer content",
            beforeByteLength: 13,
            afterBlobSha256: "c".repeat(64),
            afterText: "newer content",
            afterByteLength: 13,
          },
          deduped: false,
        },
      };
    });
    const { store } = createCaptureLiveStores(
      { workspaceId: WORKSPACE_ID, rootPath: "C:/workspace" },
      sessionsFor(client),
    );

    await expect(
      store.deleteTextFile({
        workspaceId: WORKSPACE_ID,
        versionId: "main",
        path: "note.md",
        metadata: { origin: "api" },
      }),
    ).resolves.toMatchObject({
      before: {
        text: "newer content",
        sha256: "c".repeat(64),
        latestMomentId: "concurrent-moment",
      },
      moment: {
        payload: {
          before: { text: "newer content", sha256: "c".repeat(64) },
          // One digest covers both sides, which is what earns the single blob
          // fetch when the body is over cap. This pair being equal is
          // the daemon's shape, so it cannot show WHERE the after side came
          // from — the test below does that.
          after: { text: "newer content", sha256: "c".repeat(64) },
        },
      },
    });
    expect(requests).toHaveLength(1);
  });

  it("lists pending and refused heads without ignored local edits making the check incomplete", async () => {
    const requests: Request[] = [];
    const paths = [
      "tasks/automations.yaml",
      "tasks/draft.md",
      "tasks/refused.md",
      "tasks/accepted.md",
      "tasks/owner.md",
      "private.md",
      "tasks/node_modules/local.md",
    ];
    const client = clientFor(async (request) => {
      requests.push(request);
      if (request.method === VERSIONED_METHOD.textList)
        return {
          id: request.id,
          result: {
            files: paths.map((path) => ({
              path,
              objectId: path,
              contentKind: "text",
              sha256: "a".repeat(64),
              byteLength: 5,
              binarySha256: null,
              updatedAtMs: 2,
              hasYdocMarker: false,
              latestMomentId: path === "tasks/owner.md" ? "moment-share-owner" : "moment-local",
              metadataOrigin: path === "tasks/owner.md" ? "sync" : "local-file",
              metadataSummary: null,
              metadataCorrelationId: null,
            })),
            nextAfterPath: null,
          },
        };
      expect(request.method).toBe("share.direct.statuses");
      expect(request.workspace).toBe(WORKSPACE_HANDLE);
      const params = request.params as { paths: string[] };
      if (params.paths.includes("tasks/node_modules/local.md"))
        throw new Error("ignored path refused by engine");
      return {
        id: request.id,
        result: Object.fromEntries(
          params.paths.map((path) => [
            path,
            {
              state:
                path === "tasks/accepted.md"
                  ? "accepted"
                  : path === "tasks/refused.md"
                    ? "refused"
                    : "pending",
            },
          ]),
        ),
      };
    });
    const { store } = createCaptureLiveStores(
      { workspaceId: WORKSPACE_ID, rootPath: "C:/workspace", shareMount: true },
      sessionsFor(client),
    );
    await expect(
      store.listUnconfirmedSharePaths({
        workspaceId: WORKSPACE_ID,
        shareId: "share-a",
        grantedSelector: { paths: ["tasks"], versionId: null, access: "edit" },
      }),
    ).resolves.toEqual({ paths: paths.slice(0, 3), unchecked: false, checked: 4 });
    expect(requests.filter((request) => request.method === "share.direct.statuses")).toHaveLength(
      1,
    );
    expect(requests.filter((request) => request.method === VERSIONED_METHOD.textList)).toHaveLength(
      1,
    );
    expect(requests.at(-1)?.params).toEqual({
      workspaceId: WORKSPACE_ID,
      shareId: "share-a",
      paths: paths.slice(0, 4),
      grantedSelector: { paths: ["tasks"], versionId: null, access: "edit" },
    });
    expect(
      requests
        .filter((request) => request.method === "share.direct.statuses")
        .every((request) => request.deadlineMs != null && request.deadlineMs <= 1_000),
    ).toBe(true);
    await expect(
      store.listUnconfirmedSharePaths({
        workspaceId: WORKSPACE_ID,
        shareId: "share-a",
        grantedSelector: { paths: [], versionId: null, access: "edit" },
      }),
    ).resolves.toEqual({ paths: [], unchecked: false, checked: 0 });
    expect(requests.filter((request) => request.method === "share.direct.statuses")).toHaveLength(
      1,
    );
  });
  it("lists a joined workspace's unsent pages across the member's whole reach", async () => {
    const paths = ["ideas/new.md", "plans/2027/first.md", ".env/notes.md"];
    const asked: string[][] = [];
    const client = clientFor(async (request) => {
      if (request.method === VERSIONED_METHOD.textList)
        return {
          id: request.id,
          result: {
            files: paths.map((path) => ({
              path,
              objectId: path,
              contentKind: "text",
              sha256: "a".repeat(64),
              byteLength: 5,
              binarySha256: null,
              updatedAtMs: 2,
              hasYdocMarker: false,
              latestMomentId: "moment-local",
              metadataOrigin: "local-file",
              metadataSummary: null,
              metadataCorrelationId: null,
            })),
            nextAfterPath: null,
          },
        };
      const params = request.params as { paths: string[] };
      asked.push(params.paths);
      return {
        id: request.id,
        result: Object.fromEntries(params.paths.map((path) => [path, { state: "pending" }])),
      };
    });
    const { store } = createCaptureLiveStores(
      { workspaceId: WORKSPACE_ID, rootPath: "C:/workspace", shareMount: true },
      sessionsFor(client),
    );
    await expect(
      store.listUnconfirmedSharePaths({
        workspaceId: WORKSPACE_ID,
        shareId: "share-a",
        grantedSelector: { paths: [], versionId: null, access: "edit", wholeWorkspace: true },
      }),
    ).resolves.toEqual({
      paths: ["ideas/new.md", "plans/2027/first.md"],
      unchecked: false,
      checked: 2,
    });
    expect(asked).toEqual([["ideas/new.md", "plans/2027/first.md"]]);
  });
});
