import type { EngineDaemonClient } from "@dohc/workspace-engine-client/daemon";
import type { EngineWorkspaceBinding, EngineWorkspace } from "@dohc/workspace-engine-client/daemon";
import { EngineWorkspaceSessions } from "@dohc/workspace-engine-client/daemon";
import { VERSIONED_METHOD, type Request, type Response } from "@dohc/workspace-engine-client";
import { describe, expect, it, vi } from "vitest";
import { createCaptureLiveStores } from "./workspaceEngineCaptureLiveStore";
import { restoreDirectWrites, type StopAndRestoreDependencies } from "./stopAndRestore";

const WORKSPACE_ID = "workspace";
const WORKSPACE_HANDLE = "workspace-handle";

function sessionsFor(client: EngineDaemonClient): EngineWorkspaceSessions {
  const binding: EngineWorkspaceBinding = {
    client,
    workspace: WORKSPACE_HANDLE,
    localStateReady: true,
  };
  return {
    async run<T>(
      _workspace: EngineWorkspace,
      operation: (binding: EngineWorkspaceBinding) => Promise<T>,
    ): Promise<T> {
      return await operation(binding);
    },
    rememberCaptureAuthor() {},
    async closeWorkspace() {},
  } as unknown as EngineWorkspaceSessions;
}

function clientFor(sendRequest: (request: Request) => Promise<Response>): EngineDaemonClient {
  return { close: () => undefined, sendRequest };
}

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

it("stops waiting for a capture flush while the daemon request is still pending", async () => {
  const started = Promise.withResolvers<string>();
  const response = Promise.withResolvers<Response>();
  const client = clientFor((request) => {
    started.resolve(request.method);
    return response.promise;
  });
  const controller = new AbortController();
  const { store } = createCaptureLiveStores(
    { workspaceId: WORKSPACE_ID, rootPath: "C:/workspace", attachmentId: Symbol() },
    sessionsFor(client),
    controller.signal,
  );
  const flushing = store.flushCapture!();
  expect(await started.promise).toBe("capture.flush");
  controller.abort(new Error("Workspace closed"));
  await expect(flushing).rejects.toBe(controller.signal.reason);
  response.reject(new Error("Daemon closed"));
});

it("preserves live authors and refuses corrupt provenance on a separate request", async () => {
  const authors = [
    { kind: "human", humanId: "ana", humanName: "Ana", relayConfirmed: true },
    { kind: "link", publicPrincipalId: "reader", label: "Guest" },
  ];
  const ids: number[] = [];
  const client = clientFor(async ({ id }) => {
    ids.push(id);
    return {
      id,
      result: {
        ...moment,
        metadataOrigin: "ydoc",
        metadataSummary: null,
        authors: ids.length === 1 ? authors : [{ corrupt: true }],
      },
    };
  });
  const { store } = createCaptureLiveStores(
    { workspaceId: WORKSPACE_ID, rootPath: "C:/workspace", attachmentId: Symbol() },
    sessionsFor(client),
  );
  const read = () => store.getMoment({ workspaceId: WORKSPACE_ID, momentId: moment.momentId });
  const first = await read();
  expect(first?.authors).toEqual(authors);
  expect(first?.metadata).toStrictEqual({ origin: "ydoc", correlationId: "conflict-1" });
  await expect(read()).rejects.toMatchObject({ code: "state-corrupt" });
  expect(new Set(ids).size).toBe(2);
});

describe("Stop and restore relay confirmation through the moment reader", () => {
  it("checks local live settlement authors from the daemon", async () => {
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
      authors: [{ kind: "human", humanId: "ana" }],
    };
    const client = clientFor(async (request) => {
      expect(request.method).toBe(VERSIONED_METHOD.momentsGet);
      return {
        id: request.id,
        result: (request.params as { momentId: string }).momentId === "created" ? created : later,
      };
    });
    const { store } = createCaptureLiveStores(
      { workspaceId: WORKSPACE_ID, rootPath: "C:/workspace", attachmentId: Symbol() },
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
    expect(outcome).toMatchObject({
      restored: [],
      review: [{ path: moment.path, reason: "changed-since", changedBy: "Person ana" }],
    });
    expect(restore).not.toHaveBeenCalled();
  });
});

describe("createCaptureLiveStores", () => {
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
});
