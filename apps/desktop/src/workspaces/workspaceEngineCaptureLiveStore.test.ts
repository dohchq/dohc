import type { EngineDaemonClient } from "@dohc/workspace-engine-client/daemon";
import type {
  EngineWorkspaceBinding,
  EngineWorkspaceRunOptions,
  EngineWorkspace,
} from "@dohc/workspace-engine-client/daemon";
import { EngineWorkspaceSessions } from "@dohc/workspace-engine-client/daemon";
import {
  VERSIONED_METHOD,
  type AgentAuthor,
  type Request,
  type Response,
} from "@dohc/workspace-engine-client";
import { describe, expect, it, vi } from "vitest";
import { createCaptureLiveStores as createAttachedCaptureLiveStores } from "./workspaceEngineCaptureLiveStore";
import { restoreDirectWrites, type StopAndRestoreDependencies } from "./stopAndRestore";

vi.mock("node:timers/promises", { spy: true });

const WORKSPACE_ID = "workspace";
const WORKSPACE_HANDLE = "workspace-handle";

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
